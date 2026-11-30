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
  parseJsonObject,
  partsToText,
  stringifyArguments,
  textPart,
  thinkingBudget,
  toolCallNames,
  usageOf,
} from "./ir.ts";
import { createSseReader } from "./sse.ts";

const decodeGeminiPart = (raw: unknown): CanonicalPart | undefined => {
  const part = asRecord(raw);
  if (asString(part.text) !== undefined) return textPart(asString(part.text) ?? "");
  if (part.inlineData !== undefined || part.inline_data !== undefined) {
    const inline = asRecord(part.inlineData ?? part.inline_data);
    return imagePart({
      data: asString(inline.data),
      mediaType: asString(inline.mimeType) ?? asString(inline.mime_type),
    });
  }
  if (part.fileData !== undefined || part.file_data !== undefined) {
    const file = asRecord(part.fileData ?? part.file_data);
    return imagePart({
      url: asString(file.fileUri) ?? asString(file.file_uri),
      mediaType: asString(file.mimeType) ?? asString(file.mime_type),
    });
  }
  if (part.functionCall !== undefined || part.function_call !== undefined) {
    const call = asRecord(part.functionCall ?? part.function_call);
    return {
      type: "tool_call",
      // Gemini has no call id; the function name is what a result is matched back on.
      id: asString(call.id) ?? asString(call.name) ?? "",
      name: asString(call.name) ?? "",
      arguments: stringifyArguments(call.args),
    };
  }
  if (part.functionResponse !== undefined || part.function_response !== undefined) {
    const response = asRecord(part.functionResponse ?? part.function_response);
    const name = asString(response.name) ?? "";
    return {
      type: "tool_result",
      callId: asString(response.id) ?? name,
      parts: [textPart(stringifyArguments(response.response))],
      isError: false,
    };
  }
  // A part holding only `thought: true` is reasoning with no text to carry.
  if (asBoolean(part.thought) === true) {
    return { type: "reasoning", text: "", signature: undefined, encrypted: undefined };
  }
  return undefined;
};

const decodeGeminiContent = (raw: unknown): CanonicalMessage | undefined => {
  const content = asRecord(raw);
  const parts = asArray(content.parts)
    .map(decodeGeminiPart)
    .filter((part): part is CanonicalPart => part !== undefined);
  if (parts.length === 0) return undefined;
  const role = asString(content.role);
  if (parts.some((part) => part.type === "tool_result")) {
    return { role: "tool", parts };
  }
  return { role: role === "model" ? "assistant" : "user", parts };
};

const decodeGeminiToolChoice = (raw: unknown): CanonicalToolChoice | undefined => {
  const config = asRecord(raw);
  const mode = asString(config.mode);
  const allowed = asArray(config.allowedFunctionNames)
    .map(asString)
    .filter((value): value is string => value !== undefined);
  switch (mode) {
    case "AUTO":
      return { mode: "auto" };
    case "NONE":
      return { mode: "none" };
    case "ANY":
      return allowed.length === 1 && allowed[0] !== undefined
        ? { mode: "tool", name: allowed[0] }
        : { mode: "required" };
    default:
      return undefined;
  }
};

