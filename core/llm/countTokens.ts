import { Tiktoken, encodingForModel as _encodingForModel } from "js-tiktoken";

import {
  ChatMessage,
  CompiledMessagesResult,
  MessageContent,
  MessagePart,
  SystemMessageSegment,
  Tool,
} from "../index.js";
import { autodetectTemplateType } from "./autodetect.js";
import {
  addSpaceToAnyEmptyMessages,
  chatMessageIsEmpty,
  isUserOrToolMsg,
  messageHasToolCallId,
} from "./messages.js";

import { renderChatMessage } from "../util/messageContent.js";
import { AsyncEncoder, LlamaAsyncEncoder } from "./asyncEncoder.js";
import { DEFAULT_PRUNING_LENGTH } from "./constants.js";
import { getAdjustedTokenCountFromModel } from "./getAdjustedTokenCount.js";
import llamaTokenizer from "./llamaTokenizer.js";
interface Encoding {
  encode: Tiktoken["encode"];
  decode: Tiktoken["decode"];
}

class LlamaEncoding implements Encoding {
  encode(text: string): number[] {
    return llamaTokenizer.encode(text);
  }

  decode(tokens: number[]): string {
    return llamaTokenizer.decode(tokens);
  }
}

class NonWorkerAsyncEncoder implements AsyncEncoder {
  constructor(private readonly encoding: Encoding) {}

  async close(): Promise<void> {}

  async encode(text: string): Promise<number[]> {
    return this.encoding.encode(text);
  }

  async decode(tokens: number[]): Promise<string> {
    return this.encoding.decode(tokens);
  }
}

let gptEncoding: Encoding | null = null;
const llamaEncoding = new LlamaEncoding();
const llamaAsyncEncoder = new LlamaAsyncEncoder();

function asyncEncoderForModel(modelName: string): AsyncEncoder {
  // Temporary due to issues packaging the worker files
  if (process.env.IS_BINARY) {
    const encoding = encodingForModel(modelName);
    return new NonWorkerAsyncEncoder(encoding);
  }

  const modelType = autodetectTemplateType(modelName);
  if (!modelType || modelType === "none") {
    // Right now there is a problem packaging js-tiktoken in workers. Until then falling back
    // Cannot find package 'js-tiktoken' imported from /Users/nate/gh/continuedev/continue/extensions/vscode/out/tiktokenWorkerPool.mjs
    // return gptAsyncEncoder;
    return llamaAsyncEncoder;
  }
  return llamaAsyncEncoder;
}

function encodingForModel(modelName: string): Encoding {
  const modelType = autodetectTemplateType(modelName);

  if (!modelType || modelType === "none") {
    if (!gptEncoding) {
      gptEncoding = _encodingForModel("gpt-4");
    }

    return gptEncoding;
  }

  return llamaEncoding;
}

function countImageTokens(content: MessagePart): number {
  if (content.type === "imageUrl") {
    return 1024;
  }
  throw new Error("Non-image content type");
}

async function countTokensAsync(
  content: MessageContent,
  // defaults to llama2 because the tokenizer tends to produce more tokens
  modelName = "llama2",
): Promise<number> {
  const encoding = asyncEncoderForModel(modelName);
  if (Array.isArray(content)) {
    const promises = content.map(async (part) => {
      if (part.type === "imageUrl") {
        return countImageTokens(part);
      }
      return (await encoding.encode(part.text ?? "")).length;
    });
    return (await Promise.all(promises)).reduce((sum, val) => sum + val, 0);
  }
  return (await encoding.encode(content ?? "")).length;
}

// Memoized sync token counting (see token-counting-hot-path.md). Chat
// history is immutable once appended, so an LRU keyed by modelName +
// content length + FNV-1a content hash turns "re-count the entire history
// per request" into "count only new content". Stored values are the final
// adjusted counts. Hash collisions are negligible — the counts are
// estimates anyway (getAdjustedTokenCountFromModel).
// Limit raised 5k → 50k (exthost-tokenizer-blocking.md): long sessions
// (messages + tool-call JSONs + tool outputs + tool schemas) must stay
// fully cached — otherwise eviction forces compaction to re-encode the
// oldest history synchronously. Memory ~<100 B/entry (short key + number)
// → <5 MB.
const COUNT_TOKENS_CACHE_LIMIT = 50000;
const countTokensCache = new Map<string, number>();

