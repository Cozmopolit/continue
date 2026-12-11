import { SystemMessageSegment, Tool } from "../..";
import { closeTag } from "./systemToolUtils";
import { SystemMessageToolsFramework } from "./types";

export const TOOL_INSTRUCTIONS_TAG = "<tool_use_instructions>";

export const generateToolsSystemMessage = (
  tools: Tool[],
  framework: SystemMessageToolsFramework,
  segments?: SystemMessageSegment[],
): string => {
  if (tools.length === 0) {
    return "";
  }
  const withPredefinedMessage = tools.filter(
    (tool) => !!tool.systemMessageDescription,
  );

  const withDynamicMessage = tools.filter(
    (tool) => !tool.systemMessageDescription,
  );

  const instructions: string[] = [];
  const definitionCategories = new Map<
    number,
    SystemMessageSegment["category"]
  >();
  const pushDefinition = (definition: string, tool: Tool) => {
    definitionCategories.set(
      instructions.length,
      tool.uri?.startsWith("mcp://") ? "mcpTools" : "builtInTools",
    );
    instructions.push(`\n${definition}`);
  };
  instructions.push(TOOL_INSTRUCTIONS_TAG);
  instructions.push(framework.systemMessagePrefix);

  if (withPredefinedMessage.length > 0) {
    instructions.push(`\nThe following tools are available to you:`);
    for (const tool of withPredefinedMessage) {
      const definition = framework.createSystemMessageExampleCall(
        tool.function.name,
        tool.systemMessageDescription!.prefix,
        tool.systemMessageDescription!.exampleArgs,
      );
      pushDefinition(definition, tool);
    }
  }

  if (withDynamicMessage.length > 0) {
    instructions.push(
      `\nAlso, these additional tool definitions show other tools you can call with the same syntax:`,
    );

    for (const tool of withDynamicMessage) {
      try {
        const definition = framework.toolToSystemToolDefinition(tool);
        pushDefinition(definition, tool);
      } catch (e) {
        console.error(
          "Failed to convert tool to system message tool:\n" +
            JSON.stringify(tool),
        );
      }
    }

    instructions.push(`\nFor example, this tool definition:\n`);
    instructions.push(framework.exampleDynamicToolDefinition);
    instructions.push("\nCan be called like this:\n");
    instructions.push(framework.exampleDynamicToolCall);
  }

  instructions.push("\n" + framework.systemMessageSuffix);

  instructions.push(`${closeTag(TOOL_INSTRUCTIONS_TAG)}`);
  if (segments) {
    instructions.forEach((instruction, index) => {
      const category = definitionCategories.get(index) ?? "base";
      const length = instruction.length + (index > 0 ? 1 : 0);
      const previous = segments[segments.length - 1];
      if (previous?.category === category) {
        previous.length += length;
      } else {
        segments.push({ category, length });
      }
    });
  }
  return instructions.join("\n");
};

export function addSystemMessageToolsToSystemMessage(
  framework: SystemMessageToolsFramework,
  baseSystemMessage: string,
  systemMessageTools: Tool[],
  segments?: SystemMessageSegment[],
): string {
  let systemMessage = baseSystemMessage;
  if (systemMessageTools.length > 0) {
    segments?.push({ category: "base", length: 2 });
    const toolsSystemMessage = generateToolsSystemMessage(
      systemMessageTools,
      framework,
      segments,
    );
    systemMessage += `\n\n${toolsSystemMessage}`;
  }

  return systemMessage;
}
