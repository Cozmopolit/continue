# Context Token Statistics

**Status:** Implemented

## Motivation

The context indicator exposes only aggregate input tokens and utilization. It
cannot explain how much of the compiled request consists of system instructions,
tool definitions, conversation messages, or tool results.

The tooltip is a statistics surface, not an action menu. Compaction controls are
already available elsewhere in the GUI; duplicating them here adds interaction
without improving the statistics.

## Scope

- Extend the existing compile-chat result with a token breakdown and budget data.
- Carry that snapshot through the existing GUI session state.
- Replace the context tooltip with a read-only, structured statistics view.
- Preserve the toolbar indicator and its model-change visibility behavior.

**Out of scope:** Changes to token estimators, context limits, output reservation,
provider request formatting, overflow handling, compaction, CLI behavior,
per-delta counting, cost accounting, provider usage reconciliation, or automatic
recommendations. No new configuration settings are required.

## Existing Behavior and Pruning

The GUI requests `llm/compileChat` in `streamNormalInput.ts` before streaming each
request. `core/core.ts` delegates to the selected chat model;
`BaseLLM.compileChatMessages` in `core/llm/index.ts` calls the implementation in
`core/llm/countTokens.ts`. The GUI stores the returned utilization and token
counts before starting `llmStreamChat` with `precompiled: true`.

Tool continuations also dispatch `streamNormalInput` through
`streamResponseAfterToolCall.ts`. The indicator therefore represents the latest
successfully compiled request, including requests within a tool loop. It does
not continuously include the assistant response currently streaming or tool
results not yet included in a subsequent request.

### No conversation-history pruning

`compileChatMessages` retains all counted history messages. It has no
budget-driven history-removal loop:

- Non-negotiable elements exceeding a known context limit cause a hard error.
- Full history exceeding the remaining budget causes a hard error explicitly
  stating that no messages were dropped.
- `didPrune` is initialized to `false` and returned unchanged.
- With an unknown context limit, a fallback is used for the statistics; the
  known-limit overflow checks are not applied.

`streamNormalInput.ts` maps these overflow errors to the existing visible
`out-of-context` or `history-exceeds-context` GUI error. A failed compilation
neither starts the stream nor supplies a new statistics snapshot.

The `isPruned` color and warning in `ContextStatus.tsx` are legacy UI behavior,
not evidence of active history pruning. This feature removes that presentation
from the context indicator without changing the wider `didPrune`/`isPruned`
contract or its consumers.

This statement is specific to budget-driven conversation-history removal in the
GUI chat compilation path. Existing message normalization and provider-specific
formatting are not changed. Raw-completion prompt truncation in
`core/llm/index.ts`, autocomplete context selection, and CLI compaction are
separate mechanisms and remain outside this specification.

## Statistics Contract

Add an optional `contextTokenBreakdown` field to `CompiledMessagesResult` in
`core/index.d.ts`. Its object contains the following numeric fields:

| Field                      | Meaning                                                     |
| -------------------------- | ----------------------------------------------------------- |
| `systemInstructionsTokens` | Count of the system message retained by compilation         |
| `toolDefinitionsTokens`    | Existing native tool-definition estimate                    |
| `messagesTokens`           | Count of retained non-system, non-tool messages             |
| `toolResultsTokens`        | Count of retained messages with role `tool`                 |
| `contextWindowTokens`      | Effective context length used in the budget calculation     |
| `reservedOutputTokens`     | Output reserve actually subtracted from that budget         |
| `safetyBufferTokens`       | Counting safety buffer actually subtracted from that budget |

Include `contextWindowSource` with values `known` or `fallback`, based on whether
`knownContextLength` was supplied. The current compiler supplies the complete
object on every successful compilation. Making the field optional preserves
consumers and response fixtures that only supply the existing aggregate data.

The existing `inputTokens`, `availableTokens`, and `contextPercentage` fields
remain authoritative and retain their semantics.

### Accounting rules

The four input groups are disjoint and exhaustive for the existing input-token
estimate:

- `systemInstructionsTokens + toolDefinitionsTokens + messagesTokens + toolResultsTokens = inputTokens`.
- `contextWindowTokens - reservedOutputTokens - safetyBufferTokens = availableTokens`.
- `contextPercentage = inputTokens / availableTokens`.

Reuse the counts already produced by compilation. Attribute each history
message's count by role while performing the existing exact-or-estimated
history pass. Attribute the last sequence's counts in its existing counting
loop as well; that sequence can contain both assistant and tool messages.
Do not count the history again to build the breakdown, and do not move messages
between the existing history and last-sequence counting paths.

