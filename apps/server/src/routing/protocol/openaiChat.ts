import {
  asArray,
  asBoolean,
  asNumber,
  asRecord,
  asString,
  type CanonicalMessage,
  type CanonicalPart,
  type CanonicalRequest,
  type CanonicalResponse,
  type CanonicalStopReason,
  type CanonicalStreamEvent,
  type CanonicalStreamParser,
  type CanonicalStreamSerializer,
  type CanonicalTool,
  type CanonicalToolChoice,
  type CanonicalUsage,
  freshId,
  imagePart,
  isTextPart,
  type MutableJson,
  normalizeMessages,
  parseDataUrl,
  parseJsonObject,
  partsToText,
  stringifyArguments,
  textPart,
  thinkingEffort,
  toDataUrl,
  usageOf,
} from "./ir.ts";
import { createSseReader, DONE_FRAME, sseFrame } from "./sse.ts";

const decodeChatContentPart = (raw: unknown): CanonicalPart | undefined => {
  if (typeof raw === "string") return textPart(raw);
  const part = asRecord(raw);
  switch (asString(part.type)) {
    case "text":
    case "input_text":
    case "output_text":
      return textPart(asString(part.text) ?? "");
    case "image_url": {
      const url = asString(asRecord(part.image_url).url);
      if (url === undefined) return undefined;
      const data = parseDataUrl(url);
      return data === undefined
        ? imagePart({ url })
        : imagePart({ data: data.data, mediaType: data.mediaType });
    }
    default:
      return undefined;
  }
};

const decodeChatContent = (content: unknown): CanonicalPart[] => {
  if (typeof content === "string") return content.length > 0 ? [textPart(content)] : [];
  return asArray(content)
    .map(decodeChatContentPart)
    .filter((part): part is CanonicalPart => part !== undefined);
};

const decodeChatToolChoice = (raw: unknown): CanonicalToolChoice | undefined => {
  if (typeof raw === "string") {
    if (raw === "none" || raw === "auto" || raw === "required") return { mode: raw };
    return undefined;
  }
  const choice = asRecord(raw);
  const name = asString(asRecord(choice.function).name);
  return name === undefined ? undefined : { mode: "tool", name };
};

export const decodeChatRequest = (body: unknown): CanonicalRequest | undefined => {
  const request = asRecord(body);
  const model = asString(request.model);
  if (model === undefined) return undefined;

  const messages: CanonicalMessage[] = [];
  for (const entry of asArray(request.messages)) {
    const message = asRecord(entry);
    const role = asString(message.role);
    if (role === "tool" || role === "function") {
      messages.push({
        role: "tool",
        parts: [
          {
            type: "tool_result",
            callId: asString(message.tool_call_id) ?? asString(message.name) ?? "",
            parts: decodeChatContent(message.content).filter(isTextPart),
            isError: false,
          },
        ],
      });
      continue;
    }

    const parts: CanonicalPart[] = [];
    const reasoning = asString(message.reasoning_content) ?? asString(message.reasoning);
    if (reasoning !== undefined) {
      parts.push({
        type: "reasoning",
        text: reasoning,
        signature: undefined,
        encrypted: undefined,
      });
    }
    parts.push(...decodeChatContent(message.content));
    for (const raw of asArray(message.tool_calls)) {
      const call = asRecord(raw);
      const fn = asRecord(call.function);
      parts.push({
        type: "tool_call",
        id: asString(call.id) ?? "",
        name: asString(fn.name) ?? "",
        arguments: stringifyArguments(fn.arguments),
      });
    }

    const canonicalRole =
      role === "assistant"
        ? "assistant"
        : role === "system" || role === "developer"
          ? "system"
          : "user";
    messages.push({ role: canonicalRole, parts });
  }

  const tools: CanonicalTool[] = asArray(request.tools).map((raw) => {
    const wrapper = asRecord(raw);
    const fn = asRecord(wrapper.function);
    const parameters = fn.parameters;
    return {
      name: asString(fn.name) ?? asString(wrapper.name) ?? "",
      description: asString(fn.description) ?? asString(wrapper.description),
      parameters: parameters === undefined ? undefined : asRecord(parameters),
      strict: asBoolean(fn.strict),
    };
  });

  const stop = request.stop;
  const stopSequences =
    typeof stop === "string"
      ? [stop]
      : asArray(stop)
          .map(asString)
          .filter((value): value is string => value !== undefined);

  return {
    model,
    messages,
    tools,
    toolChoice: decodeChatToolChoice(request.tool_choice),
    maxOutputTokens: asNumber(request.max_completion_tokens) ?? asNumber(request.max_tokens),
    temperature: asNumber(request.temperature),
    topP: asNumber(request.top_p),
    topK: undefined,
    stopSequences,
    stream: asBoolean(request.stream) ?? false,
    thinking: undefined,
    responseFormat:
      request.response_format === undefined
        ? asString(request.reasoning_effort) === undefined
          ? undefined
          : { reasoning_effort: asString(request.reasoning_effort) }
        : {
            ...asRecord(request.response_format),
            ...(asString(request.reasoning_effort) === undefined
              ? {}
              : { reasoning_effort: asString(request.reasoning_effort) }),
          },
    parallelToolCalls: asBoolean(request.parallel_tool_calls),
    metadata: request.metadata === undefined ? undefined : asRecord(request.metadata),
  };
};