export const decodeGeminiRequest = (body: unknown, modelFromPath: string): CanonicalRequest => {
  const request = asRecord(body);
  const messages: CanonicalMessage[] = [];

  const system = asRecord(request.systemInstruction ?? request.system_instruction);
  const systemParts = asArray(system.parts)
    .map(decodeGeminiPart)
    .filter((part): part is CanonicalPart => part !== undefined)
    .filter(isTextPart);
  if (systemParts.length > 0) messages.push({ role: "system", parts: systemParts });

  for (const entry of asArray(request.contents)) {
    const message = decodeGeminiContent(entry);
    if (message !== undefined) messages.push(message);
  }

  const tools: CanonicalTool[] = [];
  for (const raw of asArray(request.tools)) {
    const tool = asRecord(raw);
    for (const declaration of asArray(tool.functionDeclarations ?? tool.function_declarations)) {
      const fn = asRecord(declaration);
      tools.push({
        name: asString(fn.name) ?? "",
        description: asString(fn.description),
        parameters: fn.parameters === undefined ? undefined : asRecord(fn.parameters),
        strict: undefined,
      });
    }
  }

  const generationConfig = asRecord(request.generationConfig ?? request.generation_config);
  const thinkingConfig = asRecord(
    generationConfig.thinkingConfig ?? generationConfig.thinking_config,
  );

  return {
    model: modelFromPath.length > 0 ? modelFromPath : (asString(request.model) ?? ""),
    messages,
    tools,
    toolChoice: decodeGeminiToolChoice(request.toolConfig ?? request.tool_config),
    maxOutputTokens:
      asNumber(generationConfig.maxOutputTokens) ?? asNumber(generationConfig.max_output_tokens),
    temperature: asNumber(generationConfig.temperature),
    topP: asNumber(generationConfig.topP) ?? asNumber(generationConfig.top_p),
    topK: asNumber(generationConfig.topK) ?? asNumber(generationConfig.top_k),
    stopSequences: asArray(generationConfig.stopSequences ?? generationConfig.stop_sequences)
      .map(asString)
      .filter((value): value is string => value !== undefined),
    stream: false,
    thinking:
      thinkingConfig.thinkingBudget === undefined && thinkingConfig.thinking_budget === undefined
        ? undefined
        : {
            type: "enabled",
            budget_tokens:
              asNumber(thinkingConfig.thinkingBudget) ?? asNumber(thinkingConfig.thinking_budget),
          },
    responseFormat:
      generationConfig.responseMimeType === undefined &&
      generationConfig.response_mime_type === undefined &&
      generationConfig.responseSchema === undefined &&
      generationConfig.response_schema === undefined
        ? undefined
        : {
            ...(generationConfig.responseMimeType === undefined &&
            generationConfig.response_mime_type === undefined
              ? {}
              : {
                  type: "json_object",
                  _gemini_mime:
                    asString(generationConfig.responseMimeType) ??
                    asString(generationConfig.response_mime_type),
                }),
            ...(generationConfig.responseSchema === undefined &&
            generationConfig.response_schema === undefined
              ? {}
              : {
                  _gemini_schema: asRecord(
                    generationConfig.responseSchema ?? generationConfig.response_schema,
                  ),
                }),
          },
    parallelToolCalls: undefined,
    metadata: undefined,
  };
};

const encodeGeminiPart = (
  part: CanonicalPart,
  names: Map<string, string>,
): MutableJson | undefined => {
  switch (part.type) {
    case "text":
      return { text: part.text };
    case "reasoning":
      return part.text.length > 0 ? { text: part.text, thought: true } : undefined;
    case "image":
      if (part.data !== undefined) {
        return {
          inlineData: {
            mimeType: part.mediaType ?? "image/png",
            data: part.data,
          },
        };
      }
      if (part.url !== undefined) {
        return { fileData: { mimeType: part.mediaType ?? "image/png", fileUri: part.url } };
      }
      return undefined;
    case "tool_call":
      return {
        functionCall: {
          name: part.name,
          args: parseJsonObject(part.arguments) ?? {},
        },
      };
    case "tool_result": {
      const name = names.get(part.callId) ?? part.callId;
      return {
        functionResponse: {
          name: name.length > 0 ? name : "tool",
          response: { output: partsToText(part.parts) },
        },
      };
    }
  }
};

