# Extension-Host-Blockade durch synchrone BPE-Tokenzählung — Restblocker beseitigen

**Status:** Implementiert
**Date:** 2026-10-31

## Problem / Motivation

Die Continue-eigene Tokenzählung läuft **synchron im Extension Host** und
blockiert diesen bei großen Chat-Histories sekundenlang. Zwei V8-Profile
(2026-08-17, `%TEMP%\exthost-60ce36.cpuprofile`,
`%TEMP%\exthost-3c1c88.cpuprofile`) zeigen **87–96 % Self-Time** in:

```
compileChatMessages → countChatMessageTokens → countTokens → encode
  (Merge-Queue: addToMergeQueue / pop / _siftDown / _greater)
```

Symptom: `UNRESPONSIVE extension host`-Warnungen mit 91–97 %, aufgetreten
rund um Compaction-Versuche (`conversation/compact` und `forkWithSummary`,
beide über `generateConversationSummary`) — Compaction schickt/zählt die
komplette History als Input.

**Stand heute (wichtig):** Die LRU-Memoisierung aus
`token-counting-hot-path.md` (2026-08-12) ist längst implementiert und
deckt den Warm-Pfad ab (bereits gezählte Inhalte kosten ~0). Übrig sind
drei strukturelle Restblocker, die auch **mit** Cache blockieren:

1. **Kalter Cache:** die LRU lebt im Prozess — nach jedem
   Host-Neustart/Fenster-Reload ist sie leer. Die erste Kompilierung einer
   geladenen/wiederhergestellen Langsession (oder Compaction/Fork einer
   alten Session) enkodiert die **gesamte** History synchron neu.
2. **Eviction:** Limit 5.000 Einträge. Lange Sessions (Messages +
   Tool-Call-JSONs + Tool-Outputs + Tool-Schemas) übersteigen das; die
   ältesten Einträge fallen raus — und Compaction zählt von vorn, also
   genau die evicteten Inhalte neu.
3. **Erst-Zählung von Monstern:** einzelne sehr große Strings (MCP-Tool-
   Results mit 100 KB+) werden beim nächsten Send synchron in einem Stück
   enkodiert.

## Scope

- `core/llm/countTokens.ts` — drei Maßnahmen (Cache-Limit, Schätzung für
  große Strings, Budget-Degradation in `compileChatMessages`). Keine
  Signatur-/Interface-Änderungen, keine Caller-Anpassungen.

**Out of Scope:**

- Worker-/Off-Thread-Tokenisierung (`countTokensAsync`-Reparatur, js-
  tiktoken-Worker-Packaging) — bereits in `token-counting-hot-path.md` als
  zu invasiv zurückgestellt; `countTokensAsync` bleibt dem Indexing-
  Chunker vorbehalten (falscher Tokenizer für Nicht-Llama-Modelle).
- Async-Refactor von `compileChatMessages`/`prune*` — zieht Signaturen
  durch das ILLM-Interface (`core/index.d.ts`, Protokoll `llm/compileChat`,
  GUI). Unverhältnismäßig; die Lösung bleibt intern synchron.
- `pruneStringFromTop/Bottom` — benötigen exakte Token-Arrays zum
  Schneiden (decode der Slices); Completion-Pfad, nicht der Chat-Blocker.
- Cache-Persistenz über Host-Neustarts — nach dieser Spec kostet der
  Kaltstart einmalig ~100 ms statt Sekunden; Persistenz ist unnötig.
- Tokenzählung bei Summarizer-Requests ganz überspringen (Fix-Kandidat
  aus der 08-17-Forensik): der Summary-Request muss selbst ins Kontext-
  fenster passen, Pruning ist dort nötig. Mit den drei Maßnahmen ist
  Zählen billig genug — Überspringen würde die Pass-Garantie opfern.

## Analysis

Aufrufpfade (verifiziert gegen HEAD):

