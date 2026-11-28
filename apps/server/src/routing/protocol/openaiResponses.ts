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
  toDataUrl,
  usageOf,
} from "./ir.ts";
import { createSseReader, sseFrame } from "./sse.ts";

const decodeResponsesContentPart = (raw: unknown): CanonicalPart | undefined => {
  if (typeof raw === "string") return textPart(raw);
  const part = asRecord(raw);
  switch (asString(part.type)) {
    case "input_text":
    case "output_text":
    case "text":
    case "summary_text":
      return textPart(asString(part.text) ?? "");
    case "input_image": {
      const url = asString(part.image_url);
      if (url !== undefined) {
        const data = parseDataUrl(url);
        return data === undefined
          ? imagePart({ url })
          : imagePart({ data: data.data, mediaType: data.mediaType });
      }
      return undefined;
    }
    default:
      return undefined;
  }
};

const decodeResponsesContent = (content: unknown): CanonicalPart[] => {
  if (typeof content === "string") return content.length > 0 ? [textPart(content)] : [];
  return asArray(content)
    .map(decodeResponsesContentPart)
    .filter((part): part is CanonicalPart => part !== undefined);
};

const decodeResponsesToolChoice = (raw: unknown): CanonicalToolChoice | undefined => {
  if (typeof raw === "string") {
    if (raw === "none" || raw === "auto" || raw === "required") return { mode: raw };
    return undefined;
  }
  const choice = asRecord(raw);
  if (asString(choice.type) === "function") {
    const name = asString(choice.name) ?? asString(asRecord(choice.function).name);
    return name === undefined ? undefined : { mode: "tool", name };
  }
  return undefined;
};

const decodeResponsesInputItem = (raw: unknown): CanonicalMessage | undefined => {
  const item = asRecord(raw);
  const type = asString(item.type);

  if (type === "function_call") {
    return {
      role: "assistant",
      parts: [
        {
          type: "tool_call",
          id: asString(item.call_id) ?? asString(item.id) ?? "",
          name: asString(item.name) ?? "",
          arguments: stringifyArguments(item.arguments),
        },
      ],
    };
  }

  if (type === "function_call_output") {
    const output = item.output;
    const parts =
      typeof output === "string"
        ? [textPart(output)]
        : decodeResponsesContent(output).filter(isTextPart);
    return {
      role: "tool",
      parts: [
        {
          type: "tool_result",
          callId: asString(item.call_id) ?? "",
          parts: parts.length > 0 ? parts : [textPart("")],
          isError: false,
        },
      ],
    };
  }

  if (type === "reasoning") {
    const summary = asArray(item.summary)
      .map((entry) => asString(asRecord(entry).text) ?? "")
      .join("");
    const encrypted = asString(item.encrypted_content);
    if (summary.length === 0 && encrypted === undefined) return undefined;
    return {
      role: "assistant",
      parts: [{ type: "reasoning", text: summary, signature: undefined, encrypted }],
    };
  }

  const role = asString(item.role);
  const parts = decodeResponsesContent(item.content);
  if (parts.length === 0) return undefined;
  return {
    role:
      role === "assistant"
        ? "assistant"
        : role === "system" || role === "developer"
          ? "system"
          : "user",
    parts,
  };
};

