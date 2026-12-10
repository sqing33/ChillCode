// @effect-diagnostics nodeBuiltinImport:off -- The router under test is a node:http listener, and so is the fake upstream it talks to.
// @effect-diagnostics globalFetch:off, globalFetchInEffect:off -- The assertions read the streamed SSE body, which only the global fetch exposes as a stream.
import { type Channel, ChannelId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as NodeHttp from "node:http";

import { startLocalRouter } from "./localRouter.ts";

const listen = (server: NodeHttp.Server): Promise<number> =>
  new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve(typeof address === "object" && address !== null ? address.port : 0);
    });
  });

const channelOf = (baseUrl: string, protocol: Channel["protocol"]): Channel => ({
  id: ChannelId.make("upstream"),
  displayName: "Upstream",
  protocol,
  baseUrl,
  apiKey: "test-key",
  enabled: true,
});

const jsonServer = (
  handle: (body: Record<string, unknown>, response: NodeHttp.ServerResponse) => void,
): NodeHttp.Server =>
  NodeHttp.createServer((request, response) => {
    let raw = "";
    request.on("data", (chunk: Buffer) => (raw += chunk.toString("utf8")));
    request.on("end", () => handle(JSON.parse(raw) as Record<string, unknown>, response));
  });

describe("local router", () => {
  it.effect("streams an Anthropic tool call from an OpenAI Chat upstream", () =>
    Effect.gen(function* () {
      const upstream = jsonServer((body, response) => {
        // The translation must have carried the caller's tools and the stream flag upstream.
        expect(body.tools).toBeDefined();
        expect(body.stream).toBe(true);
        response.writeHead(200, { "content-type": "text/event-stream" });
        const frames = [
          { id: "chatcmpl-1", model: "up", choices: [{ delta: { content: "reading" } }] },
          {
            id: "chatcmpl-1",
            model: "up",
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_1",
                      type: "function",
                      function: { name: "read", arguments: '{"path":' },
                    },
                  ],
                },
              },
            ],
          },
          {
            id: "chatcmpl-1",
            model: "up",
            choices: [
              {
                delta: { tool_calls: [{ index: 0, function: { arguments: '"a.ts"}' } }] },
                finish_reason: "tool_calls",
              },
            ],
          },
          {
            id: "chatcmpl-1",
            model: "up",
            choices: [],
            usage: { prompt_tokens: 11, completion_tokens: 7 },
          },
        ];
        for (const frame of frames) response.write(`data: ${JSON.stringify(frame)}\n\n`);
        response.write("data: [DONE]\n\n");
        response.end();
      });
      const upstreamPort = yield* Effect.promise(() => listen(upstream));

      const router = yield* startLocalRouter({
        channels: [channelOf(`http://127.0.0.1:${upstreamPort}`, "openai-chat")],
      });

      const result = yield* Effect.promise(() =>
        // @effect-diagnostics-next-line globalFetchInEffect:off -- The assertion reads the streamed SSE body, which only the global fetch exposes as a stream.
        fetch(`http://127.0.0.1:${router.port}/v1/messages`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            model: "claude-opus-5-5",
            stream: true,
            max_tokens: 100,
            tools: [{ name: "read", input_schema: { type: "object" } }],
            messages: [{ role: "user", content: "read a.ts" }],
          }),
        }),
      );

      expect(result.status).toBe(200);
      expect(result.headers.get("content-type")).toContain("text/event-stream");
      const text = yield* Effect.promise(() => result.text());

      expect(text).toContain("event: message_start");
      expect(text).toContain('"text_delta","text":"reading"');
      expect(text).toContain('"type":"tool_use"');
      expect(text).toContain('"partial_json":"{\\"path\\":"');
      expect(text).toContain('"stop_reason":"tool_use"');
      expect(text).toContain('"output_tokens":7');
      expect(text).toContain("event: message_stop");

      yield* router.close;
      yield* Effect.promise(() => new Promise<void>((resolve) => upstream.close(() => resolve())));
    }),
  );

  it.effect("translates a non-streaming Gemini upstream response back to the caller", () =>
    Effect.gen(function* () {
      const upstream = jsonServer((body, response) => {
        expect(body.contents).toBeDefined();
        response.writeHead(200, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            candidates: [
              {
                content: { role: "model", parts: [{ text: "from gemini" }] },
                finishReason: "STOP",
              },
            ],
            usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 3 },
          }),
        );
      });
      const upstreamPort = yield* Effect.promise(() => listen(upstream));

      const router = yield* startLocalRouter({
        channels: [channelOf(`http://127.0.0.1:${upstreamPort}`, "gemini-native")],
      });

      const result = yield* Effect.promise(() =>
        // @effect-diagnostics-next-line globalFetchInEffect:off -- Reading the response body as JSON only needs the global fetch.
        fetch(`http://127.0.0.1:${router.port}/v1/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            model: "gemini-3-pro",
            messages: [{ role: "user", content: "hi" }],
          }),
        }),
      );

      expect(result.status).toBe(200);
      expect(yield* Effect.promise(() => result.json())).toMatchObject({
        object: "chat.completion",
        choices: [{ message: { content: "from gemini" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 2, completion_tokens: 3 },
      });

      yield* router.close;
      yield* Effect.promise(() => new Promise<void>((resolve) => upstream.close(() => resolve())));
    }),
  );

  it.effect("returns the upstream error detail to the caller", () =>
    Effect.gen(function* () {
      const upstream = jsonServer((_body, response) => {
        response.writeHead(400, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            error: { message: "max_tokens must be greater than thinking.budget_tokens" },
          }),
        );
      });
      const upstreamPort = yield* Effect.promise(() => listen(upstream));
      const router = yield* startLocalRouter({
        channels: [channelOf(`http://127.0.0.1:${upstreamPort}`, "openai-chat")],
      });

      const result = yield* Effect.promise(() =>
        // @effect-diagnostics-next-line globalFetchInEffect:off -- Reading the JSON error only needs the global fetch.
        fetch(`http://127.0.0.1:${router.port}/v1/messages`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            model: "m",
            max_tokens: 10,
            messages: [{ role: "user", content: "hi" }],
          }),
        }),
      );

      expect(result.status).toBe(400);
      expect(yield* Effect.promise(() => result.json())).toEqual({
        error: {
          message:
            "Channel Upstream answered with HTTP 400: max_tokens must be greater than thinking.budget_tokens",
        },
      });

      yield* router.close;
      yield* Effect.promise(() => new Promise<void>((resolve) => upstream.close(() => resolve())));
    }),
  );
});