```
Normaler Send:    streamChat (core/llm/index.ts ~1286, wenn nicht precompiled)
Compaction/Fork:  generateConversationSummary (core/util/conversationCompaction.ts)
                  → currentModel.chat() → streamChat → selbe Kompilierung
Kontext-Anzeige:  Protokoll llm/compileChat (core/core.ts)
                  → BaseLLM.compileChatMessages (core/llm/index.ts ~1079)
  → alle: compileChatMessages (core/llm/countTokens.ts)
          → countChatMessageTokens pro Message → countTokens (seit 08-12
            LRU-memoisiert, Key modelName|len|fnv1a, Limit 5000)
```

- Alle drei Pfade laufen synchron durch dieselbe Kompilierung; die
  Signatur von `compileChatMessages` (sync) ist durch das ILLM-Interface
  und das GUI-Protokoll fixiert → Lösung muss intern synchron bleiben.
- `countChatMessageTokens` ist modul-privat (nicht exportiert) → interne
  Erweiterung berührt keine Export-Fläche.
- **Zahlen sind ohnehin Schätzwerte:** `getAdjustedTokenCountFromModel`
  multipliziert pauschal (claude ×1,23 u.a.), `compileChatMessages` hält
  einen Safety-Puffer von `min(1000, 2 % Kontext)` vor. Pruning toleriert
  Prozentfehler; **Überschätzen ist die sichere Richtung** (früher
  prunen, nie zu lang senden).
- **Benchmark** (2026-10-31, diese Maschine, js-tiktoken gpt-4, Code-
  Text): 8 KB ≈ 10 ms, 64 KB ≈ 28 ms, 256 KB ≈ 105 ms, 512 KB ≈ 200 ms
  (~0,85–2,5 MB/s). Pro-Message-Fragmentierung, langsamerer
  Firmen-Hardware und GC drücken die realen Werte weiter; die 08-17-
  Profile (Sekunden bei ~66–83k Prompt-Tokens, mehrfache Compactions auf
  kaltem/evictetem Cache) passen in diese Größenordnung.

## Solution

Drei Maßnahmen, alle in `core/llm/countTokens.ts`, vollständig caller-
transparent.

### 1. Cache-Limit 5.000 → 50.000

Key ~30–60 Zeichen + Number ≈ <100 B/Eintrag → <5 MB Speicher. Realistische
Sessions (inkl. Tool-Calls/Outputs/Schemas) bleiben komplett im Cache;
Eviction-Re-Encodes bei Compaction verschwinden praktisch.

### 2. Schätzung großer Strings in `countTokens` (Sync-Pfad)

- `ESTIMATION_THRESHOLD_CHARS = 16_384`: darunter exakt wie bisher
  (≤ ~10 ms gemessen), darüber Schätzung.
- Schätzung: 3 Slices à `ESTIMATION_SAMPLE_CHARS = 4_096` (Anfang/Mitte/
  Ende; Überlappung bei kleinen Längen harmlos) exakt enkodieren,
  Token-Dichte der Samples linear auf die Gesamtlänge extrapolieren,
  × `ESTIMATION_PESSIMISM = 1.15`, danach wie bisher
  `getAdjustedTokenCountFromModel`.
- Heterogenitäts-Fallback: weicht die dichteste Slice-Dichte vom Mittel
  stärker ab als `ESTIMATION_HETEROGENEITY_FACTOR = 1.25` (max/mean),
  gilt statt des Mittels die **dichteste beobachtete Fenster-Dichte** —
  homogene Texte streuen über 4-KB-Fenster nur ±10–15 % und triggern
  nicht; echte Mischungen (Prosa + Base64/Minified-Blobs) schon. Sichere
  Richtung; eine vollständig zwischen den Fenstern versteckte dichte
  Region ist sampling-seitig nicht erfassbar (dokumentierte Grenze).
- Ergebnis geht **in denselben LRU** (deterministisch pro Inhalt →
  stabile Werte über Requests). String-Pfad bleibt der einzige gecachte;
  `MessagePart[]`-Pfad nutzt die Schätzung ebenfalls (pro Text-Part),
  weiterhin ungecacht (Seltenheit).
- Worst-Case pro String: ~12 KB Encode ≈ ≤15–30 ms statt 200+ ms.