export const encodeGeminiRequest = (request: CanonicalRequest): MutableJson => {
  const messages = normalizeMessages(request.messages);
  const names = toolCallNames(messages);
  const out: MutableJson = {};

  const systemParts = messages
    .filter((message) => message.role === "system")
    .flatMap((message) => message.parts.filter(isTextPart));
  if (systemParts.length > 0) {
    out.systemInstruction = {
      parts: systemParts.map((part) => ({ text: part.text })),
    };
  }

  const contents: MutableJson[] = [];
  for (const message of messages) {
    if (message.role === "system") continue;
    const parts = message.parts
      .map((part) => encodeGeminiPart(part, names))
      .filter((part): part is MutableJson => part !== undefined);
    if (parts.length === 0) continue;
    contents.push({
      role: message.role === "assistant" ? "model" : "user",
      parts,
    });
  }
  out.contents = contents;

  if (request.tools.length > 0) {
    out.tools = [
      {
        functionDeclarations: request.tools.map((tool) => ({
          name: tool.name,
          ...(tool.description === undefined ? {} : { description: tool.description }),
          parameters: tool.parameters ?? { type: "object", properties: {} },
        })),
      },
    ];
  }
  if (request.toolChoice !== undefined) {
    const choice = request.toolChoice;
    out.toolConfig = {
      functionCallingConfig:
        choice.mode === "tool"
          ? { mode: "ANY", allowedFunctionNames: [choice.name] }
          : {
              mode: choice.mode === "required" ? "ANY" : choice.mode === "none" ? "NONE" : "AUTO",
            },
    };
  }

  const generationConfig: MutableJson = {};
  if (request.maxOutputTokens !== undefined) {
    generationConfig.maxOutputTokens = request.maxOutputTokens;
  }
  if (request.temperature !== undefined) generationConfig.temperature = request.temperature;
  if (request.topP !== undefined) generationConfig.topP = request.topP;
  if (request.topK !== undefined) generationConfig.topK = request.topK;
  if (request.stopSequences.length > 0) {
    generationConfig.stopSequences = [...request.stopSequences];
  }
  if (request.thinking !== undefined) {
    const budget = asNumber(request.thinking.budget_tokens) ?? thinkingBudget("medium");
    generationConfig.thinkingConfig = {
      includeThoughts: true,
      ...(budget === undefined ? {} : { thinkingBudget: budget }),
    };
  }
  if (request.responseFormat !== undefined) {
    const mime = asString(request.responseFormat._gemini_mime);
    const schema = request.responseFormat._gemini_schema;
    const type = asString(request.responseFormat.type);
    if (mime !== undefined || type === "json_object" || type === "json_schema") {
      generationConfig.responseMimeType = mime ?? "application/json";
    }
    if (schema !== undefined) {
      generationConfig.responseSchema = schema;
    } else if (type === "json_schema") {
      const jsonSchema = asRecord(request.responseFormat.json_schema);
      if (jsonSchema.schema !== undefined) {
        generationConfig.responseSchema = asRecord(jsonSchema.schema);
      }
    }
  }
  if (Object.keys(generationConfig).length > 0) out.generationConfig = generationConfig;
  return out;
};

const geminiFinishReasonToCanonical = (
  reason: string | undefined,
  parts: ReadonlyArray<CanonicalPart>,
): CanonicalStopReason => {
  if (parts.some((part) => part.type === "tool_call")) return "tool_calls";
  switch (reason) {
    case "MAX_TOKENS":
      return "length";
    case "SAFETY":
    case "RECITATION":
    case "BLOCKLIST":
    case "PROHIBITED_CONTENT":
    case "SPII":
      return "content_filter";
    case "STOP":
      return "stop";
    default:
      return "other";
  }
};

export const decodeGeminiResponse = (body: unknown): CanonicalResponse => {
  const response = asRecord(body);
  const candidate = asRecord(asArray(response.candidates)[0]);
  const content = asRecord(candidate.content);
  const usage = asRecord(response.usageMetadata ?? response.usage_metadata);

  const parts = asArray(content.parts)
    .map(decodeGeminiPart)
    .filter((part): part is CanonicalPart => part !== undefined);

  return {
    id: freshId("gemini"),
    model: asString(response.modelVersion) ?? asString(response.model_version) ?? "",
    parts,
    stopReason: geminiFinishReasonToCanonical(asString(candidate.finishReason), parts),
    usage: usageOf({
      inputTokens: asNumber(usage.promptTokenCount) ?? asNumber(usage.prompt_token_count),
      outputTokens: asNumber(usage.candidatesTokenCount) ?? asNumber(usage.candidates_token_count),
      cacheReadTokens:
        asNumber(usage.cachedContentTokenCount) ?? asNumber(usage.cached_content_token_count),
      reasoningTokens: asNumber(usage.thoughtsTokenCount) ?? asNumber(usage.thoughts_token_count),
    }),
  };
};

