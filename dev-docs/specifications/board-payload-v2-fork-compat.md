# board/pending Payload v2 — Multi-Board Compatibility

**Status:** implemented
**Date:** 2026-10-25
**Blocking:** Home-Board-Provisioning (`board_create`) darf erst nach Deploy dieser Änderung erfolgen — siehe hartes Gate unten.

## Problem / Motivation

CITT.MCP dient seit Commit `7adcb07d` (2026-10-25, "memory board substrate
(spec 05, slices A-D)") `board/pending` **über alle registrierten Boards
aggregiert** (spec 05, step 5.2). Der Fork-Vertrag ist noch **v1.2**
(single-board implizit) und parst den neuen Payload nicht mehr.

Sobald neben `github` ein zweites Board (Memory-Substrate) registriert ist,
bricht der Zod-Parse in `boardPending()`. Der Fehler wird in
`consumeBoardPending` geschluckt → "Board injection skipped" → leeres
Result. **Board-Watch läuft still ins Leere, ohne sichtbaren Fehler.**

Zusätzlich kollidieren Ack/Dedupe über Board-Grenzen, weil Topic-Namen und
Message-IDs nur **pro Board** eindeutig sind, der Fork sie aber **global**
behandelt: ein Memory-Board und das GitHub-Board haben praktisch garantiert
ein gleichnamiges Topic (`allgemein`, `to-<handle>`), und ihre ID-Räume
überlappen (Memory-Fragment-IDs klein, GitHub-Comment-IDs groß).

## Scope

Fork-seitige Kompatibilität mit dem Multi-Board-Payload von
`board/pending` / `board/ack` (CITT spezifiziert in spec 05 step 5.2,
implementiert `BoardPendingGateway.cs`):

- `board/pending` Response-Schema auf Board-qualifizierte Shapes umstellen.
- Board-Dimension durch die gesamte Fork-Pipeline ziehen: Session-State,
  Akkumulation/Dedupe, Ack-Keying, Closed-Topic-Diff, Injection-Block.
- `board/ack` Payload um `board` erweitern.

**Out of Scope:** das eigentliche Home-Board-Provisioning (`board_create`,
Memory-Board-Anlage) — eigene Karte im Home-Kanban
(`provision-home-team-message-board.md`). Keine CITT-Seite (Server ist
bereits fertig und führend). Kein generisches Multi-Board-UI; der Fork muss
den Payload nur korrekt verarbeiten.

## Analysis

### Wire-Diff (v1.2 → spec 05 step 5.2)

| Feld               | v1.2 (Fork erwartet)         | v2 (Server sendet seit 7adcb07d)           |
| ------------------ | ---------------------------- | ------------------------------------------ |
| `messages[].board` | — (absent)                   | `board: string` **neu**                    |
| `latestByTopic`    | `Record<topic, id>` (Objekt) | `[{ board, topic, latestId }]` (**Array**) |
| `emptyTopics`      | `string[]`                   | `[{ board, topic }]` (Objekt-Array)        |
| `closedTopics`     | `string[]`                   | `[{ board, topic }]` (Objekt-Array)        |
| `omitted`          | `{ count, oldestOmittedId }` | `{ count, oldestOmittedId, board, topic }` |

Betroffene Server-Stelle: `CITT.Library/Mcp/BoardPendingGateway.cs:255-288`.

### Bruchpunkte im Fork (aktueller Stand `main` @ 21aac82f)

1. **Parse-Bruch (still).** `core/context/mcp/MCPConnection.ts:126-155`
   (`BoardPendingSchema`): `latestByTopic` als `z.record(...)` und
   `closedTopics`/`emptyTopics` als `z.array(z.string())` validieren den
   neuen Array-/Object-Shape nicht → Zod wirft. `core.ts`-Pfad /
   `consumeBoardPending` (`core/board/boardClient.ts`) fängt →
   "Board injection skipped" → `EMPTY_RESULT`. Watch erscheint "gesund",
   liefert aber nie Messages.

2. **Ack-Keying (falsch-attribuiert).** `core/index.d.ts` `BoardAck =
{ topic, upToCommentId }` — keine board-Dimension. Server-State ist
   `(handle, board, topic)`, Ack-Merge pro `(board, topic)`. Ein Fork-Ack
   auf `topic:"allgemein"` kann nicht zwischen `github:allgemein` und
   `memory:allgemein` unterscheiden → falscher Cursor → verlorene oder
   dauerhaft wiederholte Zustellung.

3. **Dedupe/Delivered-IDs (frisst Messages).**
   `gui/src/util/boardInjection.ts` dedupliziert per `Set<number>(m.id)` und
   `ackByTopic[m.topic]` **global, board-übergreifend.** Memory-Message-IDs
   (Fragment-IDs) und GitHub-Comment-IDs überlappen → eingehende Messages,
   deren `id` bereits gesehen wurde, werden still gedroppt, und
   `ackByTopic["allgemein"]` übersteuert sich gegenseitig.

4. **Closed-Topic-Diff (kollidiert).**
   `boardClient.ts diffClosedTopics` + `board-state.json.closedTopicsSeen`
   und `session.closedTopicsNotified` sind `string[]` topic-only →
   Close-Signale gleichnamiger Topics auf verschiedenen Boards
   vermischen sich.

### CITT-Seite (kein Handlungsbedarf, bestätigend)

- `BoardWatcherService` iteriert alle registrierten Boards und füllt
  `BoardPendingBuffer` idempotent.
- Memory-Substrate (`MemoryBackingStore.CheckConfiguration() => null`) geht
  nie in probe-mode.
- IDs sind dokumentiert "only monotonic within one board" — der Fork darf
  Cross-Board-Monotonie nicht annehmen.

## Solution

Board-Dimension als erstklassigen Schlüssel durch den Fork ziehen. Ein
Message-/Topic-Identität ist **`(board, topic)`**, eine Message-ID
**`(board, id)`**.

### 1. Response-Schema (`core/context/mcp/MCPConnection.ts`)

`BoardPendingSchema` auf v2-Shapes umstellen:

```ts
messages: z.array(z.object({
  board: z.string(),          // NEU
  topic: z.string(), id: z.number(), from: z.string(), to: z.string(),
  re: z.number().nullish().transform(v => v ?? undefined),
  createdAt: z.string(), body: z.string(),
})),
latestByTopic: z.array(z.object({
  board: z.string(), topic: z.string(), latestId: z.number(),
})),
emptyTopics: z.array(z.object({ board: z.string(), topic: z.string() })).optional(),
closedTopics: z.array(z.object({ board: z.string(), topic: z.string() })).optional(),
omitted: z.object({
  count: z.number(), oldestOmittedId: z.number(),
  board: z.string(), topic: z.string(),   // NEU
}).optional(),
warning: z.string().optional(),
```

### 2. Typ-Kontrakt (`core/index.d.ts`)

- `BoardMessage` um `board: string` erweitern.
- `BoardPendingResult.latestByTopic` →
  `{ board: string; topic: string; latestId: number }[]`;
  `emptyTopics`/`closedTopics` → `{ board: string; topic: string }[]`;
  `omitted` um `board`/`topic`.
- `BoardAck` um `board: string` erweitern.
- `BoardConsumeResult.newClosedTopics` → Board-qualifiziert (siehe unten).

### 3. Ack-Keying `(board, topic)` — Transportkette

Das Ack-Array wird an drei Stellen montiert/durchgereicht, alle drei ziehen
um:

- `gui/src/redux/thunks/streamNormalInput.ts` baut das `BoardAck[]` aus
  `Object.entries(session.board.ackByTopic)` — **Split am LETZTEN `:`**:
  Board-IDs können selbst `:` enthalten (Substrat-Namensraum, z. B.
  `board:home` für das Memory-Board); Topic-Titel enden in der Praxis
  nicht mit `:`. Der Split am ersten `:` ist eine Falle, die `board:home`
  als Board `board` + Topic `home:...` zerlegen würde — Live-Bug 2026-10-25,
  Ack-Rejection `unknown board 'board'`.
- `gui/src/redux/thunks/fetchBoardPending.ts` `ackBoardMessages` reicht das
  Array typgetreu durch.
- `core/board/boardClient.ts` `ackBoard` sendet die Einträge unverändert
  (ein Eintrag pro `(board, topic)` mit `board`-Feld).

Dazu kommt die `board/ack`-Transportnaht in `core/protocol/core.ts` +
`core/protocol/passThrough.ts` (inkl. `MessageTypes.kt`-Sync) — kein
Schema-Change, aber die Signatur folgt der `BoardAck`-Typänderung.

In-memory-Keys (`ackByTopic`, Dedupe, Eviction) bleiben Strings im Format
`${board}:${topic}` / `${board}:${id}`; Persistenzformate siehe §4.

- Dedupe-Identität von `m.id` auf **`${board}:${id}`** umstellen (gilt auch
  für `tooLargeIds`, `deliveredIds`).
- `omittedOldestId` bleibt eine `number`, bekommt aber Board/Topic-Kontext
  aus dem `omitted`-Feld (Single-Topic-Semantik des Server-Caps) für den
  Backlog-Hint.
- Window-/Eviction-Logik (20 Messages / 40k chars) bleibt board-übergreifend
  global — nur Identität/Dedupe wird board-qualifiziert.

### 4. Closed-Topic-Diff (`boardClient.ts diffClosedTopics`)

- Vergleich/Sets über **`${board}:${topic}`** (in-memory Strings); der
  Rückbau passiert am **letzten** `:` (Board-IDs wie `board:home` dürfen
  selbst `:` enthalten).
- **Persistenzformat Wechsel:** `board-state.json.closedTopicsSeen` wird
  `{ board, topic }[]` statt `string[]` — eindeutig, weil Topic-Titel `:`
  enthalten können. Load-Migration: String-Einträge werden **einfach
  verworfen** (best-effort Semantik: einmaliges Re-Wake auf dem nächsten
  Peek ist der akzeptierte Preis; Objekt-Einträge werden erkannt und
  behalten). Kein BC-Fenster.
- `newClosedTopics` (Core→GUI) wird Board-qualifiziert als
  `{ board, topic }[]`; der GUI-Key für `closedTopicsNotified/Delivered`
  ist `${board}:${topic}`; die gerenderte Close-Zeile zeigt das
  Board-Präfix (z. B. `memory:allgemein`).

### 5. Injection-Block (`boardInjection.ts renderBoardInjectionBlock`)

- Gruppierung nach `(board, topic)`; Überschrift trägt das Board
  (z. B. `## Topic: allgemein [memory]`).
- `msg_read`-Pointer / Backlog-Hinweise referenzieren board + topic
  explizit (konkrete Syntax an der `msg_read`-Tool-Signatur orientiert —
  board, topic, id als Argumente; kein Free-Text-Raten).

### 6. Type-/State-Nebenstellen

- `BoardSessionState` (`gui/src/util/boardInjection.ts`):
  `tooLargeIds`/`deliveredIds` werden `string[]` (`${board}:${id}`);
  `closedTopicsNotified`/`closedTopicsDelivered` bleiben `string[]`,
  tragen jetzt aber `${board}:${topic}`-Keys.
- `gui/src/redux/slices/sessionSlice.ts` übernimmt die Typänderungen
  1:1; Slice-State ist flüchtig (kein Persist-Migrationspfad nötig).
  Zu verifizieren bei Implementierung: `state.session.board` darf in
  keinem persistierten Session-File landen (reine In-Memory-Nutzung).
- Die bestehende Vitest-Suite `core/board/boardClient.vitest.ts`
  mockt die alten Shapes und wird im selben Commit auf die v2-Shapes
  umgezogen (Test-Delta fährt im Implementierungs-Commit mit).
- `latestByTopic` ist aktuell deklariert, aber im Fork ungenutzt
  (Cursor-Semantik lebt serverseitig) — die Typ- und Schema-Änderung
  ist hier rein strukturell; kein Konsument bricht.

### Reihenfolge-Sicherheit

Client und Server können nicht gleichzeitig deployen (Fork-Extension und
CITT.MCP sind getrennte Artefakte). Der Server sendet bereits v2. Der Fork
muss daher nach dem Deploy **v2-only** sprechen; ein v1.2-Fallback ist nicht
erforderlich (kein gestaffeltes Rollout Szenario — das Home-System setzt
beides neu auf, bevor das erste Memory-Board existiert).

## Hartes Gate (Sequenz)

`board_create` für das Home-Board (Home-Kanban:
`provision-home-team-message-board.md`) **darf erst ausgeführt werden,
nachdem diese Fork-Änderung implementiert, deployed und gegen eine
2-Board-Config verifiziert ist.** Vorher liefert jeder `board/pending`-Call
einen Parse-Skip (still) und — bei gleichnamigen Topics — falsch
attribuierte Acks.

## Acceptance Criteria

- `board/pending` mit **zwei** registrierten Boards (`github` + einem
  Memory-Board), beide mit gleichnamigem Topic (z. B. `allgemein`), wird
  fehlerfrei geparst (kein "Board injection skipped").
- Messages beider Boards erscheinen getrennt (nach `(board, topic)`
  gruppiert) im Injection-Block; keine Message wird durch Cross-Board-ID-/
  Topic-Kollision gedroppt.
- `board/ack` sendet pro `(board, topic)`; nach dem Ack liefert der
  Folge-Peek diese Topics nicht erneut, auf **keinem** der Boards falsch
  gewassert.
- Bei **einem** registrierten Board (nur `github`) verhält sich Board-Watch
  unverändert korrekt (Regression).
- `tsc --noEmit` sauber für die geänderten Board-Typen.
