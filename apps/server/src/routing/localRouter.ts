// @effect-diagnostics nodeBuiltinImport:off -- The router is a loopback HTTP listener, which is a node:http server by nature.
import { type Channel, type ChannelId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as NodeHttp from "node:http";

import { channelApiKeyLiteral } from "../channel/channelEnvironment.ts";
import { makeCircuitBreaker, type CircuitBreaker } from "./circuitBreaker.ts";
import {
  buildUpstreamRequest,
  createStreamParser,
  createStreamSerializer,
  needsTranslation,
  translateResponse,
  type WireProtocol,
} from "./protocolTranslation.ts";

export interface RoutingTarget {
  readonly channel: Channel;
  readonly breaker: CircuitBreaker;
}

export interface LocalRouterState {
  /** The channel every request goes to first; the rest are tried in order on failure. */
  readonly failoverQueue: ReadonlyArray<RoutingTarget>;
}

export class LocalRouterError extends Schema.TaggedError<LocalRouterError>()("LocalRouterError", {
  status: Schema.Number,
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}

const readJsonBody = (request: NodeHttp.IncomingMessage): Promise<unknown> =>
  new Promise((resolve) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      if (text.length === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(text));
      } catch {
        resolve(undefined);
      }
    });
    request.on("error", () => resolve(undefined));
  });

const sendJson = (response: NodeHttp.ServerResponse, status: number, body: unknown) => {
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload),
  });
  response.end(payload);
};

const upstreamErrorDetail = (text: string): string | undefined => {
  const fallback = text.trim();
  try {
    const body: unknown = JSON.parse(text);
    if (typeof body === "object" && body !== null && !Array.isArray(body)) {
      const error = Reflect.get(body, "error");
      const message =
        typeof error === "string"
          ? error
          : typeof error === "object" && error !== null
            ? Reflect.get(error, "message")
            : Reflect.get(body, "message");
      if (typeof message === "string" && message.trim().length > 0) {
        return message.trim().replace(/\s+/g, " ").slice(0, 500);
      }
    }
  } catch {
    // Gateways sometimes answer with HTML or plain text instead of their JSON shape.
  }
  return fallback.length === 0 ? undefined : fallback.replace(/\s+/g, " ").slice(0, 500);
};

const startSse = (response: NodeHttp.ServerResponse) => {
  response.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
  });
};

export interface LocalRouter {
  readonly port: number;
  readonly close: Effect.Effect<void>;
}

const inboundProtocolOf = (path: string): WireProtocol => {
  if (path.includes("/messages")) return "anthropic";
  if (path.includes("/responses")) return "openai-responses";
  if (path.includes("generateContent") || path.includes(":generate")) return "gemini-native";
  return "openai-chat";
};

/** The model a Gemini-style URL names in its path, since Gemini carries it there and not in the body. */
const modelFromPath = (path: string): string => {
  const match = /\/models\/([^:/?]+)/.exec(path);
  return match?.[1] === undefined ? "" : decodeURIComponent(match[1]);
};

/**
 * Starts a loopback-only HTTP proxy that forwards a caller's request to the first healthy channel
 * in the failover queue, translating between wire protocols where they differ. It binds 127.0.0.1
 * only: binding a wider interface would expose the channels' credentials to the network.
 */
