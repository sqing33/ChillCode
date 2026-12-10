import {
  asArray,
  asBoolean,
  asNumber,
  asRecord,
  asString,
  type CanonicalImagePart,
  type CanonicalMessage,
  type CanonicalPart,
  type CanonicalRequest,
  type CanonicalResponse,
  type CanonicalStopReason,
  type CanonicalStreamEvent,
  type CanonicalStreamParser,
  type CanonicalStreamSerializer,
  type CanonicalTextPart,
  type CanonicalTool,
  type CanonicalToolChoice,
  type CanonicalUsage,
  freshId,
  imagePart,
  isTextPart,
  type MutableJson,
  normalizeMessages,
  parseJsonObject,
  stringifyArguments,
  textPart,
  thinkingBudget,
  usageOf,
} from "./ir.ts";
import { createSseReader, sseFrame } from "./sse.ts";

const decodeAnthropicPart = (raw: unknown): CanonicalPart | undefined => {
  const block = asRecord(raw);
  switch (asString(block.type)) {
    case "text":
      return textPart(asString(block.text) ?? "");
    case "image": {
      const source = asRecord(block.source);
      if (asString(source.type) === "url") {
        return imagePart({ url: asString(source.url) });
      }
      return imagePart({
        data: asString(source.data),
        mediaType: asString(source.media_type),
      });
    }
    case "thinking":
      return {
        type: "reasoning",
        text: asString(block.thinking) ?? "",
        signature: asString(block.signature),
        encrypted: undefined,
      };
    case "tool_use":
      return {
        type: "tool_call",
        id: asString(block.id) ?? "",
        name: asString(block.name) ?? "",
        arguments: stringifyArguments(block.input),
      };
    case "tool_result": {
      const content = block.content;
      const parts: Array<CanonicalTextPart | CanonicalImagePart> = (
        typeof content === "string" ? [textPart(content)] : asArray(content)
      )
        .map(decodeAnthropicPart)
        .filter((part): part is CanonicalPart => part !== undefined)
        .filter(
          (part): part is CanonicalTextPart | CanonicalImagePart =>
            part.type === "text" || part.type === "image",
        );
      return {
        type: "tool_result",
        callId: asString(block.tool_use_id) ?? "",
        parts: parts.length > 0 ? parts : [textPart("")],
        isError: asBoolean(block.is_error) ?? false,
      };
    }
    default:
      return undefined;
  }
};

const decodeAnthropicContent = (content: unknown): CanonicalPart[] => {
  if (typeof content === "string") return [textPart(content)];
  return asArray(content)
    .map(decodeAnthropicPart)
    .filter((part): part is CanonicalPart => part !== undefined);
};

const decodeAnthropicToolChoice = (raw: unknown): CanonicalToolChoice | undefined => {
  const choice = asRecord(raw);
  switch (asString(choice.type)) {
    case "auto":
      return { mode: "auto" };
    case "none":
      return { mode: "none" };
    case "any":
      return { mode: "required" };
    case "tool":
      return { mode: "tool", name: asString(choice.name) ?? "" };
    default:
      return undefined;
  }
};

export const decodeAnthropicRequest = (body: unknown): CanonicalRequest | undefined => {
  const request = asRecord(body);
  const model = asString(request.model);
  if (model === undefined) return undefined;

  const messages: CanonicalMessage[] = [];
  const system = request.system;
  if (system !== undefined) {
    const parts = decodeAnthropicContent(system).filter(isTextPart);
    if (parts.length > 0) messages.push({ role: "system", parts });
  }
  for (const entry of asArray(request.messages)) {
    const message = asRecord(entry);
    const role = asString(message.role) === "assistant" ? "assistant" : "user";
    messages.push({ role, parts: decodeAnthropicContent(message.content) });
  }

  const tools: CanonicalTool[] = asArray(request.tools).map((raw) => {
    const tool = asRecord(raw);
    return {
      name: asString(tool.name) ?? "",
      description: asString(tool.description),
      parameters: asRecord(tool.input_schema),
      strict: undefined,
    };
  });

  return {
    model,
    messages,
    tools,
    toolChoice: decodeAnthropicToolChoice(request.tool_choice),
    maxOutputTokens: asNumber(request.max_tokens),
    temperature: asNumber(request.temperature),
    topP: asNumber(request.top_p),
    topK: asNumber(request.top_k),
    stopSequences: asArray(request.stop_sequences)
      .map(asString)
      .filter((value): value is string => value !== undefined),
    stream: asBoolean(request.stream) ?? false,
    thinking: request.thinking === undefined ? undefined : asRecord(request.thinking),
    responseFormat: undefined,
    parallelToolCalls: undefined,
    metadata: request.metadata === undefined ? undefined : asRecord(request.metadata),
  };
};

