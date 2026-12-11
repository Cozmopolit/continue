# Context Token Statistics — Origins

**Status:** Implemented

## Motivation and Scope

Extend the read-only statistics defined in `context-token-statistics.md` with a
segmented utilization bar, matching category colors, separate built-in and MCP
tool counts, and a bounded system-instruction origin breakdown.

No skills category, file list, MCP-server-instructions category, tooltip actions,
autocompact reserve, new configuration, provider usage accounting, or changes to
prompt contents, context budgets, overflow behavior, or history selection.

## Accounting

Existing aggregate counts remain authoritative. Their sum and the input budget
must not change. All displayed input rows are disjoint and sum to `inputTokens`;
all percentages use `availableTokens`. Budget reservations remain separate.

### Native tools

Classify the actual offered tools by `tool.uri` beginning with `mcp://`; all
others belong to built-in tools. The existing filtered and overridden tool list
is authoritative. Reuse the current per-tool calculation in one pass. Distribute
the existing shared fixed formatting overhead proportionally to the per-group
counts, assigning the rounding remainder deterministically to a nonempty group.
When there are no per-tool contributions, assign any existing overhead to the
built-in group. Never call the aggregate counter independently on two sublists,
change its formula, or expose a separate overhead row.

### System instructions

Carry origin metadata alongside, not inside, the existing system message.
`SystemMessageSegment` contains a category (`base`, `rules`, `summary`,
`builtInTools`, or `mcpTools`) and its character length. Ordered lengths cover
the complete system string, including separators. No raw source paths or file
lists are required and no duplicate text is sent in the metadata.

- Base prompt, environment block, and common text-tool scaffolding: `base`.
- Applied rules, including agent-file and board rules: `rules`.
- Previous conversation summary and its heading: `summary`.
- Individual text-based tool definitions: classify their tool by the same URI
  rule as native tools.

Preserve exact concatenation, ordering, and separators. Optional construction
parameters and result fields keep existing callers compatible. Attribute
separator text to the adjoining segment deterministically. The existing
text-tool APIs retain their string-returning behavior; a provenance-aware helper
or optional collector exposes the same rendered text and its segment metadata.

The compiler validates the categories and nonnegative integer lengths and
requires their sum to match the system string length. Absent or invalid metadata
omits the system-origin breakdown, without failing or altering compilation.

Count slices through the existing memoized `countTokens` estimator. Since
separately tokenized slices are not necessarily additive and the aggregate
contains message overhead, normalize the category weights proportionally to the
existing system-message token count. Assign rounding remainder to a nonzero
category deterministically. If all weights are zero, attribute the aggregate to
base. This is an estimated attribution, not a claim of exact tokenizer boundary
ownership. Keep `Estimated · Last compiled request` visible.

This introduces bounded system-component counting only, never a second history
pass or streaming-delta counting. Tool and rule segments can be coalesced when
adjacent categories match; cached unchanged slices reuse the current token cache.

## Data Flow and Compatibility

Add optional breakdowns within `ContextTokenBreakdown`:

- `toolDefinitionsBreakdown`: `builtInTokens`, `mcpTokens`; their sum equals
  `toolDefinitionsTokens`.
- `systemInstructionsBreakdown`: `baseTokens`, `rulesTokens`, `summaryTokens`,
  `builtInToolsTokens`, `mcpToolsTokens`; their sum equals
  `systemInstructionsTokens`.

The current compiler always supplies the native-tool breakdown, including when
its aggregate is zero. It supplies system-origin data only with valid metadata.

Extend `llm/compileChat` with optional `systemMessageSegments`. Pass it through
`core/core.ts` and an optional third argument to the model's
`compileChatMessages` method to the compiler. It is statistics-only: never add
it to completion options or provider messages. Existing non-GUI callers and
response fixtures remain valid. Existing session snapshot transport/reset
semantics apply to the nested data without new persisted state.

`streamNormalInput.ts` constructs the base/environment metadata, obtains
text-tool metadata when applicable, and passes it through `constructMessages.ts`.
`getSystemMessageWithRules.ts` attaches segments during its existing applied-rule
loop; `constructMessages.ts` appends summary metadata during summary insertion.
Tool continuations use the same construction path.

## Presentation

When both new breakdowns are complete, fixed-context rows are:

- Base & environment.
- Rules / agent instructions.
- Conversation summary.
- Built-in tools: native built-in definitions plus text-based built-in definitions.
- MCP tools: native MCP definitions plus text-based MCP definitions.

Conversation rows remain Messages and Tool results. Show zero rows when complete
metadata establishes zero usage. Do not display the parent system/tool totals
as additional occupied rows.

If only native-tool origin data exists, retain System instructions as an
aggregate row and split native tool definitions. If neither extension is
available, retain the original four-row presentation. Partial/malformed nested
breakdowns must not produce invented counts or double counting.

A single row model drives the table, color markers, and segmented horizontal
bar. Use stable distinguishable colors, readable theme-aware text, aligned token
and percent columns, and bound the tooltip width to the viewport. Colors are
redundant with labels and numbers. Tokens use decimal K notation with one decimal
place; row percentages use one decimal place, headline percentages whole numbers.

Free input space is the remainder of `availableTokens` after `inputTokens`,
clamped at zero. Show it as a neutral bar segment and a labeled statistical row.
It is not another occupied-input category. At over-budget fallback estimates,
scale occupied segments proportionally to fit the bar and omit free fill;
displayed numbers remain unclamped. The small toolbar indicator retains its
existing overall-fill and model-switch behavior.

No output reserve or safety buffer is included as an occupied segment. Keep the
separate Budget section and reserve clarification from the base specification.

## Integration Points

- `core/index.d.ts`: shared segment and nested breakdown contracts; optional
  model-method parameter.
- `core/protocol/core.ts`, `core/core.ts`, `core/llm/index.ts`: statistics metadata
  transport, without touching provider options.
- `core/llm/countTokens.ts`: native-tool grouping and normalized system attribution.
- `core/tools/systemMessageTools/buildToolsSystemMessage.ts`: exact text-tool
  rendering with provenance while preserving legacy APIs.
- `core/llm/rules/getSystemMessageWithRules.ts`: origin metadata for applied rules.
- `gui/src/redux/util/constructMessages.ts`: preserve metadata and append summary.
- `gui/src/redux/thunks/streamNormalInput.ts`: construct and submit sidecar metadata.
- `gui/src/components/mainInput/ContextStatus.tsx`: shared category row model,
  colored table and segmented bar, compatibility fallback.