export const decodeResponsesRequest = (body: unknown): CanonicalRequest | undefined => {
  const request = asRecord(body);
  const model = asString(request.model);
  if (model === undefined) return undefined;

  const messages: CanonicalMessage[] = [];
  const instructions = asString(request.instructions);
  if (instructions !== undefined) {
    messages.push({ role: "system", parts: [textPart(instructions)] });
  }

  const input = request.input;
  if (typeof input === "string") {
    messages.push({ role: "user", parts: [textPart(input)] });
  } else {
    for (const entry of asArray(input)) {
      const message = decodeResponsesInputItem(entry);
      if (message !== undefined) messages.push(message);
    }
  }

  const tools: CanonicalTool[] = [];
  for (const raw of asArray(request.tools)) {
    const tool = asRecord(raw);
    const type = asString(tool.type);
    if (type !== undefined && type !== "function") continue;
    const fn = asRecord(tool.function);
    tools.push({
      name: asString(tool.name) ?? asString(fn.name) ?? "",
      description: asString(tool.description) ?? asString(fn.description),
      parameters: asRecord(tool.parameters ?? fn.parameters),
      strict: asBoolean(tool.strict),
    });
  }

  const reasoning = request.reasoning === undefined ? undefined : asRecord(request.reasoning);
  const effort = reasoning === undefined ? undefined : asString(reasoning.effort);
  const text = request.text === undefined ? undefined : asRecord(request.text);
  const format = text === undefined ? undefined : text.format;

  return {
    model,
    messages,
    tools,
    toolChoice: decodeResponsesToolChoice(request.tool_choice),
    maxOutputTokens: asNumber(request.max_output_tokens),
    temperature: asNumber(request.temperature),
    topP: asNumber(request.top_p),
    topK: undefined,
    stopSequences: [],
    stream: asBoolean(request.stream) ?? false,
    thinking: undefined,
    responseFormat:
      format === undefined
        ? effort === undefined
          ? undefined
          : { reasoning_effort: effort }
        : { ...asRecord(format), ...(effort === undefined ? {} : { reasoning_effort: effort }) },
    parallelToolCalls: asBoolean(request.parallel_tool_calls),
    metadata: request.metadata === undefined ? undefined : asRecord(request.metadata),
  };
};

const encodeResponsesContentPart = (part: CanonicalPart, role: string): MutableJson | undefined => {
  switch (part.type) {
    case "text":
      return role === "assistant"
        ? { type: "output_text", text: part.text, annotations: [] }
        : { type: "input_text", text: part.text };
    case "image": {
      const url =
        part.url ?? (part.data === undefined ? undefined : toDataUrl(part.mediaType, part.data));
      return url === undefined ? undefined : { type: "input_image", image_url: url };
    }
    default:
      return undefined;
  }
};

export const encodeResponsesRequest = (request: CanonicalRequest): MutableJson => {
  const messages = normalizeMessages(request.messages);
  const input: MutableJson[] = [];

  for (const message of messages) {
    const conversation = message.parts.filter(
      (part) => part.type === "text" || part.type === "image" || part.type === "reasoning",
    );
    const toolCalls = message.parts.filter((part) => part.type === "tool_call");
    const toolResults = message.parts.filter((part) => part.type === "tool_result");

    const content = conversation
      .map((part) => encodeResponsesContentPart(part, message.role))
      .filter((part): part is MutableJson => part !== undefined);
    if (content.length > 0) {
      input.push({
        type: "message",
        role: message.role === "tool" ? "user" : message.role,
        content,
      });
    }

    for (const call of toolCalls) {
      if (call.type !== "tool_call") continue;
      input.push({
        type: "function_call",
        call_id: call.id,
        name: call.name,
        arguments: call.arguments,
      });
    }
    for (const result of toolResults) {
      if (result.type !== "tool_result") continue;
      input.push({
        type: "function_call_output",
        call_id: result.callId,
        output: partsToText(result.parts),
      });
    }
  }

  const out: MutableJson = { model: request.model, input };
  const systemText = messages
    .filter((message) => message.role === "system")
    .flatMap((message) => message.parts.filter(isTextPart))
    .map((part) => part.text)
    .join("\n\n");
  if (systemText.length > 0) out.instructions = systemText;

  if (request.tools.length > 0) {
    out.tools = request.tools.map((tool) => ({
      type: "function",
      name: tool.name,
      ...(tool.description === undefined ? {} : { description: tool.description }),
      parameters: tool.parameters ?? { type: "object", properties: {} },
      ...(tool.strict === undefined ? {} : { strict: tool.strict }),
    }));
  }
  if (request.toolChoice !== undefined) {
    out.tool_choice =
      request.toolChoice.mode === "tool"
        ? { type: "function", name: request.toolChoice.name }
        : request.toolChoice.mode;
  }
  if (request.maxOutputTokens !== undefined) out.max_output_tokens = request.maxOutputTokens;
  if (request.temperature !== undefined) out.temperature = request.temperature;
  if (request.topP !== undefined) out.top_p = request.topP;
  if (request.parallelToolCalls !== undefined) {
    out.parallel_tool_calls = request.parallelToolCalls;
  }
  if (request.metadata !== undefined) out.metadata = request.metadata;

  const effortFromFormat = asString(request.responseFormat?.reasoning_effort);
  const effortFromThinking = (() => {
    const budget = asNumber(request.thinking?.budget_tokens);
    if (request.thinking === undefined) return undefined;
    if (budget === undefined) return "medium";
    return budget >= 8192 ? "high" : budget >= 2048 ? "medium" : "low";
  })();
  const effort = effortFromThinking ?? effortFromFormat;
  if (effort !== undefined) out.reasoning = { effort };

  const format = request.responseFormat;
  if (format !== undefined) {
    const { reasoning_effort: _effort, ...rest } = format;
    if (Object.keys(rest).length > 0) out.text = { format: rest };
  }
  if (request.stream) out.stream = true;
  return out;
};