export const encodeGeminiResponse = (response: CanonicalResponse): MutableJson => {
  const names = new Map<string, string>();
  for (const part of response.parts) {
    if (part.type === "tool_call") names.set(part.id, part.name);
  }
  const parts = response.parts
    .map((part) => encodeGeminiPart(part, names))
    .filter((part): part is MutableJson => part !== undefined);

  const finishReason = (() => {
    switch (response.stopReason) {
      case "length":
        return "MAX_TOKENS";
      case "content_filter":
        return "SAFETY";
      case "tool_calls":
      case "stop":
        return "STOP";
      default:
        return "STOP";
    }
  })();

  return {
    candidates: [
      {
        content: { role: "model", parts: parts.length > 0 ? parts : [{ text: "" }] },
        finishReason,
        index: 0,
      },
    ],
    usageMetadata: {
      promptTokenCount: response.usage.inputTokens,
      candidatesTokenCount: response.usage.outputTokens,
      totalTokenCount: response.usage.inputTokens + response.usage.outputTokens,
      ...(response.usage.cacheReadTokens === undefined
        ? {}
        : { cachedContentTokenCount: response.usage.cacheReadTokens }),
      ...(response.usage.reasoningTokens === undefined
        ? {}
        : { thoughtsTokenCount: response.usage.reasoningTokens }),
    },
  };
};

const parseGeminiStreamFrame = (data: string): MutableJson | undefined => {
  const parsed = parseJsonObject(data);
  if (parsed === undefined) return undefined;
  // Vertex and some gateways wrap the chunk as { response: {...} }.
  return parsed.response === undefined ? parsed : asRecord(parsed.response);
};

const geminiUsageOf = (chunk: MutableJson): CanonicalUsage => {
  const usage = asRecord(chunk.usageMetadata ?? chunk.usage_metadata);
  return usageOf({
    inputTokens: asNumber(usage.promptTokenCount) ?? asNumber(usage.prompt_token_count),
    outputTokens: asNumber(usage.candidatesTokenCount) ?? asNumber(usage.candidates_token_count),
    cacheReadTokens:
      asNumber(usage.cachedContentTokenCount) ?? asNumber(usage.cached_content_token_count),
    reasoningTokens: asNumber(usage.thoughtsTokenCount) ?? asNumber(usage.thoughts_token_count),
  });
};

