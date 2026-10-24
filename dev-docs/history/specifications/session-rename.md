# Session Rename — manuelles Umbenennen von Conversations (History + Tabs)

**Status:** **Implementiert** (2026-10-24) — Core `tsc:check` grün,
GUI-Build (tsc + vite) grün, gezielte Tests 21/21 grün (core-jest,
`util/history` — inkl. 3 Rename-Fälle: regulärer Rename,
Missing-Session-No-op, Corrupt-File-No-op). Kotlin-Sync-Eintrag in
`MessageTypes.kt` nicht bau-verifiziert (kein Gradle-Build in dieser
Umgebung; 1-Zeilen-Listeneintrag).
**Date:** 2026-10-24

## Problem / Motivation

Session-Titel entstehen heute automatisch: LLM-generiert (3–4 Wörter) nach
der ersten Assistant-Antwort, Fallback auf die erste User-Message (Details:
`ChatDescriber` in `core/util/chatDescriber.ts`, Trigger in
`gui/src/redux/thunks/session.ts`). Für wichtige Conversations, die Tage
später fortgesetzt werden sollen, sind solche Titel oft nicht
aussagekräftig — der User will sie selbst benennen können.

Zwei Defizite:

1. **Chat History:** Ein Inline-Rename existiert bereits (Pencil-Button
   im Hover-Strip von `HistoryTableRow`), ist aber klobig verdrahtet:
   die komplette Session wird via `getSession` in den Webview geladen und
   via `history/save` komplett zurückgeschrieben. Im Fork triggert
   `history/save` zusätzlich den Transcript-Dump nach CITT-Memory
   (`continue-transcript-dump.md`) — jedes Renaming löst also einen
   vollen Dump aus.
2. **Tabs:** Es gibt gar keine Möglichkeit, einen Tab/Session umzubenennen
   (`TabBar` kennt nur onClick, Middle-Click-Close und Close-Button).

Ziel: ein schlanker Rename-Pfad (nur `sessionId` + `title` über die
Leitung, kein Transcript-Dump) mit zwei GUI-Einstiegen: Rechtsklick auf
den Tab und die bestehende History-Zeile.

## Scope

- **Core:** `HistoryManager.rename(sessionId, title)`, Protokoll-Methode
  `"history/rename"` inkl. PassThrough (VS Code: `passThrough.ts`,
  JetBrains: `MessageTypes.kt`) und Handler (bewusst ohne
  `dumpTranscript`).
- **GUI:** neuer `renameSession`-Thunk; `HistoryTableRow` darauf
  umverdrahtet; `TabBar` mit Rechtsklick-Menü + Inline-Input;
  `tabsSlice`-Reducer zum Syncen der Tab-Titel (aktive Session wird über
  das bestehende `updateSessionMetadata` bedient — der ungenutzte
  `updateSessionTitle`-Reducer bleibt unberührt).

**Out of Scope:**

- Rename in der CLI
- Titel-Eindeutigkeit / Duplikatsprüfung (doppelte Titel sind erlaubt)
- Update des CITT-Transcript-Dumps beim Renaming — der nächste reguläre
  Save bringt den neuen Titel ins Dump mit (Designentscheidung 1)
- JetBrains-spezifische Abweichungen (GUI ist shared; Feature greift in
  beiden IDEs)
- Tests — eigene Phase nach `_IMPLEMENTATION.md` (Phase 4)

## Analysis

Verifizierter Ist-Zustand (Stand 2026-10-24):

- **Auto-Title-Trigger:** `saveCurrentSession` erzeugt einen LLM-Titel
  nur, solange `title === NEW_SESSION_TITLE` ("New Session",
  `core/util/constants.ts`). Folge: Ein manuell benannter Titel wird nie
  vom LLM überschrieben. Early-Renaming einer noch unbenannten Session
  unterdrückt die Auto-Benennung — das ist gewollt (Designentscheidung 3).
- **Bestehender History-Pencil** (`HistoryTableRow.tsx`, `handleKeyUp`):
  lädt die volle Session, dispatcht den `updateSession`-Thunk →
  `history/save`. Code-Kommentar selbst: _"imperfect solution of loading
  session just to update it"_.
- **`history/save`-Handler** (`core/core.ts`):
  `historyManager.save(msg.data)` + `void dumpTranscript(...)` — der Dump
  ist ein Handler-Side-Effect, keine Eigenschaft von `save()` selbst. Ein
  eigener Handler für Rename hat ihn deshalb nicht.