const encodeChatContentPart = (part: CanonicalPart): MutableJson | undefined => {
  switch (part.type) {
    case "text":
      return { type: "text", text: part.text };
    case "image": {
      const url =
        part.url ?? (part.data === undefined ? undefined : toDataUrl(part.mediaType, part.data));
      return url === undefined ? undefined : { type: "image_url", image_url: { url } };
    }
    default:
      return undefined;
  }
};

/** Chat Completions takes either a plain string or an array of parts, never a mix of roles. */
const encodeChatContent = (parts: ReadonlyArray<CanonicalPart>): string | MutableJson[] => {
  const encoded = parts
    .map(encodeChatContentPart)
    .filter((part): part is MutableJson => part !== undefined);
  if (encoded.every((part) => part.type === "text")) {
    return encoded.map((part) => asString(part.text) ?? "").join("");
  }
  return encoded;
};

export const encodeChatRequest = (request: CanonicalRequest): MutableJson => {
  const messages = normalizeMessages(request.messages);
  const out: MutableJson = { model: request.model, messages: [] };
  const encoded: MutableJson[] = [];

  for (const message of messages) {
    const conversation = message.parts.filter(
      (part) => part.type !== "tool_result" && part.type !== "tool_call",
    );
    const toolCalls = message.parts.filter((part) => part.type === "tool_call");
    const toolResults = message.parts.filter((part) => part.type === "tool_result");

    if (conversation.length > 0 || (toolCalls.length === 0 && toolResults.length === 0)) {
      const entry: MutableJson = {
        role: message.role === "tool" ? "user" : message.role,
        content: encodeChatContent(conversation),
      };
      const reasoning = message.parts
        .filter((part) => part.type === "reasoning")
        .map((part) => (part.type === "reasoning" ? part.text : ""))
        .join("");
      if (reasoning.length > 0 && message.role === "assistant") entry.reasoning_content = reasoning;
      if (toolCalls.length > 0) {
        entry.tool_calls = toolCalls.map((call) =>
          call.type === "tool_call"
            ? {
                id: call.id,
                type: "function",
                function: { name: call.name, arguments: call.arguments },
              }
            : {},
        );
      }
      encoded.push(entry);
    } else if (toolCalls.length > 0) {
      encoded.push({
        role: "assistant",
        content: null,
        tool_calls: toolCalls.map((call) =>
          call.type === "tool_call"
            ? {
                id: call.id,
                type: "function",
                function: { name: call.name, arguments: call.arguments },
              }
            : {},
        ),
      });
    }

    for (const result of toolResults) {
      if (result.type !== "tool_result") continue;
      encoded.push({
        role: "tool",
        tool_call_id: result.callId,
        content: partsToText(result.parts),
      });
    }
  }

  out.messages = encoded;
  if (request.tools.length > 0) {
    out.tools = request.tools.map((tool) => ({
      type: "function",
      function: {
        name: tool.name,
        ...(tool.description === undefined ? {} : { description: tool.description }),
        parameters: tool.parameters ?? { type: "object", properties: {} },
        ...(tool.strict === undefined ? {} : { strict: tool.strict }),
      },
    }));
  }
  if (request.toolChoice !== undefined) {
    out.tool_choice =
      request.toolChoice.mode === "tool"
        ? { type: "function", function: { name: request.toolChoice.name } }
        : request.toolChoice.mode;
  }
  if (request.maxOutputTokens !== undefined) out.max_tokens = request.maxOutputTokens;
  if (request.temperature !== undefined) out.temperature = request.temperature;
  if (request.topP !== undefined) out.top_p = request.topP;
  if (request.stopSequences.length > 0) out.stop = [...request.stopSequences];
  if (request.parallelToolCalls !== undefined) {
    out.parallel_tool_calls = request.parallelToolCalls;
  }
  if (request.responseFormat !== undefined) {
    const { reasoning_effort: effort, ...format } = request.responseFormat;
    if (Object.keys(format).length > 0) out.response_format = format;
    if (asString(effort) !== undefined) out.reasoning_effort = asString(effort);
  }
  const effortFromThinking = thinkingEffort(request.thinking);
  if (effortFromThinking !== undefined) out.reasoning_effort = effortFromThinking;
  if (request.stream) {
    out.stream = true;
    // Without this the final chunk carries no usage at all, and the caller reports zero tokens.
    out.stream_options = { include_usage: true };
  }
  return out;
};

