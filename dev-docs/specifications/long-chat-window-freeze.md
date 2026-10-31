# Fenster-Freeze bei sehr langen Chat-Sessions — GUI-Render-Throttle

**Status:** Implementiert
**Date:** 2026-10-31

## Problem / Motivation

VS-Code-Fenster friert ein („The window is not responding", Renderer-Prozess
dauerhaft bei ~100 % CPU) bei **sehr langen** Continue-Chat-Sessions.
Reproduziert 2026-08-11 (User-Session, 262 Nachrichten, ~1,9 MB
Session-File) und 2026-10-31 (vesta, CITT-Workspace; 2–4 transiente Hänger,
dann permanenter Freeze >5 min: Extension Host nach „renderer closed the
MessagePort" beendet und nie neu gestartet, Reopen nötig).

Der Freeze kann **nach** Abschluss der eigentlichen Arbeit zuschlagen
(08-11: Freezes ab ~1 min nach letztem Stream-`done`; 10-31: Conversation
inhaltlich vollständig, der Renderer verschluckte sich am
Darstellen/Verarbeiten). Ausgeschlossen als Ursache (Trace-Belege 08-11,
`~/.continue/logs/tunnel-diag.jsonl`): Extension Host (0 `lag`-Events),
Tunnel-Queue (`qWaitMs`≈0, `depth`≈0), Transport-Vollständigkeit (alle
Streams `done`), CITT-Seite (kein Buffering, AutoFlush, kein gzip).
Tatort ist der **Renderer/Webview-Renderpfad**.

Bedingungsfaktor aus den 08-11-A/B-Tests: der Freeze trat bei langen
Sessions über den CITT-MCP-Tunnel auf, bei Direktanbindung nur „clunky".
Heutige Einordnung: der CITT-Tunnel liefert reasoning-lastige,
token-schwere Streams in Bursts über stdio — mehr und längere
Thinking-Blöcke in kürzerer Zeit, also mehr teure Render-Arbeit pro
Zeitfenster. Die Burst-Zustellung selbst wird bereits durch den 50-ms-Messenger-Puffer
geglättet (s. Analysis) — der eigentliche Hebel ist die **ungebundene
Kosten pro Render-Update**, die mit der Session-Größe wächst.

## Scope

- `gui/`: Renderpfad der Session-Ansicht während Streaming — Drosselung der
  Markdown-Pipeline und Entkopplung einer per-Delta-Neuberechnung in
  `StyledMarkdownPreview`.

**Out of Scope:**

- Core-/Tunnel-Seite (`core/llm/streamChat.ts`, `core/context/mcp/`,
  Messenger-50-ms-Puffer in `IdeMessenger.tsx`) — belegt unschuldig bzw.
  bereits glättend; keine Änderung.
- History-Virtualisierung (Rendering nur sichtbarer Items), inkrementelles
  Markdown-Parsing — separate, größere Umbauten; nur aufnehmen, wenn diese
  Spec nicht ausreicht.
- Extension-Host-Blockade durch synchrone BPE-Tokenzählung — separate
  Schuld, siehe `exthost-tokenizer-blocking.md`.

## Analysis

Renderpfad (verifiziert gegen HEAD):

```
core llm/streamChat (1 Generator-Yield pro Chunk, kein Core-Buffering)
  → IdeMessenger.streamRequest(): Buffer + 50-ms-Poll, Yield aller
    gesammelten Chunks als ChatMessage[]
  → streamNormalInput: dispatch(streamUpdate(batch)) pro Yield
  → sessionSlice.streamUpdate (~759–928): Append auf session.history
    (immer: unberührte Items behalten Identität, History-Array neu)
  → Chat (select session.history) → StepContainer / ThinkingBlockPeek
  → StyledMarkdownPreview(source)
  → useEffect → setMarkdownSource(patchNestedMarkdown(...))
  → react-remark: remark + rehype + KaTeX + rehype-highlight (lowlight)
```

Kostenfaktoren pro `streamUpdate`-Tick (bis zu 20/s):

1. **Voll-Reparse der aktiven Message:** die Markdown-Pipeline läuft über
   die **gesamte akkumulierte** `source` der streamenden Message (plus
   `patchNestedMarkdown`/`fixDoubleDollarNewLineLatex` als String-Preprocessing
   auf voller Länge). Kosten wachsen mit Message-Größe; Gesamtarbeit über
   einen Stream wächst quadratisch.
2. **Selector-Churn über alle gemounteten Previews:**
   `StyledMarkdownPreview` selektiert `state.session.history`
   (`index.tsx`, ~197–215). Jeder Tick erzeugt eine neue History-Identität
   → **jede** gemounteten Preview-Instanz re-rendert, und das
   `pastFileInfo`-`useMemo` (Deps `[props.itemIndex, history, allSymbols]`)
   rechnet `getContextItemsFromHistory` + `ctxItemToRifWithContents` über
   alle vorherigen Items **pro Instanz pro Tick** neu — obwohl sich die
   effektiven Inputs während eines Streams nie ändern (immer-Sharing;
   Items vor dem eigenen `itemIndex` sind stabil). Kosten steigen linear
   mit der Anzahl Nachrichten N — bei N≈260 der dominante Multiplikator.

Sobald die Tick-Kosten das 50-ms-Budget überschreiten, staut sich der
Event-Loop → „unresponsive". Der bestehende 50-ms-Messenger-Puffer
begrenzt nur die Dispatch-Rate, nicht die Kosten pro Update — deshalb
reicht er nicht, und deshalb hilft auch kein größeres Coalescing-Fenster
allein (gleiche Gesamtarbeit, nur gröbere Ticks, plus sichtbare
Latenz für Tool-Call-UI).

`streamUpdate` transportiert neben Text auch ordering-sensitive Zustände
(`<think>`-Übergänge, `toolCalls`-Argumentfragmente inkl. paralleler Calls,
`reasoning_details`, Responses-API-Item-IDs; `toolCallPartialOutput` läuft
separat). Jede Lösung muss daher **append-only auf Delta-Ebene** bleiben
und darf nur den Render-Zeitpunkt verschieben, nie Deltas verwerfen oder
umordnen.

## Solution

Zwei Änderungen in `gui/src/components/StyledMarkdownPreview/index.tsx`
(+ ggf. ein ausgelagerter Hook). Keine Protokoll-/Core-Änderungen.

### 1. Adaptive Render-Throttle für die Markdown-Pipeline während Streaming

`setMarkdownSource` während `state.session.isStreaming` (Selector existiert,
wird bereits in `StepContainer` verwendet) nicht mehr pro Source-Änderung
aufrufen, sondern getaktet:

- Jede Source-Änderung schreibt nur `latestSourceRef` (append-only,
  O(1) pro Delta).
- Ein Timer flusht **den jeweils letzten** Stand (trailing edge):
  Preprocessing + `setMarkdownSource(latest)` — nie Zwischenstände.
- **Adaptives Intervall:** gemessen wird die Dauer vom Flush bis zum
  nächsten `reactContent`-Update (Pipeline + Render); danach
  `interval = clamp(2 × gemessen, 100 ms … 1000 ms)`, Startwert 200 ms.
  Leichte Inhalte bleiben flüssig (~5–10 Updates/s), schwere (riesige
  Markdown-/Thinking-Blöcke) drosseln sich automatisch auf ~1/s, ohne den
  Event-Loop dauerhaft zu belegen.
- **Flush-Garantien (Korrektheit):**
  - `isStreaming` true→false: sofortiger Flush des letzten Standes —
    die finale Message ist bei Stream-Ende vollständig gerendert.
  - `itemIndex`-Wechsel (neue Message beginnt): sofortiger Flush.
  - Aborts führen über dasselbe `isStreaming`-Ende zum Flush.
- Nicht-streamende Previews (alte Messages) sind unbetroffen: ihre
  `source` ändert sich nicht, der Effect-Pfad feuert ohnehin nicht.

### 2. `pastFileInfo` vom History-Identity-Churn entkoppeln

Das `pastFileInfo`-`useMemo` auf delta-stabile Inputs umstellen, sodass
reine Delta-Appends **keinen** Recompute mehr auslösen. Mechanismus in
Phase 1 gegen den Code verifizieren — Kandidaten: memoized Selector pro
`itemIndex` (Input: die tatsächlich referenzierten Context-Items/Symbols
statt `history`-Identität) oder Fingerprint-Key (z. B. `itemIndex` +
History-Länge + Identitäten der referenzierten Context-Items). Ziel-Metrik:
0 Recomputes von `pastFileInfo` pro `streamUpdate` bei unverändertem
Verhalten (Dateinamen-/Symbol-Auflösung in Codeblöcken wie bisher).

### Expected behavior

- Lange Session über CITT-Tunnel: Fenster bleibt responsiv; die Pipeline
  passt ihre Rate der Inhaltsschwere an; sichtbarer Text liegt maximal
  `interval` hinter dem Stream (≤1 s bei schweren Inhalten), finale
  Darstellung bei Stream-Ende sofort vollständig.
- Tool-Call-Darstellung (`ToolCallDiv`, `toolCallPartialOutput`,
  Argument-Streaming) unverändert echtzeitnah — separater Pfad, nicht
  gedrosselt.
- Verifikation gemäß `_IMPLEMENTATION.md`: grüner Build von `gui`;
  manuelle Verifikation mit langer Tunnel-Session (kein
  `detected unresponsive` im main.log).

## Implementation Checklist

- [x] `gui/src/components/StyledMarkdownPreview/index.tsx`: adaptive
      Throttle für `setMarkdownSource` während `isStreaming`
      (`latestSourceRef`, Timer, Dauermessung Flush→`reactContent`,
      Intervall-Backoff 100–1000 ms, Start 200 ms); Preprocessing
      (`patchNestedMarkdown`, `fixDoubleDollarNewLineLatex`) in den Flush
      verschoben; garantierter Flush bei Stream-Ende (inkl. Abort).
      `itemIndex`-Wechsel ist per Mount-Semantik abgedeckt (neue Message =
      neue Komponenten-Instanz → erster Flush mit Delay 0).
- [x] `gui/src/components/StyledMarkdownPreview/index.tsx`:
      `pastFileInfo`-Memo auf delta-stabile Inputs umgestellt — Cache gegen
      Referenz-Identitäten der konsumierten Inputs (`contextItems`/
      `editorState` der Items 0..index + `allSymbols`); Verhalten der
      Dateinamen-/Symbol-Auflösung unverändert.
- [x] ~~Optional ausgelagert: `gui/src/hooks/`-Hook~~ — nicht ausgelagert;
      die Einbettung in `index.tsx` bleibt übersichtlich (~60 Zeilen).
- [x] Kommentare im Code referenzieren diese Spec per Dateiname
      (`long-chat-window-freeze.md`).

## Forensik-Anhang (Re-Entry bei erneutem Auftreten)

1. Log-Ordner: `%APPDATA%\Code\logs\<yyyyMMddTHHmmss>\` → `main.log` nach
   `detected unresponsive` durchsuchen; Samples zeigen den Modus
   (MessagePort-/IPC-Flut = dieses Muster).
2. `windowN\renderer.log` + `windowN\exthost\exthost.log`: letzte Aktivität,
   „renderer closed the MessagePort", `fs-watch`-/`loadSubmenuItems`-Zeilen.
3. Session-Größen: `~/.continue/sessions/` nach LastWriteTime — >1 MB =
   Risikobereich.
4. Renderer-CPU: `Get-Process Code`, Delta-Messung über ~5 s.
5. Fehlendes Bindeglied für die finale Schuldzuweisung an konkreten
   GUI-Code: Renderer-CPU-Profil (Hinweis im main.log:
   aka.ms/vscode-tracing-cpu-profile).
