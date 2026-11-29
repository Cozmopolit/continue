# Configurable compaction model via `summarize` role

**Status:** Implementiert
**Date:** 2026-11-29

## Problem / Motivation

Compaction (`compact_conversation` tool, `conversation/compact` and
`conversation/forkWithSummary` handlers) always summarizes with
`selectedModelByRole.chat`. There is no way to run summaries on a different
model. On 2026-11-29 this broke in practice: with the chat model switched to
`mistral-large-4-0` (default `reasoning_effort: high`), the non-streaming
summary call returned the compaction prompt echoed back instead of a summary
(reproduced locally; on another agent it surfaced as the hard toast "Failed to
start new conversation with summary"). The same code path worked on the
previous chat model. A dedicated, selectable compaction model fixes this
independently of the main chat model and enables cost optimization (summaries
are long-input/short-output — a cheaper model with a strong prompt-cache
discount fits well).

## Scope

- Implement the already-existing `summarize` model role end-to-end so compaction
  uses `selectedModelByRole.summarize` when set, falling back to
  `selectedModelByRole.chat` when unset.
- Expose the role in the GUI model settings ("Additional model roles").

**Out of Scope:**

- Changing the summary prompt or compaction algorithm itself
  (`core/util/conversationCompaction.ts`, `conversationFork.ts` stay as-is).
- Per-request reasoning-level overrides (tracked separately in the CITT TD
  `reasoning-level-per-endpoint-only.md`).
- Migration of existing sessions/history.

## Analysis

- `modelRolesSchema` in `packages/config-yaml/src/schemas/models.ts` already
  includes `"summarize"` — no schema change needed for the role itself.
- The role is currently dead: `core/config/selectedModels.ts`
  (`rectifySelectedModelsFromGlobalContext`) excludes `summarize` from the
  rectified roles with comment "summarize not implemented yet";
  `core/config/load.ts` and `core/config/yaml/loadYaml.ts` set
  `selectedModelByRole.summarize: null // Not implemented` while still filling
  `modelsByRole.summarize` with models.
- Both compaction handlers in `core/core.ts` read
  `configHandler.loadConfig().config?.selectedModelByRole.chat` and throw
  "No chat model selected" otherwise; they pass that model into
  `compactConversation` / `forkSessionWithSummary`, which forward it to
  `generateConversationSummary(session, index, currentModel)`.
- GUI: `gui/src/pages/config/sections/ModelsSection.tsx` renders the
  "Additional model roles" toggle with hardcoded `ModelRoleRow`s for
  `apply`/`embed`/`rerank`; adding a `summarize` row follows the existing
  pattern (`handleRoleUpdate(role, model)` persists via GlobalContext, same as
  other roles).

## Solution

Selection rule: compaction uses `selectedModelByRole.summarize ??
selectedModelByRole.chat`. Error only when both are unset ("No chat model
selected" message stays, generalized to "No model selected for summarization"
when neither is set).

```ts
// core/core.ts, both handlers:
const config = (await this.configHandler.loadConfig()).config;
const currentModel =
  config?.selectedModelByRole.summarize ?? config?.selectedModelByRole.chat;
if (!currentModel) throw new Error("No chat model selected");
```

- `core/config/selectedModels.ts`: include `"summarize"` in the rectified role
  list (remove the exclusion comment); persist/lookup works via the existing
  GlobalContext mechanism like other roles.
- `core/config/load.ts`, `core/config/yaml/loadYaml.ts`: keep
  `modelsByRole.summarize` populated; `selectedModelByRole.summarize` defaults
  to `null` and is rectified from GlobalContext like `chat`.
- `gui/.../ModelsSection.tsx`: add `ModelRoleRow role="summarize"`
  displayName "Summarize", description "Used to generate conversation
  compaction summaries", inside the "Additional model roles" card; update the
  card subtitle to "Apply, Embed, Rerank, Summarize".
- Docs: `docs/` model-roles page gains a `summarize` entry (compaction
  summaries; falls back to chat model).

## Implementation Checklist

- [x] `core/core.ts`: both `conversation/compact` and `conversation/forkWithSummary` handlers select `summarize ?? chat`.
- [x] `core/config/selectedModels.ts`: add `"summarize"` to rectified roles; drop the "not implemented" comment.
- [x] `core/config/load.ts` + `core/config/yaml/loadYaml.ts`: adjust the `summarize: null` comments (role now implemented); keep `modelsByRole.summarize` populated.
- [x] `gui/src/pages/config/sections/ModelsSection.tsx`: add Summarize `ModelRoleRow` under "Additional model roles"; update subtitle.
- [x] `docs/` model-roles documentation: add `summarize` role entry.
- [x] Build green: `packages/config-yaml`, `core`, `gui` (`npm run build` / tsc per package; Junction-Regel beachten falls `packages/*` betroffen).