const encodeAnthropicPart = (part: CanonicalPart): MutableJson | undefined => {
  switch (part.type) {
    case "text":
      return { type: "text", text: part.text };
    case "image":
      if (part.data !== undefined) {
        return {
          type: "image",
          source: {
            type: "base64",
            media_type: part.mediaType ?? "image/png",
            data: part.data,
          },
        };
      }
      if (part.url !== undefined) {
        return { type: "image", source: { type: "url", url: part.url } };
      }
      return undefined;
    case "reasoning":
      return part.signature === undefined
        ? { type: "thinking", thinking: part.text }
        : { type: "thinking", thinking: part.text, signature: part.signature };
    case "tool_call":
      return {
        type: "tool_use",
        id: part.id,
        name: part.name,
        input: parseJsonObject(part.arguments) ?? {},
      };
    case "tool_result":
      return {
        type: "tool_result",
        tool_use_id: part.callId,
        content: part.parts.map(encodeAnthropicPart).filter((block) => block !== undefined),
        ...(part.isError ? { is_error: true } : {}),
      };
  }
};

/** Anthropic rejects an empty content array, so a turn with nothing to say still carries one block. */
const encodeAnthropicContent = (parts: ReadonlyArray<CanonicalPart>): MutableJson[] => {
  const blocks = parts
    .map(encodeAnthropicPart)
    .filter((block): block is MutableJson => block !== undefined);
  return blocks.length > 0 ? blocks : [{ type: "text", text: "" }];
};

export const encodeAnthropicRequest = (request: CanonicalRequest): MutableJson => {
  const messages = normalizeMessages(request.messages);
  const systemParts = messages
    .filter((message) => message.role === "system")
    .flatMap((message) => message.parts.filter(isTextPart));
  // Anthropic keeps a tool result on a user turn; Chat Completions keeps it on its own tool turn.
  const turns = messages
    .filter((message) => message.role !== "system")
    .map((message) => ({
      role: message.role === "assistant" ? "assistant" : "user",
      content: encodeAnthropicContent(message.parts),
    }));

  let maxTokens = request.maxOutputTokens ?? 4096;
  const thinking =
    request.thinking ??
    (() => {
      const budget = thinkingBudget(
        typeof request.responseFormat === "object" && request.responseFormat !== null
          ? asString((request.responseFormat as MutableJson).reasoning_effort)
          : undefined,
      );
      return budget === undefined ? undefined : { type: "enabled", budget_tokens: budget };
    })();
  if (thinking !== undefined) {
    const budget = asNumber(asRecord(thinking).budget_tokens);
    // Anthropic rejects a thinking budget that is not smaller than max_tokens.
    if (budget !== undefined) maxTokens = Math.max(maxTokens, budget + 4096);
  }

  const out: MutableJson = {
    model: request.model,
    messages: turns,
    max_tokens: maxTokens,
  };
  if (systemParts.length > 0) {
    out.system = systemParts.map((part) => ({ type: "text", text: part.text }));
  }
  if (request.tools.length > 0) {
    out.tools = request.tools.map((tool) => ({
      name: tool.name,
      ...(tool.description === undefined ? {} : { description: tool.description }),
      input_schema: tool.parameters ?? { type: "object", properties: {} },
    }));
  }
  if (request.toolChoice !== undefined) {
    out.tool_choice =
      request.toolChoice.mode === "tool"
        ? { type: "tool", name: request.toolChoice.name }
        : { type: request.toolChoice.mode === "required" ? "any" : request.toolChoice.mode };
  }
  if (request.temperature !== undefined) out.temperature = request.temperature;
  if (request.topP !== undefined) out.top_p = request.topP;
  if (request.topK !== undefined) out.top_k = request.topK;
  if (request.stopSequences.length > 0) out.stop_sequences = [...request.stopSequences];
  if (request.stream) out.stream = true;
  if (request.metadata !== undefined) out.metadata = request.metadata;
  if (thinking !== undefined) out.thinking = thinking;
  return out;
};

const anthropicStopReasonToCanonical = (reason: string | undefined): CanonicalStopReason => {
  switch (reason) {
    case "max_tokens":
      return "length";
    case "tool_use":
      return "tool_calls";
    case "refusal":
      return "content_filter";
    case "end_turn":
    case "stop_sequence":
      return "stop";
    default:
      return "other";
  }
};

const canonicalStopReasonToAnthropic = (reason: CanonicalStopReason): string => {
  switch (reason) {
    case "length":
      return "max_tokens";
    case "tool_calls":
      return "tool_use";
    case "content_filter":
      return "refusal";
    default:
      return "end_turn";
  }
};

