# Extension-Host-Blockade durch synchrone BPE-Tokenzählung

**Status:** Offen — aus der Compaction-Forensik 2026-08-17 (zenith-Session)
übernommen; Fix ausstehend.
**Date:** 2026-10-31

## Problem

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

## Analysis

- BPE-Encoding ist CPU-bound und wächst mit der Textlänge; bei Histories im
  ~66–83k-Prompt-Token-Bereich, multipliziert über alle History-Items,
  entstehen Sekundenblockaden des Host-Event-Loops.
- Betroffen ist jeder Pfad, der die volle History token-zählt
  (Kontext-Kompilierung, Pruning, Compaction).
- Host-Blockade ≠ Renderer-Freeze: für das Fenster-Freeze-Muster bei langen
  Tunnel-Chats siehe `long-chat-window-freeze.md` (Renderer-Seite).

## Affected Areas

- `core/` — Tokenzählung/Kontext-Kompilierung: `compileChatMessages`,
  `countChatMessageTokens`, `countTokens` (BPE-`encode`).

Lösungswege gehören bei Aufnahme in eine Spec unter
`dev-docs/specifications/` (Lifecycle: `dev-docs/README.md`). Ansätze aus
der 08-17-Forensik sind im Agent-Memory notiert (Fragment
`zenith-compaction-forensik_2026_08_17`, `assistant:coding-agent`).
