/**
 * The neutral shapes every wire protocol is translated through. Routing is a 4x4 matrix, so each
 * protocol gets one decoder into this shape and one encoder out of it instead of sixteen pairs.
 */

export type MutableJson = Record<string, unknown>;

export const asRecord = (value: unknown): MutableJson =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as MutableJson)
    : {};

export const asArray = (value: unknown): ReadonlyArray<unknown> =>
  Array.isArray(value) ? value : [];

export const asString = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined;

export const asNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

export const asBoolean = (value: unknown): boolean | undefined =>
  typeof value === "boolean" ? value : undefined;

/** A JSON object, or undefined when the text is not one. `undefined` and empty text decode to `{}`. */
export const parseJsonObject = (text: string | undefined): MutableJson | undefined => {
  if (text === undefined || text.trim().length === 0) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as MutableJson)
      : undefined;
  } catch {
    return undefined;
  }
};

/** Tool arguments travel as text on every wire, so objects are stringified once here. */
export const stringifyArguments = (value: unknown): string => {
  if (typeof value === "string") return value;
  if (value === undefined || value === null) return "{}";
  try {
    return JSON.stringify(value) ?? "{}";
  } catch {
    return "{}";
  }
};

let idCounter = 0;

/** Ids only have to be unique within one process, so a counter keeps them short and readable. */
export const freshId = (prefix: string): string => {
  idCounter += 1;
  return `${prefix}_${idCounter.toString(36)}`;
};

const DATA_URL = /^data:([^;,]+)?(;base64)?,([\s\S]*)$/;

export const parseDataUrl = (
  url: string,
): { readonly mediaType: string | undefined; readonly data: string } | undefined => {
  const match = DATA_URL.exec(url);
  if (match === null) return undefined;
  return { mediaType: match[1], data: match[3] ?? "" };
};

export const toDataUrl = (mediaType: string | undefined, data: string): string =>
  `data:${mediaType ?? "application/octet-stream"};base64,${data}`;

export interface CanonicalTextPart {
  readonly type: "text";
  readonly text: string;
}

export interface CanonicalImagePart {
  readonly type: "image";
  /** base64 payload with no `data:` prefix; undefined when the image is addressed by URL. */
  readonly data: string | undefined;
  readonly mediaType: string | undefined;
  readonly url: string | undefined;
}

export interface CanonicalReasoningPart {
  readonly type: "reasoning";
  readonly text: string;
  /** Anthropic's thinking signature, replayed verbatim so the upstream accepts the turn. */
  readonly signature: string | undefined;
  /** OpenAI Responses' `encrypted_content`, replayed verbatim for the same reason. */
  readonly encrypted: string | undefined;
}

export interface CanonicalToolCallPart {
  readonly type: "tool_call";
  readonly id: string;
  readonly name: string;
  /** JSON text: every protocol carries arguments as text, and none of them agrees on an object. */
  readonly arguments: string;
}

export interface CanonicalToolResultPart {
  readonly type: "tool_result";
  readonly callId: string;
  readonly parts: ReadonlyArray<CanonicalTextPart | CanonicalImagePart>;
  readonly isError: boolean;
}

export type CanonicalPart =
  | CanonicalTextPart
  | CanonicalImagePart
  | CanonicalReasoningPart
  | CanonicalToolCallPart
  | CanonicalToolResultPart;

export type CanonicalRole = "system" | "user" | "assistant" | "tool";

export interface CanonicalMessage {
  readonly role: CanonicalRole;
  readonly parts: ReadonlyArray<CanonicalPart>;
}

export interface CanonicalTool {
  readonly name: string;
  readonly description: string | undefined;
  /** JSON Schema for the tool's input. */
  readonly parameters: MutableJson | undefined;
  readonly strict: boolean | undefined;
}

export type CanonicalToolChoice =
  | { readonly mode: "auto" }
  | { readonly mode: "none" }
  | { readonly mode: "required" }
  | { readonly mode: "tool"; readonly name: string };

export interface CanonicalRequest {
  readonly model: string;
  readonly messages: ReadonlyArray<CanonicalMessage>;
  readonly tools: ReadonlyArray<CanonicalTool>;
  readonly toolChoice: CanonicalToolChoice | undefined;
  readonly maxOutputTokens: number | undefined;
  readonly temperature: number | undefined;
  readonly topP: number | undefined;
  readonly topK: number | undefined;
  readonly stopSequences: ReadonlyArray<string>;
  readonly stream: boolean;
  /** Anthropic's `{ type: "enabled", budget_tokens }`, mapped to each target's effort control. */
  readonly thinking: MutableJson | undefined;
  /** OpenAI's `response_format` shape, which the other protocols map onto their own field. */
  readonly responseFormat: MutableJson | undefined;
  readonly parallelToolCalls: boolean | undefined;
  readonly metadata: MutableJson | undefined;
}

export type CanonicalStopReason = "stop" | "length" | "tool_calls" | "content_filter" | "other";

export interface CanonicalUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number | undefined;
  readonly cacheWriteTokens: number | undefined;
  readonly reasoningTokens: number | undefined;
}

export interface CanonicalResponse {
  readonly id: string;
  readonly model: string;
  readonly parts: ReadonlyArray<CanonicalPart>;
  readonly stopReason: CanonicalStopReason;
  readonly usage: CanonicalUsage;
}