export const decodeAnthropicResponse = (body: unknown): CanonicalResponse => {
  const response = asRecord(body);
  const usage = asRecord(response.usage);
  return {
    id: asString(response.id) ?? freshId("msg"),
    model: asString(response.model) ?? "",
    parts: decodeAnthropicContent(response.content),
    stopReason: anthropicStopReasonToCanonical(asString(response.stop_reason)),
    usage: usageOf({
      inputTokens: asNumber(usage.input_tokens),
      outputTokens: asNumber(usage.output_tokens),
      cacheReadTokens: asNumber(usage.cache_read_input_tokens),
      cacheWriteTokens: asNumber(usage.cache_creation_input_tokens),
    }),
  };
};

export const encodeAnthropicResponse = (response: CanonicalResponse): MutableJson => ({
  id: response.id,
  type: "message",
  role: "assistant",
  model: response.model,
  content: encodeAnthropicContent(response.parts),
  stop_reason: canonicalStopReasonToAnthropic(response.stopReason),
  stop_sequence: null,
  usage: {
    input_tokens: response.usage.inputTokens,
    output_tokens: response.usage.outputTokens,
    ...(response.usage.cacheReadTokens === undefined
      ? {}
      : { cache_read_input_tokens: response.usage.cacheReadTokens }),
    ...(response.usage.cacheWriteTokens === undefined
      ? {}
      : { cache_creation_input_tokens: response.usage.cacheWriteTokens }),
  },
});

export const createAnthropicStreamParser = (): CanonicalStreamParser => {
  const reader = createSseReader();
  let started = false;
  let finished = false;
  let id = freshId("msg");
  let model = "";
  let inputTokens: number | undefined;

  const handle = (data: string): CanonicalStreamEvent[] => {
    const parsed = parseJsonObject(data);
    if (parsed === undefined) return [];
    const type = asString(parsed.type);
    const events: CanonicalStreamEvent[] = [];

    if (type === "error") {
      const error = asRecord(parsed.error);
      finished = true;
      return [{ type: "error", message: asString(error.message) ?? "Upstream stream failed." }];
    }

    if (type === "message_start") {
      const message = asRecord(parsed.message);
      id = asString(message.id) ?? id;
      model = asString(message.model) ?? model;
      inputTokens = asNumber(asRecord(message.usage).input_tokens);
      started = true;
      events.push({ type: "start", id, model, usage: undefined });
      return events;
    }

    if (type === "content_block_start") {
      const index = asNumber(parsed.index) ?? 0;
      const block = asRecord(parsed.content_block);
      const blockType = asString(block.type);
      if (blockType === "tool_use") {
        const callId = asString(block.id) ?? freshId("call");
        events.push({
          type: "tool_call_start",
          index,
          id: callId,
          name: asString(block.name) ?? "",
        });
        const input = block.input;
        if (input !== undefined && Object.keys(asRecord(input)).length > 0) {
          events.push({
            type: "tool_call_delta",
            index,
            argumentsDelta: stringifyArguments(input),
          });
        }
      } else if (blockType === "thinking") {
        const text = asString(block.thinking);
        if (text !== undefined) events.push({ type: "reasoning_delta", text });
      } else {
        const text = asString(block.text);
        if (text !== undefined && text.length > 0) events.push({ type: "text_delta", text });
      }
      return events;
    }

    if (type === "content_block_delta") {
      const index = asNumber(parsed.index) ?? 0;
      const delta = asRecord(parsed.delta);
      switch (asString(delta.type)) {
        case "text_delta": {
          const text = asString(delta.text);
          if (text !== undefined) events.push({ type: "text_delta", text });
          break;
        }
        case "thinking_delta": {
          const text = asString(delta.thinking);
          if (text !== undefined) events.push({ type: "reasoning_delta", text });
          break;
        }
        case "input_json_delta": {
          const partial = asString(delta.partial_json);
          if (partial !== undefined) {
            events.push({ type: "tool_call_delta", index, argumentsDelta: partial });
          }
          break;
        }
        default:
          // signature_delta and any future delta kind carry no text to forward.
          break;
      }
      return events;
    }

    if (type === "message_delta") {
      const delta = asRecord(parsed.delta);
      const usage = asRecord(parsed.usage);
      finished = true;
      events.push({
        type: "finish",
        stopReason: anthropicStopReasonToCanonical(asString(delta.stop_reason)),
        usage: usageOf({
          inputTokens,
          outputTokens: asNumber(usage.output_tokens),
          cacheReadTokens: asNumber(usage.cache_read_input_tokens),
          cacheWriteTokens: asNumber(usage.cache_creation_input_tokens),
        }),
      });
      return events;
    }

    return events;
  };

  return {
    feed: (chunk) => reader.feed(chunk).flatMap((frame) => handle(frame.data)),
    end: () => {
      const events = reader.end().flatMap((frame) => handle(frame.data));
      if (!started || finished) return events;
      return [
        ...events,
        {
          type: "finish",
          stopReason: "other",
          usage: usageOf({ inputTokens }),
        },
      ];
    },
  };
};