const chatFinishReasonToCanonical = (reason: string | undefined): CanonicalStopReason => {
  switch (reason) {
    case "length":
      return "length";
    case "tool_calls":
    case "function_call":
      return "tool_calls";
    case "content_filter":
      return "content_filter";
    case "stop":
      return "stop";
    default:
      return "other";
  }
};

const canonicalStopReasonToChat = (reason: CanonicalStopReason): string => {
  switch (reason) {
    case "length":
      return "length";
    case "tool_calls":
      return "tool_calls";
    case "content_filter":
      return "content_filter";
    default:
      return "stop";
  }
};

export const decodeChatResponse = (body: unknown): CanonicalResponse => {
  const response = asRecord(body);
  const choice = asRecord(asArray(response.choices)[0]);
  const message = asRecord(choice.message);
  const usage = asRecord(response.usage);
  const promptDetails = asRecord(usage.prompt_tokens_details);
  const completionDetails = asRecord(usage.completion_tokens_details);

  const parts: CanonicalPart[] = [];
  const reasoning = asString(message.reasoning_content) ?? asString(message.reasoning);
  if (reasoning !== undefined) {
    parts.push({ type: "reasoning", text: reasoning, signature: undefined, encrypted: undefined });
  }
  parts.push(...decodeChatContent(message.content));
  for (const raw of asArray(message.tool_calls)) {
    const call = asRecord(raw);
    const fn = asRecord(call.function);
    parts.push({
      type: "tool_call",
      id: asString(call.id) ?? freshId("call"),
      name: asString(fn.name) ?? "",
      arguments: stringifyArguments(fn.arguments),
    });
  }

  return {
    id: asString(response.id) ?? freshId("chatcmpl"),
    model: asString(response.model) ?? "",
    parts,
    stopReason: chatFinishReasonToCanonical(asString(choice.finish_reason)),
    usage: usageOf({
      inputTokens: asNumber(usage.prompt_tokens),
      outputTokens: asNumber(usage.completion_tokens),
      cacheReadTokens: asNumber(promptDetails.cached_tokens),
      reasoningTokens: asNumber(completionDetails.reasoning_tokens),
    }),
  };
};