- **`HistoryManager`** (`core/util/history.ts`): nur
  `list`/`load`/`save`/`delete`/`clearAll`. `save(session)` benötigt die
  vollständige `Session` und schreibt Session-Datei plus `sessions.json`
  (letztere wird bei jeder Mutation ohnehin komplett neu serialisiert —
  etabliertes Muster). **Falle (Phase-1-Verifikation):** `load()` wirft
  bei fehlender Session **nicht** — es liefert eine synthetische
  Fallback-Session (`history: []`, Titel "New Session"). Ein blindes
  `load` → `save` würde also ein Phantom anlegen (neue Session-Datei +
  Metadateneintrag). `rename` braucht daher einen expliziten
  `fs.existsSync(getSessionFilePath(...))`-Guard (Muster: `delete()`).
- **Protokoll** (`core/protocol/core.ts`, `passThrough.ts`):
  `history/list|delete|load|save|share|clear` existieren, kein Rename.
  **JetBrains-Sync (Phase-1-Verifikation):** Das Kotlin-Pendant
  `extensions/intellij/src/main/kotlin/com/github/continuedev/continueintellijextension/constants/MessageTypes.kt`
  führt eine eigene `PASS_THROUGH_TO_CORE`-Liste (Kommentar: "Keep in
  sync with core/protocol/passThrough.ts"; der Fork hält sie aktuell,
  vgl. `board/consumePending`). Ohne dortigen Eintrag würde der
  Rename-Request in JetBrains still verschluckt und der GUI-Await nie
  settle. Der `ContinueBrowser.kt`-Pfad im Header-Kommentar von
  `passThrough.ts` ist veraltet (Datei liegt in `browser/`, enthält aber
  keine Liste — `MessageTypes.kt` ist das Sync-Ziel).
- **`sessionSlice.ts` (Phase-1-Verifikation):** Der Reducer
  `updateSessionTitle` existiert ungenutzt, ist aber **nicht nötig**:
  `updateSessionMetadata` setzt bei Match mit der aktiven Session
  ohnehin `state.title` (`sessionSlice.ts`, Zeile ~1006) — der TabBar-
  Effect nimmt das auf. Der tote Reducer bleibt unberührt.
- **`tabsSlice.ts`:** `tab.title` ist eine _Kopie_ von
  `state.session.title`, synchronisiert nur über `handleSessionChange`
  (Session-Wechsel / Titel-Change der aktiven Session). Hintergrund-Tabs
  einer renamed Session brauchen daher ein explizites Update
  (Designentscheidung 2).
- **`TabBar.tsx`:** keine Context-Menu-Infrastruktur; in der GUI existiert
  kein wiederverwendbares Context-Menu- oder Text-Input-Dialog-Komponente
  (nur `TextDialog`-Host, `ConfirmationDialog`, spezialisierte Dialoge).
  Das Tab-Menü wird daher lokal in `TabBar` umgesetzt.

Designentscheidungen (mit User abgestimmt, 2026-10-24):

1. `"history/rename"` läuft **ohne Transcript-Dump**.
2. Tab-Titel werden über einen eigenen `tabsSlice`-Reducer explizit
   aktualisiert.
3. Early-Renaming blockiert die Auto-Benennung — gewolltes Verhalten,
   kein zusätzlicher Code nötig (folgt aus dem `NEW_SESSION_TITLE`-Check).

## Solution

### Core

```ts
// HistoryManager (core/util/history.ts)
rename(sessionId: string, title: string): void
```

- Existenzcheck `fs.existsSync(getSessionFilePath(sessionId))` zuerst —
  keine Session → no-op (Debug-Log), kein Exception-Pfad für den
  GUI-Flow. Schutz vor Phantom-Anlagen, da `load()` nicht wirft.
- Danach: Session **direkt** lesen und parsen (`JSON.parse` im
  try/catch, Parse-Fehler → Warnung + Abbruch vor `save()`) —
  bewusst **nicht** via `load()`: dessen Fallback auf eine synthetische
  Leer-Session ist eine Lese-Pfad-Resilienz und würde im Schreibpfad
  eine korrupte Session-Datei mit der leeren Fallback-Session
  überschreiben (CodeRabbit-Finding, Phase 3). `title` setzen, an
  `save()` delegieren — Session-Datei und `sessions.json`-Eintrag werden
  konsistent aktualisiert, die Manager-Logik bleibt singular.

Protokoll (`core/protocol/core.ts`):

```ts
"history/rename": [{ id: string; title: string }, void];
```