### 3. Budget-Degradation in `compileChatMessages`

Der History-Zählloop (`historyWithTokens`-Map) bekommt ein Arbeitsbudget:

- `EXACT_COUNT_BUDGET_MS = 100`, gemessen mit `performance.now()` über
  dem Loop. Cache-Hits sind ~frei → das Budget reißt nur bei echter
  Encode-Arbeit (Kaltstart, Eviction-Lücken).
- Solange Budget nicht erschöpft: exakt zählen wie bisher; dabei
  `exactTokens` und `exactChars` akkumulieren (Chars aus denselben
  Bestandteilen, die `countChatMessageTokens` durchläuft).
- Danach: Rest-Messages **kalibriert schätzen** — Ratio
  `exactTokens / exactChars` (bereits modell-adjustiert, da aus
  `countChatMessageTokens`-Ergebnissen) × `ESTIMATION_PESSIMISM`, statt
  `countTokens` pro String. Struktur-Extras (BASE/TOOL_CALL-Extratokens)
  wie im exakten Pfad.
- Mindestens die erste History-Message wird immer exakt gezählt, damit
  die Ratio existiert (Fallback `exactChars = 0`: Ratio 1 Token / 4
  Chars).
- Mechanik: `countChatMessageTokens` erhält einen internen optionalen
  Counting-Strategy-Parameter (modul-privat, keine Export-Änderung);
  `compileChatMessages` reicht im Schätzmodus die Ratio-Funktion durch.
- System-Message und Tool-Sequence bleiben **exakt** (klein, nicht
  verhandelbar; Monster dort sind über Maßnahme 2 gedeckt).

### Expected behavior

- Worst-Case Kompilierung (kalter Cache, riesige Session):
  ~100 ms Budget + wenige geschätzte Monster ≈ 100–150 ms statt
  Sekunden — keine `UNRESPONSIVE extension host`-Warnungen mehr aus
  diesem Pfad, Host bleibt für IPC/andere Extensions responsiv.
- Warm-Pfad unverändert: Cache-Hits dominieren, Kosten pro Request ~0.
- `contextPercentage`/`inputTokens` (GUI-Anzeige via `llm/compileChat`)
  auf kaltem Cache leicht pessimistisch — akzeptabel (Schätzanzeige).
- Verifikation gemäß `_IMPLEMENTATION.md`: grüner Build von `core`
  (`tsc`); die aktive Memoization-Suite in `countTokens.test.ts` läuft
  unverändert (kleine Strings → exakter Pfad). Reale Verifikation nach
  Rollout: lange Session + Compaction ohne neue `%TEMP%\exthost-*.cpuprofile`-
  Warnungen.

## Implementation Checklist

- [x] `core/llm/countTokens.ts`: `COUNT_TOKENS_CACHE_LIMIT` 5.000 →
      50.000 (Kommentar zur Speichergröße angepasst).
- [x] `core/llm/countTokens.ts`: String-Schätzpfad in `countTokens` —
      Konstanten (`ESTIMATION_THRESHOLD_CHARS`, `ESTIMATION_SAMPLE_CHARS`,
      `ESTIMATION_PESSIMISM`), 3-Slice-Sampling + Extrapolation ×
      Pessimismus, Ergebnis durchläuft `getAdjustedTokenCountFromModel`
      und den LRU; `MessagePart[]`-Pfad nutzt denselben Helper pro
      Text-Part (ungecacht).
- [x] `core/llm/countTokens.ts`: Budget-Degradation im
      `historyWithTokens`-Loop von `compileChatMessages`
      (`EXACT_COUNT_BUDGET_MS`, Ratio-Kalibrierung, Fallback 1/4);
      `countChatMessageTokens` interner Strategy-Parameter;
      System-Message/Tool-Sequence exakt.
- [x] Kommentare im Code referenzieren diese Spec per Dateiname
      (`exthost-tokenizer-blocking.md`); der bestehende
      `token-counting-hot-path.md`-Verweis am LRU bleibt.