export const encodeChatResponse = (response: CanonicalResponse): MutableJson => {
  const text = response.parts
    .filter(isTextPart)
    .map((part) => part.text)
    .join("");
  const reasoning = response.parts
    .filter((part) => part.type === "reasoning")
    .map((part) => (part.type === "reasoning" ? part.text : ""))
    .join("");
  const toolCalls = response.parts.filter((part) => part.type === "tool_call");

  const message: MutableJson = {
    role: "assistant",
    content: toolCalls.length > 0 && text.length === 0 ? null : text,
  };
  if (reasoning.length > 0) message.reasoning_content = reasoning;
  if (toolCalls.length > 0) {
    message.tool_calls = toolCalls.map((call) =>
      call.type === "tool_call"
        ? {
            id: call.id,
            type: "function",
            function: { name: call.name, arguments: call.arguments },
          }
        : {},
    );
  }

  return {
    id: response.id,
    object: "chat.completion",
    // @effect-diagnostics-next-line globalDate:off -- A wire timestamp field, not a clock the program schedules on.
    created: Math.floor(Date.now() / 1000),
    model: response.model,
    choices: [
      {
        index: 0,
        message,
        finish_reason: canonicalStopReasonToChat(response.stopReason),
      },
    ],
    usage: {
      prompt_tokens: response.usage.inputTokens,
      completion_tokens: response.usage.outputTokens,
      total_tokens: response.usage.inputTokens + response.usage.outputTokens,
      ...(response.usage.cacheReadTokens === undefined
        ? {}
        : { prompt_tokens_details: { cached_tokens: response.usage.cacheReadTokens } }),
      ...(response.usage.reasoningTokens === undefined
        ? {}
        : { completion_tokens_details: { reasoning_tokens: response.usage.reasoningTokens } }),
    },
  };
};

export const createChatStreamParser = (): CanonicalStreamParser => {
  const reader = createSseReader();
  let id = freshId("chatcmpl");
  let model = "";
  let started = false;
  let finished = false;
  let usage: CanonicalUsage | undefined;
  /**
   * OpenAI sends `finish_reason` in one chunk and usage in a later one, so the finish event waits
   * for the usage chunk (or for the stream to end) instead of reporting zero tokens.
   */
  let pendingFinish: CanonicalStopReason | undefined;

  const takeFinish = (): CanonicalStreamEvent | undefined => {
    if (pendingFinish === undefined) return undefined;
    const stopReason = pendingFinish;
    pendingFinish = undefined;
    finished = true;
    return { type: "finish", stopReason, usage };
  };

  const handle = (data: string): CanonicalStreamEvent[] => {
    if (data.trim() === "[DONE]") {
      const finish = takeFinish();
      return finish === undefined ? [] : [finish];
    }
    const parsed = parseJsonObject(data);
    if (parsed === undefined) return [];
    const events: CanonicalStreamEvent[] = [];

    if (asRecord(parsed.error).message !== undefined) {
      finished = true;
      return [
        {
          type: "error",
          message: asString(asRecord(parsed.error).message) ?? "Upstream stream failed.",
        },
      ];
    }

    // A finish reason seen in an earlier chunk is only reported once this chunk has been read, so a
    // usage chunk that trails the finish reason is folded into the same finish event.
    const finishPendingBeforeChunk = pendingFinish !== undefined;

    const chunkId = asString(parsed.id);
    const chunkModel = asString(parsed.model);
    if (!started && (chunkId !== undefined || chunkModel !== undefined)) {
      id = chunkId ?? id;
      model = chunkModel ?? model;
      started = true;
      events.push({ type: "start", id, model, usage: undefined });
    }

    const choice = asRecord(asArray(parsed.choices)[0]);
    const delta = asRecord(choice.delta);

    const reasoning = asString(delta.reasoning_content) ?? asString(delta.reasoning);
    if (reasoning !== undefined) events.push({ type: "reasoning_delta", text: reasoning });

    const content = delta.content;
    if (typeof content === "string" && content.length > 0) {
      events.push({ type: "text_delta", text: content });
    }

    for (const raw of asArray(delta.tool_calls)) {
      const call = asRecord(raw);
      const index = asNumber(call.index) ?? 0;
      const fn = asRecord(call.function);
      const callId = asString(call.id);
      const name = asString(fn.name);
      if (callId !== undefined || name !== undefined) {
        events.push({
          type: "tool_call_start",
          index,
          id: callId ?? freshId("call"),
          name: name ?? "",
        });
      }
      const args = fn.arguments;
      if (typeof args === "string" && args.length > 0) {
        events.push({ type: "tool_call_delta", index, argumentsDelta: args });
      }
    }

    const finishReason = asString(choice.finish_reason);
    if (finishReason !== undefined) {
      pendingFinish = chatFinishReasonToCanonical(finishReason);
    }

    const chunkUsage = parsed.usage === undefined ? undefined : asRecord(parsed.usage);
    if (chunkUsage !== undefined) {
      const promptDetails = asRecord(chunkUsage.prompt_tokens_details);
      const completionDetails = asRecord(chunkUsage.completion_tokens_details);
      usage = usageOf({
        inputTokens: asNumber(chunkUsage.prompt_tokens),
        outputTokens: asNumber(chunkUsage.completion_tokens),
        cacheReadTokens: asNumber(promptDetails.cached_tokens),
        reasoningTokens: asNumber(completionDetails.reasoning_tokens),
      });
    }

    const finish = finishPendingBeforeChunk ? takeFinish() : undefined;
    if (finish !== undefined) events.push(finish);
    return events;
  };

  return {
    feed: (chunk) => reader.feed(chunk).flatMap((frame) => handle(frame.data)),
    end: () => {
      const events = reader.end().flatMap((frame) => handle(frame.data));
      if (finished) return events;
      const finish = takeFinish();
      return finish === undefined
        ? [...events, { type: "finish", stopReason: "other", usage }]
        : [...events, finish];
    },
  };
};

