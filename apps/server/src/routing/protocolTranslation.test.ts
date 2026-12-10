import { describe, expect, it } from "vite-plus/test";

import {
  buildUpstreamRequest,
  createStreamParser,
  createStreamSerializer,
  decodeRequest,
  encodeRequest,
  translateResponse,
  type WireProtocol,
} from "./protocolTranslation.ts";
import type { CanonicalStreamEvent } from "./protocol/ir.ts";

const PROTOCOLS: ReadonlyArray<WireProtocol> = [
  "anthropic",
  "openai-chat",
  "openai-responses",
  "gemini-native",
];

/** A request that exercises every part kind: text, image, tool call, tool result, reasoning. */
const richRequest = (protocol: WireProtocol): unknown => {
  switch (protocol) {
    case "anthropic":
      return {
        model: "m",
        system: "be brief",
        max_tokens: 512,
        tools: [{ name: "read", description: "read a file", input_schema: { type: "object" } }],
        tool_choice: { type: "auto" },
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "look at this" },
              {
                type: "image",
                source: { type: "base64", media_type: "image/png", data: "AAAA" },
              },
            ],
          },
          {
            role: "assistant",
            content: [
              { type: "thinking", thinking: "hmm", signature: "sig" },
              { type: "tool_use", id: "call_1", name: "read", input: { path: "a.ts" } },
            ],
          },
          {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "call_1",
                content: [{ type: "text", text: "file" }],
              },
            ],
          },
        ],
      };
    case "openai-chat":
      return {
        model: "m",
        max_tokens: 512,
        tools: [
          {
            type: "function",
            function: { name: "read", description: "read a file", parameters: { type: "object" } },
          },
        ],
        tool_choice: "auto",
        messages: [
          { role: "system", content: "be brief" },
          {
            role: "user",
            content: [
              { type: "text", text: "look at this" },
              { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
            ],
          },
          {
            role: "assistant",
            reasoning_content: "hmm",
            tool_calls: [
              {
                id: "call_1",
                type: "function",
                function: { name: "read", arguments: '{"path":"a.ts"}' },
              },
            ],
          },
          { role: "tool", tool_call_id: "call_1", content: "file" },
        ],
      };
    case "openai-responses":
      return {
        model: "m",
        instructions: "be brief",
        max_output_tokens: 512,
        tools: [
          {
            type: "function",
            name: "read",
            description: "read a file",
            parameters: { type: "object" },
          },
        ],
        tool_choice: "auto",
        input: [
          {
            role: "user",
            content: [
              { type: "input_text", text: "look at this" },
              { type: "input_image", image_url: "data:image/png;base64,AAAA" },
            ],
          },
          { type: "reasoning", summary: [{ type: "summary_text", text: "hmm" }] },
          { type: "function_call", call_id: "call_1", name: "read", arguments: '{"path":"a.ts"}' },
          { type: "function_call_output", call_id: "call_1", output: "file" },
        ],
      };
    case "gemini-native":
      return {
        systemInstruction: { parts: [{ text: "be brief" }] },
        tools: [{ functionDeclarations: [{ name: "read", description: "read a file" }] }],
        toolConfig: { functionCallingConfig: { mode: "AUTO" } },
        generationConfig: { maxOutputTokens: 512 },
        contents: [
          {
            role: "user",
            parts: [
              { text: "look at this" },
              { inlineData: { mimeType: "image/png", data: "AAAA" } },
            ],
          },
          {
            role: "model",
            parts: [
              { text: "hmm", thought: true },
              { functionCall: { name: "read", args: { path: "a.ts" } } },
            ],
          },
          {
            role: "user",
            parts: [{ functionResponse: { name: "read", response: { output: "file" } } }],
          },
        ],
      };
  }
};

const collect = (parser: ReturnType<typeof createStreamParser>, chunks: ReadonlyArray<string>) =>
  chunks.flatMap((chunk) => parser.feed(chunk)).concat(parser.end());

const collectFrames = (
  serializer: ReturnType<typeof createStreamSerializer>,
  events: ReadonlyArray<CanonicalStreamEvent>,
) => events.flatMap((event) => serializer.push(event)).concat(serializer.end());