- Eintrag in `WEBVIEW_TO_CORE_PASS_THROUGH` (`passThrough.ts`) **und** in
  der JetBrains-Liste `PASS_THROUGH_TO_CORE`
  (`MessageTypes.kt`, s. Analysis).
- Handler in `core/core.ts` neben den bestehenden `history/*`-Handlern:
  `on("history/rename", (msg) => historyManager.rename(msg.data.id, msg.data.title))`
  — bewusst **ohne** `dumpTranscript` (Abgrenzung zum
  `history/save`-Handler).

### GUI

**Thunk `renameSession(sessionId, title)`** in `gui/src/redux/thunks/session.ts`:

1. Titel leer nach Trim oder unverändert → no-op.
2. Optimistisch: `updateSessionMetadata({ sessionId, title })` — deckt
   auch den Titel der aktiven Session ab (der Reducer setzt bei Match
   `state.title`), der TabBar-Effect (`handleSessionChange`) übernimmt
   den aktiven Tab automatisch. Der tote `updateSessionTitle`-Reducer
   bleibt ungenutzt.
3. `setTabTitle({ sessionId, title })` — aktualisiert alle übrigen an die
   Session gebundenen Tabs (neuer Reducer, s.u.).
4. `ideMessenger.request("history/rename", { id: sessionId, title })`;
   Fehler → **Rollback** beider optimistischer Updates auf den zuvor
   gemerkten Titel, dann `throw`. Begründung (CodeRabbit-Finding,
   Phase 3): ohne Rollback zeigt der State den optimistischen Titel,
   und ein Retry mit demselben Titel träfe den No-op-Check aus
   Schritt 1 — die Umbenennung wäre unwiederholbar verloren.
5. `refreshSessionMetadata({})`.

**`tabsSlice.ts`:** neuer Reducer

```ts
setTabTitle: (state, { payload: { sessionId, title } }) =>
  // tab.title = title für alle Tabs mit tab.sessionId === sessionId
```

**`HistoryTableRow.tsx`:** `handleKeyUp`/Enter dispatcht stattdessen
`renameSession(sessionMetadata.sessionId, sessionTitleEditValue)`; der
`getSession` + `updateSession`-Block und der "imperfect solution"-Kommentar
verschwinden. UI-Verhalten bleibt: Enter bestätigt, Escape/Blur verwirft.

**`TabBar.tsx`:**

- `onContextMenu` auf dem Tab-Element öffnet ein kleines lokales Menü an
  der Cursor-Position mit einem Eintrag ("Rename"). Menü schließt über
  Auswahl, Klick/Rechtsklick außerhalb, Escape.
- Nach Auswahl: Tab-Titel wird zu einem fokussierten Inline-Input
  (VS-Code-Style, bestehender Tab-Title-Knoten wird getauscht),
  vorgefüllt mit dem aktuellen Titel. Enter bestätigt
  (`renameSession`), Escape und Blur verwerfen — konsistent mit
  `HistoryTableRow`.

## Implementation Checklist

- [x] `core/util/history.ts`: `HistoryManager.rename(sessionId, title)`
      (`existsSync`-Guard, dann load → title → `save()`, no-op bei fehlender
      Session)
- [x] `core/protocol/core.ts`: Protokolltyp
      `"history/rename": [{ id: string; title: string }, void]`
- [x] `core/protocol/passThrough.ts`: `"history/rename"` in
      `WEBVIEW_TO_CORE_PASS_THROUGH`
- [x] `extensions/intellij/.../constants/MessageTypes.kt`:
      `"history/rename"` in `PASS_THROUGH_TO_CORE` (Sync-Pflicht laut
      Header-Kommentar von `passThrough.ts`)
- [x] `core/core.ts`: Handler `on("history/rename", …)` ohne
      `dumpTranscript`
- [x] `gui/src/redux/slices/tabsSlice.ts`: Reducer `setTabTitle`
- [x] `gui/src/redux/thunks/session.ts`: Thunk `renameSession`
      (No-op-Checks, optimistisches `updateSessionMetadata`, `setTabTitle`,
      `history/rename`, Refresh)
- [x] `gui/src/components/History/HistoryTableRow.tsx`: Enter-Flow auf
      `renameSession` umstellen, `getSession`/`updateSession`-Pfad entfernen
- [x] `gui/src/components/TabBar/TabBar.tsx`: `onContextMenu` + lokales
      Rename-Menü + Inline-Input (Enter bestätigt, Escape/Blur verwirft)
- [x] Build-Verifikation: Core-Typcheck + GUI-Build grün
- [x] Spec nachziehen: Checklist abhaken, Status → Implementiert
