import type { ContextTokenBreakdown } from "core";
import { Fragment, useMemo, useRef } from "react";
import { useAppSelector } from "../../redux/hooks";
import { ToolTip } from "../gui/Tooltip";

function formatTokens(tokens: number): string {
  return `${(tokens / 1000).toFixed(1)}K`;
}

function hasCompleteBreakdown(
  breakdown: ContextTokenBreakdown | undefined,
  inputTokens: number,
): breakdown is ContextTokenBreakdown {
  return (
    !!breakdown &&
    [
      breakdown.systemInstructionsTokens,
      breakdown.toolDefinitionsTokens,
      breakdown.messagesTokens,
      breakdown.toolResultsTokens,
      breakdown.contextWindowTokens,
      breakdown.reservedOutputTokens,
      breakdown.safetyBufferTokens,
    ].every(
      (tokens) =>
        typeof tokens === "number" && Number.isFinite(tokens) && tokens >= 0,
    ) &&
    breakdown.systemInstructionsTokens +
      breakdown.toolDefinitionsTokens +
      breakdown.messagesTokens +
      breakdown.toolResultsTokens ===
      inputTokens &&
    (breakdown.contextWindowSource === "known" ||
      breakdown.contextWindowSource === "fallback")
  );
}

interface InputRow {
  label: string;
  tokens: number;
  color: string;
  section: "Fixed context" | "Conversation" | "Free input space";
}

function hasValidSplit(
  split: object | undefined,
  keys: string[],
  total: number,
): boolean {
  if (!split || typeof split !== "object") return false;
  const values = keys.map((key) => (split as Record<string, unknown>)[key]);
  return (
    values.every(
      (value) =>
        typeof value === "number" && Number.isFinite(value) && value >= 0,
    ) && (values as number[]).reduce((sum, value) => sum + value, 0) === total
  );
}

function getInputRows(
  breakdown: ContextTokenBreakdown,
  inputTokens: number,
  availableTokens: number,
): InputRow[] {
  const system = breakdown.systemInstructionsBreakdown;
  const native = breakdown.toolDefinitionsBreakdown;
  const hasSystem = hasValidSplit(
    system,
    [
      "baseTokens",
      "rulesTokens",
      "summaryTokens",
      "builtInToolsTokens",
      "mcpToolsTokens",
    ],
    breakdown.systemInstructionsTokens,
  );
  const hasNative = hasValidSplit(
    native,
    ["builtInTokens", "mcpTokens"],
    breakdown.toolDefinitionsTokens,
  );
  const rows: InputRow[] = [];
  const fixed = (label: string, tokens: number, color: string) =>
    rows.push({ label, tokens, color, section: "Fixed context" });
  if (hasSystem && system) {
    fixed("Base & environment", system.baseTokens, "#60a5fa");
    fixed("Rules / agent instructions", system.rulesTokens, "#a78bfa");
    fixed("Conversation summary", system.summaryTokens, "#f472b6");
  } else {
    fixed("System instructions", breakdown.systemInstructionsTokens, "#60a5fa");
  }
  if (hasSystem || hasNative) {
    fixed(
      "Built-in tools",
      (hasSystem ? system!.builtInToolsTokens : 0) +
        (hasNative ? native!.builtInTokens : 0),
      "#fbbf24",
    );
    fixed(
      "MCP tools",
      (hasSystem ? system!.mcpToolsTokens : 0) +
        (hasNative ? native!.mcpTokens : 0),
      "#fb923c",
    );
  }
  if (!hasNative) {
    fixed("Tool definitions", breakdown.toolDefinitionsTokens, "#fbbf24");
  }
  rows.push(
    {
      label: "Messages",
      tokens: breakdown.messagesTokens,
      color: "#34d399",
      section: "Conversation",
    },
    {
      label: "Tool results",
      tokens: breakdown.toolResultsTokens,
      color: "#22d3ee",
      section: "Conversation",
    },
    {
      label: "Free input space",
      tokens: Math.max(0, availableTokens - inputTokens),
      color: "var(--vscode-descriptionForeground, #888)",
      section: "Free input space",
    },
  );
  return rows;
}

function TokenRow({
  label,
  tokens,
  availableTokens,
  color,
}: {
  label: string;
  tokens: number;
  availableTokens?: number;
  color?: string;
}) {
  return (
    <tr>
      <td className="py-0.5 pr-2">
        {color && (
          <span
            className="mr-1.5 inline-block h-2 w-2 rounded-sm"
            style={{ backgroundColor: color }}
            aria-hidden="true"
          />
        )}
        {label}
      </td>
      <td className="whitespace-nowrap py-0.5 text-right tabular-nums">
        {formatTokens(tokens)}
      </td>
      {availableTokens !== undefined && (
        <td className="text-description whitespace-nowrap py-0.5 pl-2 text-right tabular-nums">
          {(availableTokens > 0 ? (tokens / availableTokens) * 100 : 0).toFixed(
            1,
          )}
          %
        </td>
      )}
    </tr>
  );
}