const responsesStopReasonToCanonical = (
  response: MutableJson,
  parts: ReadonlyArray<CanonicalPart>,
): CanonicalStopReason => {
  if (parts.some((part) => part.type === "tool_call")) return "tool_calls";
  const incomplete = asRecord(response.incomplete_details);
  if (asString(incomplete.reason) === "max_output_tokens") return "length";
  if (asString(incomplete.reason) === "content_filter") return "content_filter";
  if (asString(response.status) === "completed") return "stop";
  if (asString(response.status) === "incomplete") return "length";
  return "other";
};

export const decodeResponsesResponse = (body: unknown): CanonicalResponse => {
  const response = asRecord(body);
  const usage = asRecord(response.usage);
  const inputDetails = asRecord(usage.input_tokens_details);
  const outputDetails = asRecord(usage.output_tokens_details);

  const parts: CanonicalPart[] = [];
  for (const raw of asArray(response.output)) {
    const item = asRecord(raw);
    const type = asString(item.type);
    if (type === "function_call") {
      parts.push({
        type: "tool_call",
        id: asString(item.call_id) ?? asString(item.id) ?? freshId("call"),
        name: asString(item.name) ?? "",
        arguments: stringifyArguments(item.arguments),
      });
      continue;
    }
    if (type === "reasoning") {
      const summary = asArray(item.summary)
        .map((entry) => asString(asRecord(entry).text) ?? "")
        .join("");
      const encrypted = asString(item.encrypted_content);
      if (summary.length > 0 || encrypted !== undefined) {
        parts.push({ type: "reasoning", text: summary, signature: undefined, encrypted });
      }
      continue;
    }
    parts.push(...decodeResponsesContent(item.content));
  }

  return {
    id: asString(response.id) ?? freshId("resp"),
    model: asString(response.model) ?? "",
    parts,
    stopReason: responsesStopReasonToCanonical(response, parts),
    usage: usageOf({
      inputTokens: asNumber(usage.input_tokens),
      outputTokens: asNumber(usage.output_tokens),
      cacheReadTokens: asNumber(inputDetails.cached_tokens),
      reasoningTokens: asNumber(outputDetails.reasoning_tokens),
    }),
  };
};

