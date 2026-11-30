import type { ChannelProtocol } from "@t3tools/contracts";

import {
  createAnthropicStreamParser,
  createAnthropicStreamSerializer,
  decodeAnthropicRequest,
  decodeAnthropicResponse,
  encodeAnthropicRequest,
  encodeAnthropicResponse,
} from "./protocol/anthropic.ts";
import {
  createGeminiStreamParser,
  createGeminiStreamSerializer,
  decodeGeminiRequest,
  decodeGeminiResponse,
  encodeGeminiRequest,
  encodeGeminiResponse,
} from "./protocol/gemini.ts";
import type {
  CanonicalRequest,
  CanonicalResponse,
  CanonicalStreamParser,
  CanonicalStreamSerializer,
  MutableJson,
} from "./protocol/ir.ts";
import {
  createChatStreamParser,
  createChatStreamSerializer,
  decodeChatRequest,
  decodeChatResponse,
  encodeChatRequest,
  encodeChatResponse,
} from "./protocol/openaiChat.ts";
import {
  createResponsesStreamParser,
  createResponsesStreamSerializer,
  decodeResponsesRequest,
  decodeResponsesResponse,
  encodeResponsesRequest,
  encodeResponsesResponse,
} from "./protocol/openaiResponses.ts";

/**
 * The wire shapes routing translates between. Every pair is supported in both directions: a request
 * decodes into the canonical shape and re-encodes into the channel's protocol, and the response
 * takes the same two steps in reverse.
 */
export type WireProtocol = ChannelProtocol;

export interface UpstreamRequest {
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body: MutableJson;
}

/** Whether a request must be translated at all, which decides whether it needs a body rewrite. */
export const needsTranslation = (inbound: WireProtocol, upstream: WireProtocol): boolean =>
  inbound !== upstream;

export const decodeRequest = (
  protocol: WireProtocol,
  body: unknown,
  modelFromPath = "",
): CanonicalRequest | undefined => {
  switch (protocol) {
    case "anthropic":
      return decodeAnthropicRequest(body);
    case "openai-chat":
      return decodeChatRequest(body);
    case "openai-responses":
      return decodeResponsesRequest(body);
    case "gemini-native":
      return decodeGeminiRequest(body, modelFromPath);
  }
};

export const encodeRequest = (protocol: WireProtocol, request: CanonicalRequest): MutableJson => {
  switch (protocol) {
    case "anthropic":
      return encodeAnthropicRequest(request);
    case "openai-chat":
      return encodeChatRequest(request);
    case "openai-responses":
      return encodeResponsesRequest(request);
    case "gemini-native":
      return encodeGeminiRequest(request);
  }
};

export const decodeResponse = (protocol: WireProtocol, body: unknown): CanonicalResponse => {
  switch (protocol) {
    case "anthropic":
      return decodeAnthropicResponse(body);
    case "openai-chat":
      return decodeChatResponse(body);
    case "openai-responses":
      return decodeResponsesResponse(body);
    case "gemini-native":
      return decodeGeminiResponse(body);
  }
};

export const encodeResponse = (
  protocol: WireProtocol,
  response: CanonicalResponse,
): MutableJson => {
  switch (protocol) {
    case "anthropic":
      return encodeAnthropicResponse(response);
    case "openai-chat":
      return encodeChatResponse(response);
    case "openai-responses":
      return encodeResponsesResponse(response);
    case "gemini-native":
      return encodeGeminiResponse(response);
  }
};

export const createStreamParser = (protocol: WireProtocol): CanonicalStreamParser => {
  switch (protocol) {
    case "anthropic":
      return createAnthropicStreamParser();
    case "openai-chat":
      return createChatStreamParser();
    case "openai-responses":
      return createResponsesStreamParser();
    case "gemini-native":
      return createGeminiStreamParser();
  }
};

export const createStreamSerializer = (
  protocol: WireProtocol,
  model: string,
): CanonicalStreamSerializer => {
  switch (protocol) {
    case "anthropic":
      return createAnthropicStreamSerializer({ model });
    case "openai-chat":
      return createChatStreamSerializer({ model });
    case "openai-responses":
      return createResponsesStreamSerializer({ model });
    case "gemini-native":
      return createGeminiStreamSerializer({ model });
  }
};

/**
 * The upstream call for one channel, with the body translated into the channel's protocol.
 *
 * `model` is what the caller asked for; it is rewritten to the channel's own model id when the
 * channel names one, which is how a channel serving `claude-opus-5-5` under another id is used.
 */
export const buildUpstreamRequest = (input: {
  readonly channel: {
    readonly protocol: WireProtocol;
    readonly baseUrl: string;
    readonly headers?: Readonly<Record<string, string>> | undefined;
  };
  readonly inbound: WireProtocol;
  readonly body: unknown;
  readonly apiKey: string | undefined;
  readonly model: string;
  readonly upstreamModel: string | undefined;
  readonly stream: boolean;
}): UpstreamRequest | undefined => {
  const base = input.channel.baseUrl.replace(/\/+$/, "");
  const headers: Record<string, string> = { ...input.channel.headers };
  const key = input.apiKey;
  const translated = needsTranslation(input.inbound, input.channel.protocol);

  let url: string;
  let body: MutableJson;

  if (!translated) {
    body = (input.body ?? {}) as MutableJson;
  } else {
    const canonical = decodeRequest(input.inbound, input.body, input.model);
    if (canonical === undefined) return undefined;
    const withModel: CanonicalRequest = {
      ...canonical,
      model: input.upstreamModel ?? canonical.model,
      stream: input.stream || canonical.stream,
    };
    body = encodeRequest(input.channel.protocol, withModel);
  }

  if (input.upstreamModel !== undefined && !translated) {
    body = { ...body, model: input.upstreamModel };
  }

  switch (input.channel.protocol) {
    case "anthropic":
      url = `${base}/v1/messages`;
      if (key !== undefined) {
        headers["x-api-key"] = key;
        headers["authorization"] = `Bearer ${key}`;
      }
      headers["anthropic-version"] = "2023-06-01";
      break;
    case "gemini-native": {
      const model = String(body.model ?? input.model);
      delete body.model;
      const method = input.stream ? "streamGenerateContent" : "generateContent";
      url = `${base}/v1beta/models/${encodeURIComponent(model)}:${method}`;
      if (input.stream) url += "?alt=sse";
      if (key !== undefined) headers["x-goog-api-key"] = key;
      break;
    }
    case "openai-responses":
      url = `${base}/responses`;
      if (key !== undefined) headers["authorization"] = `Bearer ${key}`;
      break;
    default:
      url = `${base}/chat/completions`;
      if (key !== undefined) headers["authorization"] = `Bearer ${key}`;
      break;
  }

  return { url, headers, body };
};

/** The response body the caller expects, converted back from the channel's protocol. */
export const translateResponse = (input: {
  readonly inbound: WireProtocol;
  readonly upstream: WireProtocol;
  readonly body: unknown;
  readonly model: string;
}): MutableJson => {
  if (input.inbound === input.upstream) return (input.body ?? {}) as MutableJson;
  const canonical = decodeResponse(input.upstream, input.body);
  return encodeResponse(input.inbound, {
    ...canonical,
    model: canonical.model.length > 0 ? canonical.model : input.model,
  });
};

export type { CanonicalRequest, CanonicalResponse, CanonicalStreamEvent } from "./protocol/ir.ts";
export { normalizeMessages } from "./protocol/ir.ts";