export const createAnthropicStreamSerializer = (input: {
  readonly model: string;
}): CanonicalStreamSerializer => {
  let blockIndex = -1;
  let openKind: "text" | "reasoning" | "tool_call" | undefined;
  const toolIndexes = new Map<number, number>();
  let messageId = freshId("msg");
  let inputTokens = 0;
  let finished = false;

  const closeBlock = (frames: string[]): void => {
    if (openKind === undefined) return;
    frames.push(
      sseFrame(
        JSON.stringify({ type: "content_block_stop", index: blockIndex }),
        "content_block_stop",
      ),
    );
    openKind = undefined;
  };

  const openBlock = (frames: string[], kind: "text" | "reasoning", block: MutableJson): void => {
    if (openKind === kind) return;
    closeBlock(frames);
    blockIndex += 1;
    openKind = kind;
    frames.push(
      sseFrame(
        JSON.stringify({ type: "content_block_start", index: blockIndex, content_block: block }),
        "content_block_start",
      ),
    );
  };

  const finish = (
    frames: string[],
    stopReason: CanonicalStopReason,
    usage: CanonicalUsage | undefined,
  ): void => {
    if (finished) return;
    finished = true;
    closeBlock(frames);
    const outputTokens = usage?.outputTokens ?? 0;
    frames.push(
      sseFrame(
        JSON.stringify({
          type: "message_delta",
          delta: { stop_reason: canonicalStopReasonToAnthropic(stopReason), stop_sequence: null },
          usage: { input_tokens: inputTokens, output_tokens: outputTokens },
        }),
        "message_delta",
      ),
    );
    frames.push(sseFrame(JSON.stringify({ type: "message_stop" }), "message_stop"));
  };

  return {
    push: (event) => {
      const frames: string[] = [];
      switch (event.type) {
        case "start": {
          messageId = event.id.length > 0 ? event.id : messageId;
          inputTokens = event.usage?.inputTokens ?? 0;
          frames.push(
            sseFrame(
              JSON.stringify({
                type: "message_start",
                message: {
                  id: messageId,
                  type: "message",
                  role: "assistant",
                  model: event.model.length > 0 ? event.model : input.model,
                  content: [],
                  stop_reason: null,
                  stop_sequence: null,
                  usage: { input_tokens: inputTokens, output_tokens: 0 },
                },
              }),
              "message_start",
            ),
          );
          break;
        }
        case "text_delta":
          openBlock(frames, "text", { type: "text", text: "" });
          frames.push(
            sseFrame(
              JSON.stringify({
                type: "content_block_delta",
                index: blockIndex,
                delta: { type: "text_delta", text: event.text },
              }),
              "content_block_delta",
            ),
          );
          break;
        case "reasoning_delta":
          openBlock(frames, "reasoning", { type: "thinking", thinking: "" });
          frames.push(
            sseFrame(
              JSON.stringify({
                type: "content_block_delta",
                index: blockIndex,
                delta: { type: "thinking_delta", thinking: event.text },
              }),
              "content_block_delta",
            ),
          );
          break;
        case "tool_call_start": {
          closeBlock(frames);
          blockIndex += 1;
          openKind = "tool_call";
          toolIndexes.set(event.index, blockIndex);
          frames.push(
            sseFrame(
              JSON.stringify({
                type: "content_block_start",
                index: blockIndex,
                content_block: {
                  type: "tool_use",
                  id: event.id,
                  name: event.name,
                  input: {},
                },
              }),
              "content_block_start",
            ),
          );
          break;
        }
        case "tool_call_delta": {
          const index = toolIndexes.get(event.index);
          if (index === undefined) break;
          frames.push(
            sseFrame(
              JSON.stringify({
                type: "content_block_delta",
                index,
                delta: { type: "input_json_delta", partial_json: event.argumentsDelta },
              }),
              "content_block_delta",
            ),
          );
          break;
        }
        case "finish":
          finish(frames, event.stopReason, event.usage);
          break;
        case "error":
          frames.push(
            sseFrame(
              JSON.stringify({
                type: "error",
                error: { type: "api_error", message: event.message },
              }),
              "error",
            ),
          );
          break;
      }
      return frames;
    },
    end: () => {
      const frames: string[] = [];
      finish(frames, "other", undefined);
      return frames;
    },
  };
};
