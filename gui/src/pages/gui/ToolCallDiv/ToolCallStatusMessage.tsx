import { Tool, ToolCallState } from "core";
import Mustache from "mustache";
import { ToolTip } from "../../../components/gui/Tooltip";
import { getStatusIntro } from "./utils";

const TOOLTIP_ARGS_PREVIEW_LENGTH = 200;

function getArgsTooltipContent(toolCallState: ToolCallState): string | null {
  const args = toolCallState.parsedArgs;
  if (!args || (typeof args === "object" && Object.keys(args).length === 0)) {
    return null;
  }
  const json = JSON.stringify(args);
  if (json.length <= TOOLTIP_ARGS_PREVIEW_LENGTH) {
    return json;
  }
  return json.slice(0, TOOLTIP_ARGS_PREVIEW_LENGTH) + "…";
}

interface ToolCallStatusMessageProps {
  tool: Tool | undefined;
  toolCallState: ToolCallState;
}

export function ToolCallStatusMessage({
  tool,
  toolCallState,
}: ToolCallStatusMessageProps) {
  if (!tool) return "Agent tool use";

  const toolName = tool.displayTitle ?? tool.function.name;
  const defaultToolDescription = `${toolName} tool`;

  const futureMessage: string = tool.wouldLikeTo
    ? Mustache.render(tool.wouldLikeTo, toolCallState.parsedArgs)
    : `use the ${defaultToolDescription}`;
  // TODO go back and replace arg string values and tool names with <code> tags
  // to make them more readable

  let intro = getStatusIntro(toolCallState.status, tool.isInstant);
  let message = "";

  // Handle the special case for "done" status or instant tools that are calling
  if (
    toolCallState.status === "done" ||
    (tool.isInstant && toolCallState.status === "calling")
  ) {
    message = tool.hasAlready
      ? Mustache.render(tool.hasAlready, toolCallState.parsedArgs)
      : `used the ${defaultToolDescription}`;
  } else {
    switch (toolCallState.status) {
      case "generating":
      case "generated":
      case "canceled":
      case "errored":
        message = futureMessage;
        break;
      case "calling":
        message = tool.isCurrently
          ? Mustache.render(tool.isCurrently, toolCallState.parsedArgs)
          : `calling the ${defaultToolDescription}`;
        break;
      default:
        message = defaultToolDescription;
    }
  }

  const tooltipContent = getArgsTooltipContent(toolCallState);

  const statusDiv = (
    <div
      className="text-description line-clamp-4 min-w-0 break-words"
      data-testid="tool-call-title"
    >
      {`Continue ${intro} ${message}`}
    </div>
  );

  if (!tooltipContent) {
    return statusDiv;
  }

  return (
    <ToolTip
      content={
        <pre className="m-0 whitespace-pre-wrap break-all text-left font-mono">
          {tooltipContent}
        </pre>
      }
      place="bottom"
    >
      {statusDiv}
    </ToolTip>
  );
}
