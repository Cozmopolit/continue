# Submenu Lazy Loading

**Status:** draft
**Date:** 2026-11-22

## Motivation

Large workspaces (CITT-Solution: ~4000 files, ~10s load time) overwhelm the
submenu system. The current implementation loads **all** files into memory
and renders them in the DOM, causing:

- React invariant #185 (Maximum update depth exceeded) crashes
- 10+ second blocking `walkDirs` calls on initial load
- Constant re-render pressure from 2s polling intervals
- Memory pressure from MiniSearch indexes over thousands of items

The defensive fixes (MAX_SUBMENU_ITEMS=1000, 15s polling) mitigate symptoms
but do not solve the root cause: the submenu is designed as an exhaustive
listing, not a search interface.

## Analysis

### Current Architecture

```
FileContextProvider.loadSubmenuItems()
  → walkDirs(workspaceDirs)           // ALL files, blocking
  → slice(-MAX_SUBMENU_ITEMS)         // hard limit
  → GUI: MiniSearch index over ALL items
  → GUI: render list in DOM
```

The GUI builds a MiniSearch index over the full result set and filters
client-side. This is fast for small workspaces but scales linearly with
workspace size.

### What Lazy Loading Would Mean

```
User types "contr"
  → GUI sends query to Core: context/loadSubmenuItems({ query: "contr" })
  → FileContextProvider: searchFiles("contr")  // server-side filter
  → returns ~15 matching items
  → GUI renders only those 15 items
```

No full workspace walk. No MiniSearch index over 4000 items. No DOM with
thousands of nodes.

### Existing Patterns to Leverage

- `ide.getSearchResults(query)` — VS Code search API, already available
- `walkDirCache` — caching layer for directory walks, could cache query results
- `SubmenuRefreshCoalescer` — already batches fs-watch events; could batch query requests
- `CodeContextProvider` TODO — already notes "Dynamically load submenu items based on the query"

### Constraints

- **UX tradeoff**: No fuzzy search over the full workspace unless the server
  supports it. Users must type precise prefixes or wait for server-side fuzzy
  matching.
- **Latency**: Each keystroke triggers a server round-trip. Debouncing
  (300-500ms) is required to avoid request storms.
- **Offline/air-gapped**: Server-side search requires the Core process; the
  GUI cannot fall back to client-side search if the Core is unavailable.
- **MiniSearch role**: Could be kept for ranking/sorting of the returned
  subset, or replaced by server-side relevance scoring.

## Affected Areas

- `core/context/providers/FileContextProvider.ts` — query-based search instead of walkDirs
- `core/context/providers/CodeContextProvider.ts` — same
- `core/protocol/coreWebview.ts` — extend `context/loadSubmenuItems` with `query` parameter
- `gui/src/context/SubmenuContextProviders.tsx` — debounced query sending, MiniSearch over subsets only
- `gui/src/components/mainInput/InputToolbar.tsx` (or wherever the submenu UI lives) — show loading state during query

## Open Questions

1. Should MiniSearch be kept for ranking of the returned subset, or should
   the server return pre-ranked results?
2. How to handle the "open files" priority (recently opened files first) in
   a query-based model? (Hint: `lastOpenFilesRef` can still boost ranking
   client-side.)
3. Should there be a fallback to full listing when the query is empty?
   (Probably yes — show open files + recently edited, not the full workspace.)
4. Is `ide.getSearchResults()` sufficient for file search, or do we need a
   dedicated `ide.searchFiles(pattern)` API?