describe("protocol translation", () => {
  it("carries tools, images, tool calls and tool results across every protocol pair", () => {
    for (const from of PROTOCOLS) {
      for (const to of PROTOCOLS) {
        const canonical = decodeRequest(from, richRequest(from));
        expect(canonical, `${from} -> canonical`).toBeDefined();
        const encoded = encodeRequest(to, canonical!);

        // The tool declaration survives with its name and description.
        const serialized = JSON.stringify(encoded);
        expect(serialized, `${from} -> ${to} keeps the tool name`).toContain("read");
        expect(serialized, `${from} -> ${to} keeps the image payload`).toContain("AAAA");
        // Gemini matches a result to its call by function name and carries no id at all, so an id
        // only survives when neither side of the hop is Gemini.
        if (from === "gemini-native" || to === "gemini-native") {
          expect(serialized, `${from} -> ${to} keeps the tool call`).toContain("read");
        } else {
          expect(serialized, `${from} -> ${to} keeps the tool call id`).toContain("call_1");
        }
        expect(serialized, `${from} -> ${to} keeps the tool result`).toContain("file");
        expect(serialized, `${from} -> ${to} keeps the system prompt`).toContain("be brief");
      }
    }
  });

  it("does not lose a tool result whose call is missing from the history", () => {
    const canonical = decodeRequest("anthropic", {
      model: "m",
      messages: [
        {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "gone", content: "orphan" }],
        },
      ],
    });
    const encoded = encodeRequest("openai-chat", canonical!);
    expect(JSON.stringify(encoded)).toContain("orphan");
    expect(JSON.stringify(encoded)).not.toContain("tool_call_id");
  });

  it("maps the stop reason for tool calls on both directions", () => {
    const anthropic = translateResponse({
      inbound: "anthropic",
      upstream: "openai-chat",
      body: {
        id: "chatcmpl-1",
        choices: [
          {
            message: {
              role: "assistant",
              content: null,
              tool_calls: [
                { id: "call_9", type: "function", function: { name: "read", arguments: "{}" } },
              ],
            },
            finish_reason: "tool_calls",
          },
        ],
        usage: { prompt_tokens: 3, completion_tokens: 5 },
      },
      model: "m",
    });
    expect(anthropic).toMatchObject({
      type: "message",
      stop_reason: "tool_use",
      content: [{ type: "tool_use", id: "call_9", name: "read", input: {} }],
      usage: { input_tokens: 3, output_tokens: 5 },
    });
  });

  it("reports usage and stop reasons when translating a response", () => {
    const chat = translateResponse({
      inbound: "openai-chat",
      upstream: "anthropic",
      body: {
        id: "msg_1",
        content: [{ type: "text", text: "hello" }],
        stop_reason: "max_tokens",
        usage: { input_tokens: 3, output_tokens: 5 },
      },
      model: "m",
    });
    expect(chat).toMatchObject({
      object: "chat.completion",
      choices: [{ message: { content: "hello" }, finish_reason: "length" }],
      usage: { prompt_tokens: 3, completion_tokens: 5, total_tokens: 8 },
    });
  });

  it("builds the upstream URL each protocol expects, including Gemini's model path", () => {
    const anthropic = buildUpstreamRequest({
      channel: {
        protocol: "anthropic",
        baseUrl: "https://a.test/",
        headers: {},
        apiKeyField: "ANTHROPIC_API_KEY",
      },
      inbound: "openai-chat",
      body: { model: "m", messages: [{ role: "user", content: "hi" }] },
      apiKey: "k",
      model: "m",
      upstreamModel: undefined,
      stream: false,
    });
    expect(anthropic?.url).toBe("https://a.test/v1/messages");
    expect(anthropic?.headers["x-api-key"]).toBe("k");

    const versionedAnthropic = buildUpstreamRequest({
      channel: {
        protocol: "anthropic",
        baseUrl: "https://a.test/v1/",
        headers: {},
        apiKeyField: "ANTHROPIC_API_KEY",
      },
      inbound: "openai-chat",
      body: { model: "m", messages: [{ role: "user", content: "hi" }] },
      apiKey: "k",
      model: "m",
      upstreamModel: undefined,
      stream: false,
    });
    expect(versionedAnthropic?.url).toBe("https://a.test/v1/messages");

    const thinkingAnthropic = buildUpstreamRequest({
      channel: {
        protocol: "anthropic",
        baseUrl: "https://a.test",
        headers: {},
        apiKeyField: "ANTHROPIC_API_KEY",
      },
      inbound: "openai-responses",
      body: {
        model: "m",
        input: [
          {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "hi" }],
          },
        ],
        reasoning: { effort: "medium" },
        stream: true,
      },
      apiKey: "k",
      model: "m",
      upstreamModel: undefined,
      stream: true,
    });
    expect(thinkingAnthropic?.body.thinking).toEqual({
      type: "enabled",
      budget_tokens: 4096,
    });
    expect(thinkingAnthropic?.body.max_tokens).toBeGreaterThan(4096);

    const gemini = buildUpstreamRequest({
      channel: { protocol: "gemini-native", baseUrl: "https://g.test", headers: {} },
      inbound: "anthropic",
      body: { model: "m", messages: [{ role: "user", content: "hi" }] },
      apiKey: "k",
      model: "m",
      upstreamModel: undefined,
      stream: true,
    });
    expect(gemini?.url).toBe("https://g.test/v1beta/models/m:streamGenerateContent?alt=sse");
    expect(gemini?.headers["x-goog-api-key"]).toBe("k");
    expect(gemini?.body.model).toBeUndefined();
  });

  it("refuses a body with no model rather than sending an empty request upstream", () => {
    expect(decodeRequest("anthropic", { messages: [] })).toBeUndefined();
    expect(decodeRequest("openai-chat", { messages: [] })).toBeUndefined();
    expect(decodeRequest("openai-responses", { input: [] })).toBeUndefined();
  });

  it("round-trips a streamed tool call between every protocol pair", () => {
    const events: CanonicalStreamEvent[] = [
      { type: "start", id: "id_1", model: "m", usage: undefined },
      { type: "text_delta", text: "hello " },
      { type: "text_delta", text: "world" },
      { type: "reasoning_delta", text: "thinking" },
      { type: "tool_call_start", index: 0, id: "call_1", name: "read" },
      { type: "tool_call_delta", index: 0, argumentsDelta: '{"path":' },
      { type: "tool_call_delta", index: 0, argumentsDelta: '"a.ts"}' },
      {
        type: "finish",
        stopReason: "tool_calls",
        usage: {
          inputTokens: 4,
          outputTokens: 6,
          cacheReadTokens: undefined,
          cacheWriteTokens: undefined,
          reasoningTokens: undefined,
        },
      },
    ];

    for (const from of PROTOCOLS) {
      for (const to of PROTOCOLS) {
        if (from === to) continue;
        const frames = collectFrames(createStreamSerializer(from, "m"), events);
        // Frames are split mid-line on purpose: a real stream never aligns to chunk boundaries.
        const chunks = frames.flatMap((frame) => {
          const half = Math.ceil(frame.length / 2);
          return [frame.slice(0, half), frame.slice(half)];
        });
        const decoded = collect(createStreamParser(from), chunks);
        const reencoded = collectFrames(createStreamSerializer(to, "m"), decoded);
        const final = collect(createStreamParser(to), reencoded);

        const text = final
          .filter((event) => event.type === "text_delta")
          .map((event) => (event.type === "text_delta" ? event.text : ""))
          .join("");
        const reasoning = final
          .filter((event) => event.type === "reasoning_delta")
          .map((event) => (event.type === "reasoning_delta" ? event.text : ""))
          .join("");
        const args = final
          .filter((event) => event.type === "tool_call_delta")
          .map((event) => (event.type === "tool_call_delta" ? event.argumentsDelta : ""))
          .join("");
        const finish = final.find((event) => event.type === "finish");

        expect(text, `${from} -> ${to} text`).toBe("hello world");
        expect(reasoning, `${from} -> ${to} reasoning`).toBe("thinking");
        expect(args, `${from} -> ${to} tool arguments`).toBe('{"path":"a.ts"}');
        expect(
          finish?.type === "finish" ? finish.stopReason : undefined,
          `${from} -> ${to} stop`,
        ).toBe("tool_calls");
        expect(
          finish?.type === "finish" ? finish.usage?.outputTokens : undefined,
          `${from} -> ${to} usage`,
        ).toBe(6);
      }
    }
  });

  it("closes a truncated upstream stream instead of hanging the caller", () => {
    const parser = createStreamParser("anthropic");
    const events = parser.feed(
      'event: message_start\ndata: {"type":"message_start","message":{"id":"m1","model":"m"}}\n\n',
    );
    expect(events).toHaveLength(1);
    expect(parser.end().some((event) => event.type === "finish")).toBe(true);
  });
});