export const encodeResponsesResponse = (response: CanonicalResponse): MutableJson => {
  const output: MutableJson[] = [];
  const reasoning = response.parts.filter((part) => part.type === "reasoning");
  const conversation = response.parts.filter(isTextPart);
  const toolCalls = response.parts.filter((part) => part.type === "tool_call");

  for (const part of reasoning) {
    if (part.type !== "reasoning") continue;
    output.push({
      type: "reasoning",
      id: freshId("rs"),
      summary: part.text.length > 0 ? [{ type: "summary_text", text: part.text }] : [],
      ...(part.encrypted === undefined ? {} : { encrypted_content: part.encrypted }),
    });
  }
  if (conversation.length > 0) {
    output.push({
      type: "message",
      id: freshId("msg"),
      status: "completed",
      role: "assistant",
      content: conversation.map((part) => ({
        type: "output_text",
        text: part.text,
        annotations: [],
      })),
    });
  }
  for (const call of toolCalls) {
    if (call.type !== "tool_call") continue;
    output.push({
      type: "function_call",
      id: freshId("fc"),
      call_id: call.id,
      name: call.name,
      arguments: call.arguments,
      status: "completed",
    });
  }

  return {
    id: response.id,
    object: "response",
    // @effect-diagnostics-next-line globalDate:off -- A wire timestamp field, not a clock the program schedules on.
    created_at: Math.floor(Date.now() / 1000),
    model: response.model,
    status: response.stopReason === "length" ? "incomplete" : "completed",
    output,
    ...(response.stopReason === "length"
      ? { incomplete_details: { reason: "max_output_tokens" } }
      : {}),
    usage: {
      input_tokens: response.usage.inputTokens,
      output_tokens: response.usage.outputTokens,
      total_tokens: response.usage.inputTokens + response.usage.outputTokens,
      ...(response.usage.cacheReadTokens === undefined
        ? {}
        : { input_tokens_details: { cached_tokens: response.usage.cacheReadTokens } }),
      ...(response.usage.reasoningTokens === undefined
        ? {}
        : { output_tokens_details: { reasoning_tokens: response.usage.reasoningTokens } }),
    },
  };
};

export const createResponsesStreamParser = (): CanonicalStreamParser => {
  const reader = createSseReader();
  let id = freshId("resp");
  let model = "";
  let started = false;
  let finished = false;
  let usage: CanonicalUsage | undefined;
  let sawToolCall = false;

  const handle = (data: string): CanonicalStreamEvent[] => {
    const parsed = parseJsonObject(data);
    if (parsed === undefined) return [];
    const type = asString(parsed.type);
    const events: CanonicalStreamEvent[] = [];

    if (type === "error" || type === "response.failed") {
      const error = asRecord(parsed.error ?? asRecord(parsed.response).error);
      finished = true;
      return [{ type: "error", message: asString(error.message) ?? "Upstream stream failed." }];
    }

    if (type === "response.created" || type === "response.in_progress") {
      const response = asRecord(parsed.response);
      id = asString(response.id) ?? id;
      model = asString(response.model) ?? model;
      if (!started) {
        started = true;
        events.push({ type: "start", id, model, usage: undefined });
      }
      return events;
    }

    if (type === "response.output_item.added") {
      const index = asNumber(parsed.output_index) ?? 0;
      const item = asRecord(parsed.item);
      const itemType = asString(item.type);
      if (itemType === "function_call") {
        sawToolCall = true;
        events.push({
          type: "tool_call_start",
          index,
          id: asString(item.call_id) ?? asString(item.id) ?? freshId("call"),
          name: asString(item.name) ?? "",
        });
      }
      return events;
    }

    if (type === "response.output_text.delta") {
      const text = asString(parsed.delta);
      if (text !== undefined) events.push({ type: "text_delta", text });
      return events;
    }

    if (
      type === "response.reasoning_summary_text.delta" ||
      type === "response.reasoning_text.delta"
    ) {
      const text = asString(parsed.delta);
      if (text !== undefined) events.push({ type: "reasoning_delta", text });
      return events;
    }

    if (type === "response.function_call_arguments.delta") {
      const index = asNumber(parsed.output_index) ?? 0;
      const delta = asString(parsed.delta);
      if (delta !== undefined) {
        events.push({ type: "tool_call_delta", index, argumentsDelta: delta });
      }
      return events;
    }

    if (type === "response.completed" || type === "response.incomplete") {
      const response = asRecord(parsed.response);
      const responseUsage = asRecord(response.usage);
      const inputDetails = asRecord(responseUsage.input_tokens_details);
      const outputDetails = asRecord(responseUsage.output_tokens_details);
      usage = usageOf({
        inputTokens: asNumber(responseUsage.input_tokens),
        outputTokens: asNumber(responseUsage.output_tokens),
        cacheReadTokens: asNumber(inputDetails.cached_tokens),
        reasoningTokens: asNumber(outputDetails.reasoning_tokens),
      });
      finished = true;
      events.push({
        type: "finish",
        stopReason: responsesStopReasonToCanonical(
          response,
          sawToolCall ? [{ type: "tool_call", id: "", name: "", arguments: "" }] : [],
        ),
        usage,
      });
      return events;
    }

    return events;
  };

  return {
    feed: (chunk) => reader.feed(chunk).flatMap((frame) => handle(frame.data)),
    end: () => {
      const events = reader.end().flatMap((frame) => handle(frame.data));
      if (finished) return events;
      return [...events, { type: "finish", stopReason: "other", usage }];
    },
  };
};