export const createGeminiStreamParser = (): CanonicalStreamParser => {
  const reader = createSseReader();
  let id = freshId("gemini");
  let model = "";
  let started = false;
  let finished = false;
  let usage: CanonicalUsage | undefined;
  let toolIndex = 0;
  /** Gemini sends a call and the finish reason in separate chunks, so this has to be sticky. */
  let sawToolCall = false;

  const handle = (data: string): CanonicalStreamEvent[] => {
    const chunk = parseGeminiStreamFrame(data);
    if (chunk === undefined) return [];
    const events: CanonicalStreamEvent[] = [];

    if (asRecord(chunk.error).message !== undefined) {
      finished = true;
      return [
        {
          type: "error",
          message: asString(asRecord(chunk.error).message) ?? "Upstream stream failed.",
        },
      ];
    }

    const chunkModel = asString(chunk.modelVersion) ?? asString(chunk.model_version);
    if (!started) {
      started = true;
      model = chunkModel ?? model;
      events.push({ type: "start", id, model, usage: undefined });
    }

    const candidate = asRecord(asArray(chunk.candidates)[0]);
    const content = asRecord(candidate.content);
    for (const raw of asArray(content.parts)) {
      const part = asRecord(raw);
      const call = asRecord(part.functionCall ?? part.function_call);
      if (Object.keys(call).length > 0) {
        sawToolCall = true;
        const index = toolIndex;
        toolIndex += 1;
        const name = asString(call.name) ?? "";
        const callId = asString(call.id) ?? (name.length > 0 ? name : freshId("call"));
        events.push({ type: "tool_call_start", index, id: callId, name });
        events.push({
          type: "tool_call_delta",
          index,
          argumentsDelta: stringifyArguments(call.args),
        });
        continue;
      }
      const text = asString(part.text);
      if (text === undefined) continue;
      if (asBoolean(part.thought) === true) {
        events.push({ type: "reasoning_delta", text });
      } else {
        events.push({ type: "text_delta", text });
      }
    }

    if (chunk.usageMetadata !== undefined || chunk.usage_metadata !== undefined) {
      usage = geminiUsageOf(chunk);
    }

    const finishReason = asString(candidate.finishReason) ?? asString(candidate.finish_reason);
    if (finishReason !== undefined && !finished) {
      finished = true;
      events.push({
        type: "finish",
        stopReason: geminiFinishReasonToCanonical(
          finishReason,
          sawToolCall ? [{ type: "tool_call", id: "", name: "", arguments: "" }] : [],
        ),
        usage,
      });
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

export const createGeminiStreamSerializer = (_input: {
  readonly model: string;
}): CanonicalStreamSerializer => {
  let finished = false;
  /** Gemini sends a whole function call in one chunk, so arguments are buffered until the call ends. */
  const pendingTools = new Map<number, { id: string; name: string; args: string }>();

  const chunk = (candidates: MutableJson[], usage: CanonicalUsage | undefined): string =>
    `data: ${JSON.stringify({
      candidates,
      ...(usage === undefined
        ? {}
        : {
            usageMetadata: {
              promptTokenCount: usage.inputTokens,
              candidatesTokenCount: usage.outputTokens,
              totalTokenCount: usage.inputTokens + usage.outputTokens,
            },
          }),
    })}\n\n`;

  const flushTools = (frames: string[]): void => {
    if (pendingTools.size === 0) return;
    const parts = [...pendingTools.values()].map((tool) => ({
      functionCall: {
        name: tool.name,
        args: parseJsonObject(tool.args) ?? {},
      },
    }));
    pendingTools.clear();
    frames.push(chunk([{ content: { role: "model", parts }, index: 0 }], undefined));
  };

  const finish = (
    frames: string[],
    stopReason: CanonicalStopReason,
    usage: CanonicalUsage | undefined,
  ): void => {
    if (finished) return;
    finished = true;
    flushTools(frames);
    const reason =
      stopReason === "length" ? "MAX_TOKENS" : stopReason === "content_filter" ? "SAFETY" : "STOP";
    frames.push(
      chunk([{ content: { role: "model", parts: [] }, finishReason: reason, index: 0 }], usage),
    );
  };

  return {
    push: (event) => {
      const frames: string[] = [];
      switch (event.type) {
        case "start":
          break;
        case "text_delta":
          frames.push(
            chunk(
              [{ content: { role: "model", parts: [{ text: event.text }] }, index: 0 }],
              undefined,
            ),
          );
          break;
        case "reasoning_delta":
          frames.push(
            chunk(
              [
                {
                  content: { role: "model", parts: [{ text: event.text, thought: true }] },
                  index: 0,
                },
              ],
              undefined,
            ),
          );
          break;
        case "tool_call_start":
          pendingTools.set(event.index, { id: event.id, name: event.name, args: "" });
          break;
        case "tool_call_delta": {
          const tool = pendingTools.get(event.index);
          if (tool !== undefined) tool.args += event.argumentsDelta;
          break;
        }
        case "finish":
          finish(frames, event.stopReason, event.usage);
          break;
        case "error":
          frames.push(`data: ${JSON.stringify({ error: { message: event.message } })}\n\n`);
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