const ContextStatus = () => {
  const contextPercentage = useAppSelector(
    (state) => state.session.contextPercentage,
  );
  const contextTokens = useAppSelector((state) => state.session.contextTokens);
  const contextTokenBreakdown = useAppSelector(
    (state) => state.session.contextTokenBreakdown,
  );
  const selectedChatModel = useAppSelector(
    (state) => state.config.config.selectedModelByRole.chat?.model,
  );
  const previousHistoryLength = useRef<number | null>(null);
  const previousSelectedChatModel = useRef<string | null>(null);
  const history = useAppSelector((state) => state.session.history);
  const utilization = (contextPercentage ?? 0) * 100;
  const percent = Math.round(utilization);
  const visualPercent = Math.max(0, Math.min(100, utilization));

  const isDifferentModelAndSameHistory = useMemo(() => {
    if (!selectedChatModel) return false;
    // only reset if history changes
    if (previousHistoryLength.current !== history.length) {
      previousHistoryLength.current = history.length;
      previousSelectedChatModel.current = selectedChatModel;
      return false;
    }
    return previousSelectedChatModel.current !== selectedChatModel;
  }, [history.length, selectedChatModel]);

  if (!((contextPercentage ?? 0) > 0)) {
    return null;
  }

  // if user changed to a different model, we shouldn't show the context status until the user sends a new message
  if (isDifferentModelAndSameHistory) {
    return null;
  }

  const completeBreakdown =
    contextTokens &&
    hasCompleteBreakdown(contextTokenBreakdown, contextTokens.inputTokens)
      ? contextTokenBreakdown
      : undefined;
  const rows =
    contextTokens && completeBreakdown
      ? getInputRows(
          completeBreakdown,
          contextTokens.inputTokens,
          contextTokens.availableTokens,
        )
      : [];
  const barTotal = contextTokens
    ? Math.max(contextTokens.availableTokens, contextTokens.inputTokens)
    : 0;

  return (
    <div>
      <ToolTip
        content={
          <div className="flex w-[340px] max-w-[calc(100vw-32px)] flex-col gap-2 whitespace-normal text-left text-xs">
            <span className="font-semibold">Context</span>
            <span className="tabular-nums">
              {contextTokens
                ? `${formatTokens(contextTokens.inputTokens)} / ${formatTokens(contextTokens.availableTokens)} (${percent}%)`
                : `${percent}%`}
            </span>
            <div className="border-command-border flex h-1.5 overflow-hidden rounded border-[0.5px] border-solid">
              {rows.length > 0 ? (
                rows.map((row) => (
                  <div
                    key={row.label}
                    className="h-full shrink-0"
                    style={{
                      width: `${barTotal > 0 ? (row.tokens / barTotal) * 100 : 0}%`,
                      backgroundColor: row.color,
                      opacity: row.section === "Free input space" ? 0.25 : 1,
                    }}
                  />
                ))
              ) : (
                <div
                  className="bg-description h-full"
                  style={{ width: `${visualPercent}%` }}
                />
              )}
            </div>
            <span className="text-description">
              Estimated · Last compiled request
            </span>
            {contextTokens && completeBreakdown && (
              <>
                <table className="w-full border-collapse text-xs">
                  <tbody>
                    {(["Fixed context", "Conversation"] as const).map(
                      (section) => (
                        <Fragment key={section}>
                          <tr>
                            <th
                              colSpan={3}
                              className={`pb-1 text-left font-semibold ${section === "Conversation" ? "pt-3" : ""}`}
                            >
                              {section}
                            </th>
                          </tr>
                          {rows
                            .filter((row) => row.section === section)
                            .map((row) => (
                              <TokenRow
                                key={row.label}
                                {...row}
                                availableTokens={contextTokens.availableTokens}
                              />
                            ))}
                        </Fragment>
                      ),
                    )}
                    {rows
                      .filter((row) => row.section === "Free input space")
                      .map((row) => (
                        <TokenRow
                          key={row.label}
                          {...row}
                          availableTokens={contextTokens.availableTokens}
                        />
                      ))}
                  </tbody>
                </table>
                <div className="border-command-border border-0 border-t border-solid pt-2">
                  <table className="w-full border-collapse text-xs">
                    <tbody>
                      <tr>
                        <th
                          colSpan={2}
                          className="pb-1 text-left font-semibold"
                        >
                          Budget
                        </th>
                      </tr>
                      <TokenRow
                        label={
                          completeBreakdown.contextWindowSource === "fallback"
                            ? "Context window (fallback estimate)"
                            : "Context window"
                        }
                        tokens={completeBreakdown.contextWindowTokens}
                      />
                      <TokenRow
                        label="Reserved output"
                        tokens={completeBreakdown.reservedOutputTokens}
                      />
                      <TokenRow
                        label="Safety buffer"
                        tokens={completeBreakdown.safetyBufferTokens}
                      />
                    </tbody>
                  </table>
                </div>
                <span className="text-description">
                  Reserved output is deducted from the input budget, not the
                  configured maximum output.
                </span>
              </>
            )}
          </div>
        }
      >
        <div className="border-command-border relative h-[14px] w-[7px] rounded-[1px] border-[0.5px] border-solid md:h-[10px] md:w-[5px]">
          <div
            className="transition-height bg-description absolute bottom-0 left-0 w-full duration-300 ease-in-out"
            style={{ height: `${visualPercent}%` }}
          />
        </div>
      </ToolTip>
    </div>
  );
};

export default ContextStatus;