`messagesTokens` includes user messages, assistant text, thinking messages,
assistant tool-call payloads, and their existing per-message overhead.
`toolResultsTokens` includes tool-result content, tool-call identifiers, and
existing tool-result overhead. Image estimates belong to their containing
message's group.

Tool instructions embedded in the system message by the non-native tool
framework remain part of system instructions. This is an accounting breakdown
of the compiled representation, not a semantic reclassification of prompt text.
The tool-definition group reuses the compiler's existing estimate, including its
existing overhead behavior; this feature does not recalibrate it.

### Output reserve and fallback

The compiler currently subtracts `min(MIN_RESPONSE_TOKENS, maxTokens)`, where
`MIN_RESPONSE_TOKENS` is 1000, rather than the entire configured output maximum.
`reservedOutputTokens` exposes that exact value. The tooltip must not present
`maxTokens` as the subtracted reserve or claim that the reserve is the maximum
possible response length.

The safety buffer follows `getTokenCountingBufferSafety`. The effective window
uses `knownContextLength` or the existing `DEFAULT_PRUNING_LENGTH` fallback.
A fallback window must be visibly labeled as a fallback estimate, not presented
as a confirmed model limit.

## Snapshot Lifecycle

Extend `setContextPercentage` and session state to carry the optional breakdown
alongside the aggregate counts. `streamNormalInput.ts` forwards all of these
values from the same successful compile response in one dispatch.

- A response without a breakdown clears any previous breakdown; no stale group
  values may survive a newer aggregate snapshot.
- All existing resets of context statistics also clear the breakdown, including
  message resubmission, deletion, and session replacement/loading.
- The breakdown is transient GUI state, not a new persisted session field.
- Preserve the existing hiding behavior after a model change until fresh
  compilation data becomes available under the existing history-change logic.
- A failed compilation does not invent new statistics. Any retained prior
  snapshot remains explicitly labeled as the last successfully compiled request.

## Tooltip Presentation

`ContextStatus.tsx` renders a non-interactive tooltip with consistent aligned
columns, theme-aware styling, and the following content:

### Header

- Title: **Context**.
- Aggregate input tokens / available input budget and utilization percentage.
- A horizontal utilization bar.
- A subdued label: **Estimated · Last compiled request**.

The existing toolbar indicator remains the hover target. Both bars use the
input-budget utilization, with rendered fill clamped to the range 0–100%.
Clamping the visual fill must not clamp the displayed numeric utilization.

### Input breakdown

Two visually separated groups:

| Section       | Rows                                  |
| ------------- | ------------------------------------- |
| Fixed context | System instructions; Tool definitions |
| Conversation  | Messages; Tool results                |

Each row shows a token count and a percentage of `availableTokens`. The headline
percentage uses whole-percent rounding; row percentages use one decimal place.
All input percentages share the same denominator. Rounded row values need not
sum exactly to the rounded headline percentage.

Token counts use decimal K notation with exactly one fractional digit, e.g.
`12.4K`. Use the same formatting for aggregate and budget values. Keep zero-valued
rows visible (`0.0K`, `0.0%`) when a complete breakdown exists. Display precision
is not a claim of tokenizer accuracy.

### Budget

A separate **Budget** section shows token counts, without percentages, for:

- Context window, marked **fallback** when applicable.
- Reserved output.
- Safety buffer.

A subdued clarification states that the reserved output is the amount deducted
from the input budget, not the configured maximum output. These reservations
are not input groups and must not be combined with their percentages or shown
as occupied input in the utilization bar.

### Compatibility and interaction

If aggregate counts exist without a complete breakdown, retain aggregate
statistics and the estimated-snapshot label but omit the breakdown and budget
sections. If only the percentage exists, display only that percentage and the
label. Never synthesize unavailable counts as zero.

Remove **Compact conversation** and **Start a new session**, their handlers,
imports, and tooltip clickability. Remove the legacy pruning warning and red
pruning color from this component. Do not remove or change the prominent
compaction or session controls elsewhere.

## Integration Points

- `core/index.d.ts`: shared breakdown type and optional result field.
- `core/llm/countTokens.ts`: single-pass group attribution and budget metadata.
- `gui/src/redux/slices/sessionSlice.ts`: snapshot transport and reset semantics.
- `gui/src/redux/thunks/streamNormalInput.ts`: forward the compilation breakdown.
- `gui/src/components/mainInput/ContextStatus.tsx`: read-only statistics layout,
  formatting, and removal of duplicated actions and legacy pruning presentation.

The existing `llm/compileChat` protocol already returns
`CompiledMessagesResult`; no separate request or parallel statistics API is
introduced. The feature must not add a second tokenizer pass, synchronous work
per streaming delta, or provider calls.