// FNV-1a: cheap, dependency-free string hash (avoids `crypto` costs).
function fnv1aHash(str: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

// Estimation for large strings (exthost-tokenizer-blocking.md): a single
// synchronous encode of a monster string (MCP tool results of 100 KB+)
// blocks the extension host for hundreds of ms (js-tiktoken ~0.85–2.5
// MB/s). Above the threshold we encode 3 slices (start/middle/end),
// extrapolate the sampled token density to the full length and add a
// pessimism factor. Token counts are estimates anyway
// (getAdjustedTokenCountFromModel) and pruning keeps a safety buffer —
// overestimating is the safe direction.
const ESTIMATION_THRESHOLD_CHARS = 16_384;
const ESTIMATION_SAMPLE_CHARS = 4_096;
const ESTIMATION_PESSIMISM = 1.15;
// Slice densities of homogeneous text vary ~±10–15 % across 4 KB windows.
// Beyond this max/mean ratio the content is heterogeneous (e.g. prose with
// embedded base64/minified blobs) and the mean can undercount the dense
// regions — fall back to the densest observed window (safe direction). A
// dense region hidden entirely between windows is irreducible by sampling.
const ESTIMATION_HETEROGENEITY_FACTOR = 1.25;

function countStringTokens(encoding: Encoding, text: string): number {
  if (text.length <= ESTIMATION_THRESHOLD_CHARS) {
    return encoding.encode(text, "all", []).length;
  }
  const middleStart = Math.floor((text.length - ESTIMATION_SAMPLE_CHARS) / 2);
  const slices = [
    text.slice(0, ESTIMATION_SAMPLE_CHARS),
    text.slice(middleStart, middleStart + ESTIMATION_SAMPLE_CHARS),
    text.slice(-ESTIMATION_SAMPLE_CHARS),
  ];
  let sampledTokens = 0;
  let sampledChars = 0;
  let maxSliceDensity = 0;
  for (const slice of slices) {
    if (slice.length === 0) {
      continue;
    }
    const sliceTokens = encoding.encode(slice, "all", []).length;
    sampledTokens += sliceTokens;
    sampledChars += slice.length;
    maxSliceDensity = Math.max(maxSliceDensity, sliceTokens / slice.length);
  }
  // sampleChars is never 0 above the threshold; guard anyway.
  const meanDensity = sampledChars > 0 ? sampledTokens / sampledChars : 0.25;
  const density =
    maxSliceDensity > meanDensity * ESTIMATION_HETEROGENEITY_FACTOR
      ? maxSliceDensity
      : meanDensity;
  return Math.ceil(density * text.length * ESTIMATION_PESSIMISM);
}

function countTokens(
  content: MessageContent,
  // defaults to llama2 because the tokenizer tends to produce more tokens
  modelName = "llama2",
): number {
  if (Array.isArray(content)) {
    // MessagePart[] content is rare and goes through the uncached path.
    const encoding = encodingForModel(modelName);
    const baseTokens = content.reduce((acc, part) => {
      return (
        acc +
        (part.type === "text"
          ? countStringTokens(encoding, part.text ?? "")
          : countImageTokens(part))
      );
    }, 0);
    return getAdjustedTokenCountFromModel(baseTokens, modelName);
  }

  if (typeof content === "string") {
    // Cache key includes the resolved modelName (default applied above),
    // the content length and a content hash — never the content itself.
    const cacheKey = `${modelName}|${content.length}|${fnv1aHash(content)}`;
    const cached = countTokensCache.get(cacheKey);
    if (cached !== undefined) {
      // Refresh LRU recency (Map iteration order = insertion order).
      countTokensCache.delete(cacheKey);
      countTokensCache.set(cacheKey, cached);
      return cached;
    }

    const encoding = encodingForModel(modelName);
    const baseTokens = countStringTokens(encoding, content);
    const result = getAdjustedTokenCountFromModel(baseTokens, modelName);

    if (countTokensCache.size >= COUNT_TOKENS_CACHE_LIMIT) {
      // Evict the oldest entry.
      const oldestKey = countTokensCache.keys().next().value;
      if (oldestKey !== undefined) {
        countTokensCache.delete(oldestKey);
      }
    }
    countTokensCache.set(cacheKey, result);
    return result;
  }

  // Defensive: non-array, non-string content (e.g. undefined) counts empty.
  const encoding = encodingForModel(modelName);
  return getAdjustedTokenCountFromModel(
    countStringTokens(encoding, content ?? ""),
    modelName,
  );
}

// https://community.openai.com/t/how-to-calculate-the-tokens-when-using-function-call/266573/10
function normalizeTokenWeights(weights: number[], total: number): number[] {
  const sum = weights.reduce((acc, weight) => acc + weight, 0);
  if (sum === 0) {
    return weights.map((_, index) => (index === 0 ? total : 0));
  }
  const tokens = weights.map((weight) => Math.floor((weight / sum) * total));
  const remainder = total - tokens.reduce((acc, count) => acc + count, 0);
  tokens[weights.findIndex((weight) => weight > 0)] += remainder;
  return tokens;
}

function countToolsTokens(tools: Tool[], modelName: string): number {
  return countToolsTokensWithBreakdown(tools, modelName).totalTokens;
}

function countToolsTokensWithBreakdown(tools: Tool[], modelName: string) {
  // Route through the memoized countTokens (token-counting-hot-path.md):
  // consistent with countChatMessageTokens (model multiplier applies) and
  // cached across requests for large tool sets.
  const count = (value: string) => countTokens(value, modelName);

  let numTokens = 12;
  let builtInTokens = 0;
  let mcpTokens = 0;

  for (const tool of tools) {
    let functionTokens = count(tool.function.name);
    if (tool.function.description) {
      functionTokens += count(tool.function.description);
    }
    const props = tool.function.parameters?.properties;
    if (props) {
      for (const key in props) {
        functionTokens += count(key);
        const fields = props[key];
        if (fields) {
          const fieldType = fields["type"];
          const fieldDesc = fields["description"];
          const fieldEnum = fields["enum"];
          if (fieldType && typeof fieldType === "string") {
            functionTokens += 2;
            functionTokens += count(fieldType);
          }
          if (fieldDesc && typeof fieldDesc === "string") {
            functionTokens += 2;
            functionTokens += count(fieldDesc);
          }
          if (fieldEnum && Array.isArray(fieldEnum)) {
            functionTokens -= 3;
            for (const e of fieldEnum) {
              functionTokens += 3;
              functionTokens += typeof e === "string" ? count(e) : 5;
            }
          }
        }
      }
    }
    numTokens += functionTokens;
    if (tool.uri?.startsWith("mcp://")) {
      mcpTokens += functionTokens;
    } else {
      builtInTokens += functionTokens;
    }
  }

  const overhead = normalizeTokenWeights([builtInTokens, mcpTokens], 24);
  return {
    totalTokens: numTokens + 12,
    builtInTokens: builtInTokens + overhead[0],
    mcpTokens: mcpTokens + overhead[1],
  };
}

function countSystemInstructionsBreakdown(
  content: string | undefined,
  segments: SystemMessageSegment[] | undefined,
  modelName: string,
  totalTokens: number,
) {
  const categories: SystemMessageSegment["category"][] = [
    "base",
    "rules",
    "summary",
    "builtInTools",
    "mcpTools",
  ];
  if (
    content === undefined ||
    !Array.isArray(segments) ||
    !segments.every(
      (segment) =>
        segment !== null &&
        typeof segment === "object" &&
        categories.includes(segment.category) &&
        Number.isInteger(segment.length) &&
        segment.length >= 0,
    ) ||
    segments.reduce((sum, segment) => sum + segment.length, 0) !==
      content.length
  ) {
    return undefined;
  }

  const weights = categories.map(() => 0);
  let offset = 0;
  for (const segment of segments) {
    const end = offset + segment.length;
    weights[categories.indexOf(segment.category)] += countTokens(
      content.slice(offset, end),
      modelName,
    );
    offset = end;
  }
  const [
    baseTokens,
    rulesTokens,
    summaryTokens,
    builtInToolsTokens,
    mcpToolsTokens,
  ] = normalizeTokenWeights(weights, totalTokens);
  return {
    baseTokens,
    rulesTokens,
    summaryTokens,
    builtInToolsTokens,
    mcpToolsTokens,
  };
}

// countFn is an internal estimation hook (exthost-tokenizer-blocking.md):
// compileChatMessages swaps in a calibrated chars→tokens estimate for the
// remainder of a history pass once its exact-counting budget is exhausted.
function countChatMessageTokens(
  modelName: string,
  chatMessage: ChatMessage,
  countFn: (content: MessageContent) => number = (content) =>
    countTokens(content, modelName),
): number {
  // Doing simpler, safer version of what is here:
  // https://github.com/openai/openai-cookbook/blob/main/examples/How_to_count_tokens_with_tiktoken.ipynb
  // every message follows <|im_start|>{role/name}\n{content}<|end|>\n
  const BASE_TOKENS = 4;
  const TOOL_CALL_EXTRA_TOKENS = 10;
  const TOOL_OUTPUT_EXTRA_TOKENS = 10;
  let tokens = BASE_TOKENS;

  if (chatMessage.content) {
    tokens += countFn(chatMessage.content);
  }

  if ("toolCalls" in chatMessage && chatMessage.toolCalls) {
    for (const call of chatMessage.toolCalls) {
      tokens += TOOL_CALL_EXTRA_TOKENS;
      tokens += countFn(JSON.stringify(call)); // TODO hone this
    }
  }

  if (chatMessage.role === "thinking") {
    if (chatMessage.redactedThinking) {
      tokens += countFn(chatMessage.redactedThinking);
    }
    if (chatMessage.signature) {
      tokens += countFn(chatMessage.signature);
    }
  }

  if (chatMessage.role === "tool") {
    tokens += TOOL_OUTPUT_EXTRA_TOKENS; // safety
    if (chatMessage.toolCallId) {
      tokens += countFn(chatMessage.toolCallId);
    }
  }
  return tokens;
}

/**
 * Extracts and validates the tool call sequence from the end of a message array.
 * Tool sequences consist of: [assistant_with_tool_calls, tool_response_1, tool_response_2, ...]
 * or just a single user message.
 *
 * @param messages - Array of chat messages (will be modified by popping messages)
 * @returns Array of messages that form the tool sequence
 */
function extractToolSequence(messages: ChatMessage[]): ChatMessage[] {
  const lastMsg = messages.pop();
  if (!lastMsg) {
    throw new Error("Error parsing chat history: no user/tool message found");
  }

  const toolSequence: ChatMessage[] = [];

  if (lastMsg.role === "tool") {
    toolSequence.push(lastMsg);

    // Collect all consecutive tool messages from the end
    while (
      messages.length > 0 &&
      messages[messages.length - 1].role === "tool"
    ) {
      toolSequence.unshift(messages.pop()!);
    }

    // Get the assistant message with tool calls
    const assistantMsg = messages.pop();
    if (assistantMsg) {
      toolSequence.unshift(assistantMsg);

      // Validate that all tool messages have matching tool call IDs
      for (const toolMsg of toolSequence.slice(1)) {
        // Skip assistant message
        if (
          toolMsg.role === "tool" &&
          !messageHasToolCallId(assistantMsg, toolMsg.toolCallId)
        ) {
          throw new Error(
            `Error parsing chat history: no tool call found to match tool output for id "${toolMsg.toolCallId}"`,
          );
        }
      }
    }
  } else if (lastMsg.role === "assistant" || lastMsg.role === "thinking") {
    toolSequence.push(lastMsg);
    while (
      messages.length > 0 &&
      (messages[messages.length - 1].role === "thinking" ||
        messages[messages.length - 1].role === "assistant")
    ) {
      toolSequence.unshift(messages.pop()!);
    }
  } else {
    // Single user message
    toolSequence.push(lastMsg);
  }

  return toolSequence;
}

function pruneLinesFromTop(
  prompt: string,
  maxTokens: number,
  modelName: string,
): string {
  const lines = prompt.split("\n");
  // Preprocess tokens for all lines and cache them.
  const lineTokens = lines.map((line) => countTokens(line, modelName));
  let totalTokens = lineTokens.reduce((sum, tokens) => sum + tokens, 0);
  let start = 0;
  let currentLines = lines.length;

  // Calculate initial token count including newlines
  totalTokens += Math.max(0, currentLines - 1); // Add tokens for joining newlines

  // Using indexes instead of array modifications.
  // Remove lines from the top until the token count is within the limit.
  while (totalTokens > maxTokens && start < currentLines) {
    totalTokens -= lineTokens[start];
    // Decrement token count for the removed line and its preceding/joining newline (if not the last line)
    if (currentLines - start > 1) {
      totalTokens--;
    }
    start++;
  }

  return lines.slice(start).join("\n");
}

function pruneLinesFromBottom(
  prompt: string,
  maxTokens: number,
  modelName: string,
): string {
  const lines = prompt.split("\n");
  const lineTokens = lines.map((line) => countTokens(line, modelName));
  let totalTokens = lineTokens.reduce((sum, tokens) => sum + tokens, 0);
  let end = lines.length;

  // Calculate initial token count including newlines
  totalTokens += Math.max(0, end - 1); // Add tokens for joining newlines

  // Reverse traversal to avoid array modification
  // Remove lines from the bottom until the token count is within the limit.
  while (totalTokens > maxTokens && end > 0) {
    end--;
    totalTokens -= lineTokens[end];
    // Decrement token count for the removed line and its following/joining newline (if not the first line)
    if (end > 0) {
      totalTokens--;
    }
  }

  return lines.slice(0, end).join("\n");
}

function pruneStringFromBottom(
  modelName: string,
  maxTokens: number,
  prompt: string,
): string {
  const encoding = encodingForModel(modelName);

  const tokens = encoding.encode(prompt, "all", []);
  if (tokens.length <= maxTokens) {
    return prompt;
  }

  return encoding.decode(tokens.slice(0, maxTokens));
}

function pruneStringFromTop(
  modelName: string,
  maxTokens: number,
  prompt: string,
): string {
  const encoding = encodingForModel(modelName);

  const tokens = encoding.encode(prompt, "all", []);
  if (tokens.length <= maxTokens) {
    return prompt;
  }

  return encoding.decode(tokens.slice(tokens.length - maxTokens));
}

const MAX_TOKEN_SAFETY_BUFFER = 1000;
const TOKEN_SAFETY_PROPORTION = 0.02;
export function getTokenCountingBufferSafety(contextLength: number) {
  return Math.min(
    MAX_TOKEN_SAFETY_BUFFER,
    contextLength * TOKEN_SAFETY_PROPORTION,
  );
}

const MIN_RESPONSE_TOKENS = 1000;

function pruneRawPromptFromTop(
  modelName: string,
  contextLength: number,
  prompt: string,
  tokensForCompletion: number,
): string {
  const maxTokens =
    contextLength -
    tokensForCompletion -
    getTokenCountingBufferSafety(contextLength);
  return pruneStringFromTop(modelName, maxTokens, prompt);
}

// Budget for exact token counting inside one compileChatMessages history
// pass (exthost-tokenizer-blocking.md): on a cold or evicted LRU (host
// restart, very long sessions) exactly re-counting the whole history
// blocks the extension host for seconds. Beyond the budget, remaining
// messages are estimated with the calibrated tokens/char ratio of the
// exactly-counted prefix. Cache hits are ~free, so the budget only trips
// on real encode work.
const EXACT_COUNT_BUDGET_MS = 100;

// Character size of the same components countChatMessageTokens walks —
// used to calibrate the tokens/char ratio for budget-degraded estimation.
function chatMessageChars(chatMessage: ChatMessage): number {
  let chars = 0;
  const { content } = chatMessage;
  if (typeof content === "string") {
    chars += content.length;
  } else if (Array.isArray(content)) {
    for (const part of content) {
      if (part.type === "text") {
        chars += part.text?.length ?? 0;
      }
    }
  }
  if ("toolCalls" in chatMessage && chatMessage.toolCalls) {
    for (const call of chatMessage.toolCalls) {
      chars += JSON.stringify(call).length;
    }
  }
  if (chatMessage.role === "thinking") {
    chars += chatMessage.redactedThinking?.length ?? 0;
    chars += chatMessage.signature?.length ?? 0;
  }
  if (chatMessage.role === "tool" && chatMessage.toolCallId) {
    chars += chatMessage.toolCallId.length;
  }
  return chars;
}

// tokensPerChar comes from the exactly-counted prefix (already model-
// adjusted), so the text estimate needs no further adjustment. Image
// parts have no char basis and get the model adjustment directly,
// matching the exact path (countTokens array branch).
function estimateContentTokens(
  content: MessageContent,
  tokensPerChar: number,
  modelName: string,
): number {
  if (typeof content === "string") {
    return Math.ceil(content.length * tokensPerChar * ESTIMATION_PESSIMISM);
  }
  if (Array.isArray(content)) {
    return content.reduce(
      (sum, part) =>
        sum +
        (part.type === "text"
          ? Math.ceil(
              (part.text ?? "").length * tokensPerChar * ESTIMATION_PESSIMISM,
            )
          : getAdjustedTokenCountFromModel(countImageTokens(part), modelName)),
      0,
    );
  }
  return 0;
}

/**
 * Reconciles chat messages with available context length, preserving critical
 * conversation elements — and NEVER silently dropping conversation history.
 *
 * Core Guidelines:
 * - Always preserve the last user/tool message sequence (including any associated assistant message with tool calls)
 * - Always preserve the system message and tools
 * - Never allow orphaned tool responses without their corresponding tool calls
 * - NEVER prune older messages: the full conversation history is preserved.
 *   When it no longer fits the available context, this is a hard, visible
 *   error (see below) — compaction is the explicit, user-controlled mechanism
 *   for reducing history, never a silent mid-conversation drop.
 * - Maintain conversation coherence by flattening adjacent similar messages
 *
 * Process:
 * 1. Handle image content conversion for models that don't support images
 * 2. Extract and preserve system message
 * 3. Filter out empty messages and trailing non-user/tool messages
 * 4. Extract the complete tool sequence from the end (user message or assistant + tool responses)
 * 5. Calculate token requirements for non-negotiable elements (system, tools, last sequence)
 * 6. Count the full history; if it exceeds the available budget, throw a hard error
 * 7. Reassemble with proper ordering and flatten adjacent similar messages
 *
 * @param params - Configuration object containing:
 *   - modelName: LLM model name for token counting
 *   - msgs: Array of chat messages to process
 *   - contextLength: Maximum context length supported by the model
 *   - maxTokens: Maximum tokens to reserve for the response
 *   - supportsImages: Whether the model supports image content
 *   - tools: Optional array of available tools
 * @returns Processed array of chat messages that fit within context constraints
 * @throws Error if non-negotiable elements OR the full conversation history
 *   exceed available context (no history is ever pruned silently)
 */
function compileChatMessages({
  modelName,
  msgs,
  knownContextLength,
  maxTokens,
  supportsImages,
  tools,
  systemMessageSegments,
}: {
  modelName: string;
  msgs: ChatMessage[];
  knownContextLength: number | undefined;
  maxTokens: number;
  supportsImages: boolean;
  tools?: Tool[];
  systemMessageSegments?: SystemMessageSegment[];
}): CompiledMessagesResult {
  let didPrune = false;

  let msgsCopy: ChatMessage[] = msgs.map((m) => ({ ...m }));

  // If images not supported, convert MessagePart[] to string
  if (!supportsImages) {
    for (const msg of msgsCopy) {
      if ("content" in msg && Array.isArray(msg.content)) {
        const content = renderChatMessage(msg);
        msg.content = content;
      }
    }
  }

  // Extract system message
  const systemMsg = msgsCopy.find((msg) => msg.role === "system");
  msgsCopy = msgsCopy.filter((msg) => msg.role !== "system");

  // Remove any empty messages or non-user/tool trailing messages
  msgsCopy = msgsCopy.filter((msg) => !chatMessageIsEmpty(msg));

  msgsCopy = addSpaceToAnyEmptyMessages(msgsCopy);

  // Extract the tool sequence from the end of the message array
  const toolSequence = extractToolSequence(msgsCopy);

  // Count tokens for all messages in the tool sequence
  let lastMessagesTokens = 0;
  let messagesTokens = 0;
  let toolResultsTokens = 0;
  for (const msg of toolSequence) {
    const tokens = countChatMessageTokens(modelName, msg);
    lastMessagesTokens += tokens;
    if (msg.role === "tool") {
      toolResultsTokens += tokens;
    } else {
      messagesTokens += tokens;
    }
  }

  // System message
  let systemMsgTokens = 0;
  if (systemMsg) {
    systemMsgTokens = countChatMessageTokens(modelName, systemMsg);
  }

  // Tools
  const toolCount = tools
    ? countToolsTokensWithBreakdown(tools, modelName)
    : { totalTokens: 0, builtInTokens: 0, mcpTokens: 0 };
  const toolTokens = toolCount.totalTokens;

  const contextLength = knownContextLength ?? DEFAULT_PRUNING_LENGTH;
  const countingSafetyBuffer = getTokenCountingBufferSafety(contextLength);
  const minOutputTokens = Math.min(MIN_RESPONSE_TOKENS, maxTokens);

  let inputTokensAvailable = contextLength;

  // Leave space for output/safety
  inputTokensAvailable -= countingSafetyBuffer;
  inputTokensAvailable -= minOutputTokens;

  // Non-negotiable messages
  inputTokensAvailable -= toolTokens;
  inputTokensAvailable -= systemMsgTokens;
  inputTokensAvailable -= lastMessagesTokens;

  // Make sure there's enough context for the non-excludable items
  if (knownContextLength !== undefined && inputTokensAvailable < 0) {
    throw new Error(
      `Not enough context available to include the system message, last user message, and tools.
        There must be at least ${minOutputTokens} tokens remaining for output.
        Request had the following token counts:
        - contextLength: ${knownContextLength}
        - counting safety buffer: ${countingSafetyBuffer}
        - tools: ~${toolTokens}
        - system message: ~${systemMsgTokens}
        - max output tokens: ${maxTokens}`,
    );
  }

  // Now remove messages till we're under the limit.
  //
  // Exact-counting budget (exthost-tokenizer-blocking.md): once the budget
  // is exhausted, remaining messages are estimated with the calibrated
  // tokens/char ratio of the exactly-counted prefix times a pessimism
  // factor — counts are estimates anyway and overestimating only prunes a
  // little earlier. The first message is always counted exactly so the
  // ratio exists.
  let currentTotal = 0;
  let exactTokens = 0;
  let exactChars = 0;
  let firstMessage = true;
  const exactStart = performance.now();
  const historyWithTokens = msgsCopy.map((message) => {
    let tokens: number;
    if (
      firstMessage ||
      performance.now() - exactStart < EXACT_COUNT_BUDGET_MS
    ) {
      tokens = countChatMessageTokens(modelName, message);
      exactTokens += tokens;
      exactChars += chatMessageChars(message);
      firstMessage = false;
    } else {
      // exactChars is never 0 here (empty messages were filtered and the
      // first message is always counted); guard anyway.
      const tokensPerChar = exactChars > 0 ? exactTokens / exactChars : 0.25;
      tokens = countChatMessageTokens(modelName, message, (content) =>
        estimateContentTokens(content, tokensPerChar, modelName),
      );
    }
    currentTotal += tokens;
    if (message.role === "tool") {
      toolResultsTokens += tokens;
    } else {
      messagesTokens += tokens;
    }
    return {
      ...message,
      tokens,
    };
  });

  // No history pruning: the fork never silently drops conversation turns
  // (compaction is the explicit, user-controlled mechanism for that).
  // If the full history no longer fits alongside the non-negotiable
  // elements (system message, tools, last sequence), this is a hard,
  // visible error — never a silent shift() drop.
  if (knownContextLength !== undefined && currentTotal > inputTokensAvailable) {
    throw new Error(
      `Not enough context available to include the full conversation history. ` +
        `No messages were dropped — compact the conversation to continue.\n` +
        `Request had the following token counts:\n` +
        `- contextLength: ${knownContextLength}\n` +
        `- counting safety buffer: ${countingSafetyBuffer}\n` +
        `- tools: ~${toolTokens}\n` +
        `- system message: ~${systemMsgTokens}\n` +
        `- conversation history: ~${currentTotal}\n` +
        `- max output tokens: ${maxTokens}`,
    );
  }

  // Now reassemble
  const reassembled: ChatMessage[] = [];
  if (systemMsg) {
    reassembled.push(systemMsg);
  }
  reassembled.push(...historyWithTokens.map(({ tokens, ...rest }) => rest));
  reassembled.push(...toolSequence);

  const inputTokens =
    currentTotal + systemMsgTokens + toolTokens + lastMessagesTokens;
  const availableTokens =
    contextLength - countingSafetyBuffer - minOutputTokens;
  const contextPercentage = inputTokens / availableTokens;
  const systemInstructionsBreakdown = countSystemInstructionsBreakdown(
    typeof systemMsg?.content === "string" ? systemMsg.content : undefined,
    systemMessageSegments,
    modelName,
    systemMsgTokens,
  );
  return {
    compiledChatMessages: reassembled,
    didPrune,
    contextPercentage,
    inputTokens,
    availableTokens,
    contextTokenBreakdown: {
      toolDefinitionsBreakdown: {
        builtInTokens: toolCount.builtInTokens,
        mcpTokens: toolCount.mcpTokens,
      },
      ...(systemInstructionsBreakdown ? { systemInstructionsBreakdown } : {}),
      systemInstructionsTokens: systemMsgTokens,
      toolDefinitionsTokens: toolTokens,
      messagesTokens,
      toolResultsTokens,
      contextWindowTokens: contextLength,
      reservedOutputTokens: minOutputTokens,
      safetyBufferTokens: countingSafetyBuffer,
      contextWindowSource:
        knownContextLength !== undefined ? "known" : "fallback",
    },
  };
}

async function cleanupAsyncEncoders(): Promise<void> {
  try {
    await llamaAsyncEncoder.close();
  } catch (e) {}
}

// COUNT_TOKENS_CACHE_LIMIT / countTokensCache are exported for test
// observability of the LRU memoization (token-counting-hot-path.md).
// countToolsTokens is exported for direct unit testing.
export {
  cleanupAsyncEncoders,
  compileChatMessages,
  COUNT_TOKENS_CACHE_LIMIT,
  countTokens,
  countTokensAsync,
  countTokensCache,
  countToolsTokens,
  countToolsTokensWithBreakdown,
  extractToolSequence,
  pruneLinesFromBottom,
  pruneLinesFromTop,
  pruneRawPromptFromTop,
  pruneStringFromBottom,
  pruneStringFromTop,
};