export const createChatStreamSerializer = (input: {
  readonly model: string;
}): CanonicalStreamSerializer => {
  let id = freshId("chatcmpl");
  let model = input.model;
  let opened = false;
  let finished = false;
  const startedTools = new Set<number>();

  const chunk = (delta: MutableJson, finishReason: string | null): string =>
    sseFrame(
      JSON.stringify({
        id,
        object: "chat.completion.chunk",
        // @effect-diagnostics-next-line globalDate:off -- A wire timestamp field, not a clock the program schedules on.
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [{ index: 0, delta, finish_reason: finishReason }],
      }),
    );

  const finish = (
    frames: string[],
    stopReason: CanonicalStopReason,
    usage: CanonicalUsage | undefined,
  ): void => {
    if (finished) return;
    finished = true;
    frames.push(chunk({}, canonicalStopReasonToChat(stopReason)));
    frames.push(
      sseFrame(
        JSON.stringify({
          id,
          object: "chat.completion.chunk",
          // @effect-diagnostics-next-line globalDate:off -- A wire timestamp field, not a clock the program schedules on.
          created: Math.floor(Date.now() / 1000),
          model,
          choices: [],
          usage: {
            prompt_tokens: usage?.inputTokens ?? 0,
            completion_tokens: usage?.outputTokens ?? 0,
            total_tokens: (usage?.inputTokens ?? 0) + (usage?.outputTokens ?? 0),
          },
        }),
      ),
    );
    frames.push(DONE_FRAME);
  };

  return {
    push: (event) => {
      const frames: string[] = [];
      switch (event.type) {
        case "start":
          id = event.id.length > 0 ? event.id : id;
          if (event.model.length > 0) model = event.model;
          if (!opened) {
            opened = true;
            frames.push(chunk({ role: "assistant", content: "" }, null));
          }
          break;
        case "text_delta":
          frames.push(chunk({ content: event.text }, null));
          break;
        case "reasoning_delta":
          frames.push(chunk({ reasoning_content: event.text }, null));
          break;
        case "tool_call_start": {
          startedTools.add(event.index);
          frames.push(
            chunk(
              {
                tool_calls: [
                  {
                    index: event.index,
                    id: event.id,
                    type: "function",
                    function: { name: event.name, arguments: "" },
                  },
                ],
              },
              null,
            ),
          );
          break;
        }
        case "tool_call_delta":
          if (!startedTools.has(event.index)) break;
          frames.push(
            chunk(
              {
                tool_calls: [{ index: event.index, function: { arguments: event.argumentsDelta } }],
              },
              null,
            ),
          );
          break;
        case "finish":
          finish(frames, event.stopReason, event.usage);
          break;
        case "error":
          frames.push(sseFrame(JSON.stringify({ error: { message: event.message } })));
          frames.push(DONE_FRAME);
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