export const createResponsesStreamSerializer = (input: {
  readonly model: string;
}): CanonicalStreamSerializer => {
  let id = freshId("resp");
  let model = input.model;
  let sequence = 0;
  let outputIndex = -1;
  let messageItemId: string | undefined;
  let textOpen = false;
  let finished = false;
  const toolItems = new Map<
    number,
    { itemId: string; outputIndex: number; name: string; args: string; callId: string }
  >();
  const reasoningItems = new Map<number, { itemId: string; outputIndex: number; text: string }>();

  const frame = (type: string, payload: MutableJson): string => {
    sequence += 1;
    return sseFrame(JSON.stringify({ type, sequence_number: sequence, ...payload }), type);
  };

  const responseEnvelope = (status: string, output: MutableJson[]): MutableJson => ({
    id,
    object: "response",
    // @effect-diagnostics-next-line globalDate:off -- A wire timestamp field, not a clock the program schedules on.
    created_at: Math.floor(Date.now() / 1000),
    model,
    status,
    output,
  });

  const closeText = (frames: string[]): void => {
    if (!textOpen || messageItemId === undefined) return;
    textOpen = false;
    frames.push(
      frame("response.output_text.done", {
        item_id: messageItemId,
        output_index: outputIndex,
        content_index: 0,
        text: "",
      }),
    );
    frames.push(
      frame("response.content_part.done", {
        item_id: messageItemId,
        output_index: outputIndex,
        content_index: 0,
        part: { type: "output_text", text: "", annotations: [] },
      }),
    );
    frames.push(
      frame("response.output_item.done", {
        output_index: outputIndex,
        item: {
          type: "message",
          id: messageItemId,
          status: "completed",
          role: "assistant",
          content: [{ type: "output_text", text: "", annotations: [] }],
        },
      }),
    );
  };

  const finish = (
    frames: string[],
    stopReason: CanonicalStopReason,
    usage: CanonicalUsage | undefined,
  ): void => {
    if (finished) return;
    finished = true;
    closeText(frames);
    for (const item of toolItems.values()) {
      frames.push(
        frame("response.function_call_arguments.done", {
          item_id: item.itemId,
          output_index: item.outputIndex,
          arguments: item.args,
        }),
      );
      frames.push(
        frame("response.output_item.done", {
          output_index: item.outputIndex,
          item: {
            type: "function_call",
            id: item.itemId,
            call_id: item.callId,
            name: item.name,
            arguments: item.args,
            status: "completed",
          },
        }),
      );
    }
    const output: MutableJson[] = [];
    for (const item of reasoningItems.values()) {
      output.push({
        type: "reasoning",
        id: item.itemId,
        summary: item.text.length > 0 ? [{ type: "summary_text", text: item.text }] : [],
      });
    }
    if (messageItemId !== undefined) {
      output.push({
        type: "message",
        id: messageItemId,
        status: "completed",
        role: "assistant",
        content: [{ type: "output_text", text: "", annotations: [] }],
      });
    }
    for (const item of toolItems.values()) {
      output.push({
        type: "function_call",
        id: item.itemId,
        call_id: item.callId,
        name: item.name,
        arguments: item.args,
        status: "completed",
      });
    }
    frames.push(
      frame("response.completed", {
        response: {
          ...responseEnvelope(stopReason === "length" ? "incomplete" : "completed", output),
          usage: {
            input_tokens: usage?.inputTokens ?? 0,
            output_tokens: usage?.outputTokens ?? 0,
            total_tokens: (usage?.inputTokens ?? 0) + (usage?.outputTokens ?? 0),
          },
        },
      }),
    );
  };

  return {
    push: (event) => {
      const frames: string[] = [];
      switch (event.type) {
        case "start": {
          id = event.id.length > 0 ? event.id : id;
          if (event.model.length > 0) model = event.model;
          frames.push(frame("response.created", { response: responseEnvelope("in_progress", []) }));
          frames.push(
            frame("response.in_progress", { response: responseEnvelope("in_progress", []) }),
          );
          break;
        }
        case "text_delta": {
          if (!textOpen) {
            closeText(frames);
            outputIndex += 1;
            messageItemId = freshId("msg");
            textOpen = true;
            frames.push(
              frame("response.output_item.added", {
                output_index: outputIndex,
                item: {
                  type: "message",
                  id: messageItemId,
                  status: "in_progress",
                  role: "assistant",
                  content: [],
                },
              }),
            );
            frames.push(
              frame("response.content_part.added", {
                item_id: messageItemId,
                output_index: outputIndex,
                content_index: 0,
                part: { type: "output_text", text: "", annotations: [] },
              }),
            );
          }
          frames.push(
            frame("response.output_text.delta", {
              item_id: messageItemId,
              output_index: outputIndex,
              content_index: 0,
              delta: event.text,
            }),
          );
          break;
        }
        case "reasoning_delta": {
          let item = reasoningItems.get(0);
          if (item === undefined) {
            closeText(frames);
            outputIndex += 1;
            item = { itemId: freshId("rs"), outputIndex, text: "" };
            reasoningItems.set(0, item);
            frames.push(
              frame("response.output_item.added", {
                output_index: outputIndex,
                item: { type: "reasoning", id: item.itemId, summary: [] },
              }),
            );
          }
          item.text += event.text;
          frames.push(
            frame("response.reasoning_summary_text.delta", {
              item_id: item.itemId,
              output_index: item.outputIndex,
              summary_index: 0,
              delta: event.text,
            }),
          );
          break;
        }
        case "tool_call_start": {
          closeText(frames);
          outputIndex += 1;
          const itemId = freshId("fc");
          toolItems.set(event.index, {
            itemId,
            outputIndex,
            name: event.name,
            args: "",
            callId: event.id,
          });
          frames.push(
            frame("response.output_item.added", {
              output_index: outputIndex,
              item: {
                type: "function_call",
                id: itemId,
                call_id: event.id,
                name: event.name,
                arguments: "",
                status: "in_progress",
              },
            }),
          );
          break;
        }
        case "tool_call_delta": {
          const item = toolItems.get(event.index);
          if (item === undefined) break;
          item.args += event.argumentsDelta;
          frames.push(
            frame("response.function_call_arguments.delta", {
              item_id: item.itemId,
              output_index: item.outputIndex,
              delta: event.argumentsDelta,
            }),
          );
          break;
        }
        case "finish":
          finish(frames, event.stopReason, event.usage);
          break;
        case "error":
          frames.push(
            frame("error", {
              code: "upstream_error",
              message: event.message,
              param: null,
            }),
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
