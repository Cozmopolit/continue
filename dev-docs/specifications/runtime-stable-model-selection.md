# Runtime-stable model selection

**Status:** Implementiert
**Date:** 2026-11-29

## Problem / Motivation

Switching the chat model in one VS Code window sometimes changes the model in
other concurrently open windows. Root cause: the model selection is persisted
globally in `~/.continue/index/globalContext.json`
(`selectedModelsByProfileId[profileId][role]`, written by the
`config/updateSelectedModel` handler in `core/core.ts` via
`GlobalContext.updateSelectedModel`). Every config reload re-reads that file:
`rectifySelectedModelsFromGlobalContext` (`core/config/selectedModels.ts`,
called from `doLoadConfig`) applies the persisted titles to
`config.selectedModelByRole`, and `ConfigHandler.reloadConfig` then broadcasts
the result to all webviews via the `configUpdate` message
(`BROADCAST_MESSAGE_TYPES` in `extensions/vscode/src/extension/VsCodeMessenger.ts`).
Since no file watcher observes `globalContext.json`, the other window only
notices when it happens to reload its config for an unrelated reason (config
file watch, MCP event, profile refresh) — hence the seemingly random behavior.

Desired behavior: the model selection is read from `globalContext.json` once at
session start (so a restart keeps the last choice), but is never re-read from
the global file during the runtime of a window. A model switch in another
window must not change the model of a running session.

## Scope

- `core/config/ProfileLifecycleManager.ts`: carry the current
  `selectedModelByRole` across runtime reloads instead of letting
  `rectifySelectedModelsFromGlobalContext` re-apply the global file.
- `core/core.ts` (`config/updateSelectedModel` handler): update the carried
  selection before reloading, so the window's own switch still takes effect.

**Out of Scope:**

- GUI changes (the `configUpdate` broadcast now carries the stable selection;
  no GUI change needed).
- Per-request model overrides in `llm/streamChat` (protocol change, not
  needed for this fix).
- Keying `globalContext.json` per window (the file stays global; it is only
  read once per window lifetime as the boot value).
- Other `globalContext` keys (`sharedConfig`, profile selection, …) keep
  their current reload semantics.

## Analysis

- Config load paths: initial load and runtime reload both funnel through
  `ProfileLifecycleManager.loadConfig(additionalContextProviders, forceReload)`.
  Initial load: no `savedConfigResult` yet → `rectifySelectedModelsFromGlobalContext`
  applies the persisted selection (desired boot behavior). Runtime reload:
  `reloadConfig()` clears the saved result and calls `loadConfig(..., true)` —
  at this point the persisted selection is re-applied from `globalContext.json`
  (the bug).
- `ProfileLifecycleManager` is one instance per profile, so a per-instance
  snapshot of the selected model titles is naturally per-profile, matching the
  `selectedModelsByProfileId[profileId]` keying of the global file.
- `core/core.ts` `config/updateSelectedModel` writes the new title to
  `globalContext` and then reloads — with a pure carry-over this own change
  would be reverted, so the handler must update the carried snapshot before
  the reload.
- Known accepted edge: `rectifySelectedModelsFromGlobalContext` still runs on
  every reload and may rewrite `globalContext.json` in its `fellBack` branch
  (only when the persisted title no longer matches any available model). This
  is pre-existing behavior and harmless for this fix; the carry-over
  afterwards always wins for the running window.

## Solution

In `ProfileLifecycleManager`:

- Add a private snapshot `selectedModelTitles?: Partial<Record<ModelRole, string | null>>`.
  It is intentionally NOT cleared in `clearConfig()` — it represents this
  profile's last selection and must survive reloads (and profile switches
  away and back); only a fresh instance (first load of the profile) starts
  without one and therefore reads `globalContext.json` via rectify.
- In `loadConfig`, after a successful `result.config`:
  - If `forceReload` is true AND a snapshot exists: for each role with a
    snapshot title, find the model with that title in
    `result.config.modelsByRole[role]` and assign it to
    `result.config.selectedModelByRole[role]`. If no title matches (model
    removed from config), keep the rectify result (fallback) for that role.
  - Update the snapshot from the resulting `selectedModelByRole` (titles).
- Add public `setSelectedModelRole(role: ModelRole, title: string | null)`:
  sets `snapshot[role] = title` (creating the snapshot if absent).

In `core/core.ts`, handler `config/updateSelectedModel`:

```ts
const newSelectedModels = this.globalContext.updateSelectedModel(
  msg.data.profileId,
  msg.data.role,
  msg.data.title,
);
this.configHandler.currentProfile?.setSelectedModelRole(
  msg.data.role,
  msg.data.title,
);
await this.configHandler.reloadConfig("Selected model update (...)");
```

Result: boot reads the global file once; runtime reloads keep the window's own
selection; the window's own explicit switch updates the snapshot and thus
survives its own reload. Other windows are unaffected at runtime because
their reloads no longer re-read the global file.

## Implementation Checklist

- [x] `core/config/ProfileLifecycleManager.ts`: add `selectedModelTitles` snapshot field, carry-over logic in `loadConfig` on `forceReload`, public `setSelectedModelRole(role, title)`; do not clear the snapshot in `clearConfig()`.
- [x] `core/core.ts`: `config/updateSelectedModel` handler calls `currentProfile.setSelectedModelRole(role, title)` before `reloadConfig`.
- [x] Build green: `core` (`npm run build` / tsc).