export type CanonicalStreamEvent =
  | {
      readonly type: "start";
      readonly id: string;
      readonly model: string;
      readonly usage: CanonicalUsage | undefined;
    }
  | { readonly type: "text_delta"; readonly text: string }
  | { readonly type: "reasoning_delta"; readonly text: string }
  | {
      readonly type: "tool_call_start";
      readonly index: number;
      readonly id: string;
      readonly name: string;
    }
  | { readonly type: "tool_call_delta"; readonly index: number; readonly argumentsDelta: string }
  | {
      readonly type: "finish";
      readonly stopReason: CanonicalStopReason;
      readonly usage: CanonicalUsage | undefined;
    }
  | { readonly type: "error"; readonly message: string };

export interface CanonicalStreamParser {
  /** Events decoded from the bytes received so far. Partial frames are buffered until complete. */
  readonly feed: (chunk: string) => ReadonlyArray<CanonicalStreamEvent>;
  /** Events still owed once the upstream closes, so a truncated stream still finishes cleanly. */
  readonly end: () => ReadonlyArray<CanonicalStreamEvent>;
}

export interface CanonicalStreamSerializer {
  /** SSE frames to write for one event. Empty while the event only advances internal state. */
  readonly push: (event: CanonicalStreamEvent) => ReadonlyArray<string>;
  /** Trailing frames that close the stream when the upstream ended without a finish event. */
  readonly end: () => ReadonlyArray<string>;
}

export const textPart = (text: string): CanonicalTextPart => ({ type: "text", text });

export const imagePart = (input: {
  readonly data?: string | undefined;
  readonly mediaType?: string | undefined;
  readonly url?: string | undefined;
}): CanonicalImagePart => ({
  type: "image",
  data: input.data,
  mediaType: input.mediaType,
  url: input.url,
});

export const isTextPart = (part: CanonicalPart): part is CanonicalTextPart => part.type === "text";

export const isImagePart = (part: CanonicalPart): part is CanonicalImagePart =>
  part.type === "image";

export const isReasoningPart = (part: CanonicalPart): part is CanonicalReasoningPart =>
  part.type === "reasoning";

export const isToolCallPart = (part: CanonicalPart): part is CanonicalToolCallPart =>
  part.type === "tool_call";

export const isToolResultPart = (part: CanonicalPart): part is CanonicalToolResultPart =>
  part.type === "tool_result";

/** The plain text of a part list, used wherever a protocol only accepts a string. */
export const partsToText = (parts: ReadonlyArray<CanonicalPart>): string =>
  parts
    .map((part) => {
      switch (part.type) {
        case "text":
          return part.text;
        case "reasoning":
          return part.text;
        case "tool_result":
          return partsToText(part.parts);
        default:
          return "";
      }
    })
    .join("");

export const usageOf = (input: {
  readonly inputTokens?: number | undefined;
  readonly outputTokens?: number | undefined;
  readonly cacheReadTokens?: number | undefined;
  readonly cacheWriteTokens?: number | undefined;
  readonly reasoningTokens?: number | undefined;
}): CanonicalUsage => ({
  inputTokens: input.inputTokens ?? 0,
  outputTokens: input.outputTokens ?? 0,
  cacheReadTokens: input.cacheReadTokens,
  cacheWriteTokens: input.cacheWriteTokens,
  reasoningTokens: input.reasoningTokens,
});

/**
 * Makes a message list safe to encode on any protocol. Every upstream rejects a tool result that
 * answers a call it never saw, so an orphan result degrades to a text part that keeps the output
 * visible instead of failing the whole request with a 400 the caller cannot act on.
 */
export const normalizeMessages = (
  messages: ReadonlyArray<CanonicalMessage>,
): ReadonlyArray<CanonicalMessage> => {
  const seenCallIds = new Set<string>();
  const out: CanonicalMessage[] = [];
  for (const message of messages) {
    const parts: CanonicalPart[] = [];
    for (const part of message.parts) {
      if (part.type === "tool_call") {
        const id = part.id.length > 0 ? part.id : freshId("call");
        seenCallIds.add(id);
        parts.push({ ...part, id });
        continue;
      }
      if (part.type === "tool_result") {
        if (part.callId.length > 0 && seenCallIds.has(part.callId)) {
          parts.push(part);
          continue;
        }
        const label = part.callId.length > 0 ? part.callId : "unknown";
        parts.push(textPart(`[tool result for call ${label}]\n${partsToText(part.parts)}`));
        continue;
      }
      parts.push(part);
    }
    out.push({ role: message.role, parts });
  }
  return out;
};

/** Tool name by call id, for the protocols that match a result to a call by name (Gemini). */
export const toolCallNames = (messages: ReadonlyArray<CanonicalMessage>): Map<string, string> => {
  const names = new Map<string, string>();
  for (const message of messages) {
    for (const part of message.parts) {
      if (part.type === "tool_call") names.set(part.id, part.name);
    }
  }
  return names;
};

/** Anthropic's thinking budget, expressed as the effort levels the other protocols use. */
export const thinkingEffort = (thinking: MutableJson | undefined): string | undefined => {
  if (thinking === undefined) return undefined;
  const budget = asNumber(thinking.budget_tokens);
  if (budget === undefined) return "medium";
  if (budget >= 8192) return "high";
  if (budget >= 2048) return "medium";
  return "low";
};

/** The thinking budget to send upstream, taken from an effort level when only that was given. */
export const thinkingBudget = (effort: string | undefined): number | undefined => {
  switch (effort) {
    case "high":
      return 16384;
    case "medium":
      return 4096;
    case "low":
      return 1024;
    default:
      return undefined;
  }
};