export const startLocalRouter = Effect.fn("LocalRouter.start")(function* (input: {
  readonly channels: ReadonlyArray<Channel>;
}): Effect.fn.Return<LocalRouter, LocalRouterError> {
  const targets: ReadonlyArray<RoutingTarget> = yield* Effect.forEach(
    input.channels.filter((channel) => channel.enabled),
    (channel) => makeCircuitBreaker().pipe(Effect.map((breaker) => ({ channel, breaker }))),
  );
  if (targets.length === 0) {
    return yield* new LocalRouterError({
      status: 400,
      detail: "Local routing has no enabled channel to route to.",
    });
  }

  const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());

  const handle = async (
    request: NodeHttp.IncomingMessage,
    response: NodeHttp.ServerResponse,
  ): Promise<void> => {
    const body = (await readJsonBody(request)) as Record<string, unknown> | undefined;
    if (body === undefined) {
      sendJson(response, 400, { error: { message: "Local routing needs a JSON request body." } });
      return;
    }
    const url = request.url ?? "";
    const inbound = inboundProtocolOf(url);
    const model =
      typeof body.model === "string" && body.model.length > 0 ? body.model : modelFromPath(url);
    const wantsStream = body.stream === true || url.includes("streamGenerateContent");

    let lastStatus = 502;
    let lastMessage = "Every channel in the failover queue failed.";

    for (const target of targets) {
      if (!(await runPromise(target.breaker.allows))) continue;

      const upstreamRequest = buildUpstreamRequest({
        channel: target.channel,
        inbound,
        body,
        apiKey: channelApiKeyLiteral(target.channel),
        model,
        upstreamModel: undefined,
        stream: wantsStream,
      });
      if (upstreamRequest === undefined) {
        lastStatus = 400;
        lastMessage = `Channel ${target.channel.displayName} could not read this request shape.`;
        continue;
      }

      try {
        // @effect-diagnostics-next-line globalFetch:off -- The upstream call has to stream its body through unchanged, which the Effect client does not expose here.
        const upstream = await fetch(upstreamRequest.url, {
          method: "POST",
          headers: { "content-type": "application/json", ...upstreamRequest.headers },
          body: JSON.stringify(upstreamRequest.body),
        });

        if (!upstream.ok) {
          lastStatus = upstream.status;
          const detail = upstreamErrorDetail(await upstream.text().catch(() => ""));
          lastMessage = `Channel ${target.channel.displayName} answered with HTTP ${upstream.status}${detail === undefined ? "." : `: ${detail}`}`;
          await runPromise(target.breaker.recordFailure);
          continue;
        }

        const translated = needsTranslation(inbound, target.channel.protocol);
        const contentType = upstream.headers.get("content-type") ?? "";
        const upstreamStreams =
          wantsStream ||
          contentType.includes("text/event-stream") ||
          contentType.includes("stream");

        if (upstreamStreams && upstream.body !== null) {
          startSse(response);
          const reader = upstream.body.getReader();
          const decoder = new TextDecoder();

          if (!translated) {
            // Same protocol on both sides: the frames are already what the caller asked for, so
            // forwarding them verbatim keeps every field this translator does not model.
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              response.write(decoder.decode(value, { stream: true }));
            }
            response.write(decoder.decode());
            response.end();
            await runPromise(target.breaker.recordSuccess);
            return;
          }

          const parser = createStreamParser(target.channel.protocol);
          const serializer = createStreamSerializer(inbound, model);
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            const events = parser.feed(decoder.decode(value, { stream: true }));
            for (const event of events) {
              for (const frame of serializer.push(event)) response.write(frame);
            }
          }
          for (const event of parser.end()) {
            for (const frame of serializer.push(event)) response.write(frame);
          }
          for (const frame of serializer.end()) response.write(frame);
          response.end();
          await runPromise(target.breaker.recordSuccess);
          return;
        }

        const payload: unknown = await upstream.json();
        await runPromise(target.breaker.recordSuccess);
        sendJson(
          response,
          200,
          translated
            ? translateResponse({
                inbound,
                upstream: target.channel.protocol,
                body: payload,
                model,
              })
            : payload,
        );
        return;
      } catch (cause) {
        if (response.headersSent) {
          response.end();
          return;
        }
        lastStatus = 502;
        lastMessage = `Channel ${target.channel.displayName} could not be reached: ${String(cause)}`;
        await runPromise(target.breaker.recordFailure);
      }
    }

    sendJson(response, lastStatus, { error: { message: lastMessage } });
  };

  const server = NodeHttp.createServer((request, response) => {
    void handle(request, response);
  });
  const port = yield* Effect.callback<number, LocalRouterError>((resume) => {
    server.once("error", (cause) =>
      resume(
        Effect.fail(
          new LocalRouterError({
            status: 500,
            detail: `Local routing could not start: ${String(cause)}`,
          }),
        ),
      ),
    );
    // Loopback only: a wider bind would expose the channels' credentials.
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resume(
        typeof address === "object" && address !== null
          ? Effect.succeed(address.port)
          : Effect.fail(
              new LocalRouterError({
                status: 500,
                detail: "Local routing did not report a port.",
              }),
            ),
      );
    });
  });

  return {
    port,
    close: Effect.callback<void>((resume) => {
      server.close(() => resume(Effect.void));
    }),
  };
});

export class LocalRouterService extends Context.Service<
  LocalRouterService,
  { readonly start: typeof startLocalRouter }
>()("t3/routing/localRouter/LocalRouterService") {}

export const layer = Layer.succeed(
  LocalRouterService,
  LocalRouterService.of({ start: startLocalRouter }),
);

export type { ChannelId };
