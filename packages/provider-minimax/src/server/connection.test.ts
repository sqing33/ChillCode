import { describe, expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import { makeMiniMaxConnection, type StdioJsonRpcConnection } from "./connection.ts";
import { MINIMAX_TRANSPORT_METHOD } from "./protocol.ts";

/**
 * A wire that answers only the handshake and records how the process was
 * started, so the launch arguments can be asserted without a real CLI.
 */
const launch = Effect.fnUntraced(function* (input: {
  readonly region: "cn" | "global";
  readonly workspace?: string;
}) {
  let args: ReadonlyArray<string> = [];
  const connection = yield* makeMiniMaxConnection({
    binaryPath: "mcode",
    cwd: "/tmp/project",
    environment: {},
    region: input.region,
    ...(input.workspace === undefined ? {} : { workspace: input.workspace }),
    makeWire: (wire) => {
      args = wire.args;
      const rpc: StdioJsonRpcConnection = {
        request: (method) =>
          Effect.succeed(
            method === "initialize"
              ? { protocolVersion: 1, serverInfo: { name: "mcode", version: "0.7.4" } }
              : {},
          ),
        notify: () => Effect.void,
        incomingRequests: Stream.empty,
        notifications: Stream.empty,
        stderrTail: Effect.succeed(""),
        closed: Effect.succeed(Exit.void),
        close: Effect.void,
      };
      return Effect.succeed(rpc);
    },
  }).pipe(Effect.provide(NodeServices.layer));
  return { args, connection };
});

/**
 * A wire that answers the handshake and replays one scripted run of response
 * frames back through the transport notification channel.
 */
const rejectStream = Effect.fnUntraced(function* (frames: ReadonlyArray<unknown>) {
  const notifications = yield* Queue.unbounded<{
    readonly method: string;
    readonly params: unknown;
  }>();
  const connection = yield* makeMiniMaxConnection({
    binaryPath: "mcode",
    cwd: "/tmp/project",
    environment: {},
    region: "global",
    makeWire: () => {
      const rpc: StdioJsonRpcConnection = {
        request: (method) =>
          Effect.succeed(
            method === "initialize"
              ? { protocolVersion: 1, serverInfo: { name: "mcode", version: "0.7.4" } }
              : {},
          ),
        notify: (method, params) =>
          Effect.gen(function* () {
            if (method !== "initialized") {
              const frame = (params as { frame?: { id?: string } } | undefined)?.frame;
              for (const answer of frames) {
                yield* Queue.offer(notifications, {
                  method: MINIMAX_TRANSPORT_METHOD,
                  params: { frame: { ...(answer as Record<string, unknown>), id: frame?.id } },
                });
              }
            }
          }),
        incomingRequests: Stream.empty,
        notifications: Stream.fromQueue(notifications),
        stderrTail: Effect.succeed(""),
        closed: Effect.succeed(Exit.void),
        close: Effect.void,
      };
      return Effect.succeed(rpc);
    },
  }).pipe(Effect.provide(NodeServices.layer));
  return connection;
});

describe("makeMiniMaxConnection raw methods", () => {
  it.effect("answers protocol methods that are not tunneled routes", () =>
    Effect.gen(function* () {
      const { connection } = yield* launch({ region: "cn" });
      expect(yield* connection.invoke("account/read")).toEqual({});
    }).pipe(Effect.scoped),
  );
});

describe("makeMiniMaxConnection stream responses", () => {
  it.effect("fails with the status a rejected request never streams over", () =>
    Effect.gen(function* () {
      const connection = yield* rejectStream([
        { type: "response-start", status: 503 },
        { type: "stream-chunk", payload: '{"code":"SESSION_SEND_UNAVAILABLE"}' },
        { type: "stream-done" },
      ]);
      const error = yield* connection
        .stream({ method: "POST", path: "/session/native-1/message", body: { content: "hi" } })
        .pipe(Stream.runDrain, Effect.flip);
      expect(error.status).toBe(503);
    }).pipe(Effect.scoped),
  );
});

describe("makeMiniMaxConnection launch arguments", () => {
  it.effect("always forwards the configured region", () =>
    Effect.gen(function* () {
      const { args, connection } = yield* launch({ region: "global" });
      expect(args).toEqual(["app-server", "--stdio", "--region", "global"]);
      expect(connection.version).toBe("0.7.4");
    }).pipe(Effect.scoped),
  );

  // `desktop` mode waits for the Desktop app to push credentials over the
  // tunnel, which this transport cannot do, so the flag is never forwarded.
  it.effect("never asks for a sign-in mode and still forwards --workspace", () =>
    Effect.gen(function* () {
      const { args } = yield* launch({ region: "cn", workspace: "/tmp/project" });
      expect(args).toEqual([
        "app-server",
        "--stdio",
        "--workspace",
        "/tmp/project",
        "--region",
        "cn",
      ]);
    }).pipe(Effect.scoped),
  );
});
