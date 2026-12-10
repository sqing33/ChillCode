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
  readonly authContext?: {
    readonly accessToken: string;
    readonly realUserID: string;
    readonly expiresAtMs: number | undefined;
  };
}) {
  let args: ReadonlyArray<string> = [];
  const notified: Array<{ readonly method: string; readonly params: unknown }> = [];
  const connection = yield* makeMiniMaxConnection({
    binaryPath: "mcode",
    cwd: "/tmp/project",
    environment: {},
    region: input.region,
    ...(input.workspace === undefined ? {} : { workspace: input.workspace }),
    ...(input.authContext === undefined ? {} : { authContext: input.authContext }),
    makeWire: (wire) => {
      args = wire.args;
      const rpc: StdioJsonRpcConnection = {
        request: (method) =>
          Effect.succeed(
            method === "initialize"
              ? { protocolVersion: 1, serverInfo: { name: "mcode", version: "0.7.4" } }
              : {},
          ),
        notify: (method, params) =>
          Effect.sync(() => {
            notified.push({ method, params });
          }),
        incomingRequests: Stream.empty,
        notifications: Stream.empty,
        stderrTail: Effect.succeed(""),
        closed: Effect.succeed(Exit.void),
        close: Effect.void,
      };
      return Effect.succeed(rpc);
    },
  }).pipe(Effect.provide(NodeServices.layer));
  return { args, connection, notified };
});

/**
 * A wire that answers each tunneled request with the frames `respond` returns for
 * it, so a response can be cut at the byte boundary the app-server really uses.
 */
const tunnel = Effect.fnUntraced(function* (
  respond: (id: string) => ReadonlyArray<Record<string, unknown>>,
) {
  const notifications = yield* Queue.unbounded<{
    readonly method: string;
    readonly params: unknown;
  }>();
  const connection = yield* makeMiniMaxConnection({
    binaryPath: "mcode",
    cwd: "/tmp/project",
    environment: {},
    region: "cn",
    makeWire: () =>
      Effect.succeed<StdioJsonRpcConnection>({
        request: (method) =>
          Effect.succeed(
            method === "initialize"
              ? { protocolVersion: 1, serverInfo: { name: "mcode", version: "0.7.4" } }
              : {},
          ),
        notify: (method, params) =>
          Effect.gen(function* () {
            if (method !== MINIMAX_TRANSPORT_METHOD) return;
            const id = (params as { readonly frame: { readonly id: string } }).frame.id;
            for (const frame of respond(id)) {
              yield* Queue.offer(notifications, { method, params: { frame: { ...frame, id } } });
            }
          }),
        incomingRequests: Stream.empty,
        notifications: Stream.fromQueue(notifications),
        stderrTail: Effect.succeed(""),
        closed: Effect.succeed(Exit.void),
        close: Effect.void,
      }),
  }).pipe(Effect.provide(NodeServices.layer));
  return connection;
});

const sseLine = (payload: unknown): string => `data: ${JSON.stringify(payload)}\n\n`;

/** One runtime event as the app-server wraps it for `SendMessage`. */
const runtimeEvent = (inner: Record<string, unknown>, cursor: number) => ({
  cursor,
  data_json: JSON.stringify(inner),
});

describe("makeMiniMaxConnection stream responses", () => {
  it.effect("fails with the status a rejected request never streams over", () =>
    Effect.gen(function* () {
      const connection = yield* tunnel(() => [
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

  it.effect("hands the desktop app's credential over when it has one", () =>
    Effect.gen(function* () {
      const { args, notified } = yield* launch({
        region: "cn",
        authContext: {
          accessToken: "token-1",
          realUserID: "491716676052140036",
          expiresAtMs: 1_796_912_022_724,
        },
      });
      // The app-server only accepts a credential in its `desktop` mode.
      expect(args).toEqual(["app-server", "--stdio", "--region", "cn", "--auth-mode", "desktop"]);
      expect(notified).toContainEqual({
        method: "runtime/authContext",
        params: {
          context: {
            authState: "authenticated",
            accessToken: "token-1",
            realUserID: "491716676052140036",
            expiresAtMs: 1_796_912_022_724,
          },
        },
      });
    }).pipe(Effect.scoped),
  );
});

describe("makeMiniMaxConnection SSE decoding", () => {
  it.effect("keeps a prompt frame the app-server cut mid-line", () =>
    Effect.gen(function* () {
      const message = { type: 2, agent_message: { msg_id: "m1", msg_content: "DONE" } };
      const first = sseLine(runtimeEvent(message, 1));
      const second = sseLine(runtimeEvent({ type: 6, agent_message_chunk: {} }, 2));
      const body = `${first}${second}`;
      // The app-server cuts a transport chunk wherever its byte budget runs out,
      // which lands inside a payload rather than on a line boundary.
      const cut = first.length - 10;
      const connection = yield* tunnel(() => [
        { type: "response-start", status: 200 },
        { type: "stream-chunk", payload: body.slice(0, cut) },
        { type: "stream-chunk", payload: body.slice(cut) },
        { type: "stream-done" },
      ]);
      const frames = yield* connection
        .stream({ method: "POST", path: "/session/s1/message", body: { content: "hi" } })
        .pipe(Stream.runCollect);
      expect(frames).toEqual([message, { type: 6, agent_message_chunk: {} }]);
    }).pipe(Effect.scoped),
  );

  it.effect("ends the prompt stream on its terminal frame", () =>
    Effect.gen(function* () {
      const connection = yield* tunnel(() => [
        { type: "response-start", status: 200 },
        { type: "stream-chunk", payload: sseLine(runtimeEvent({ type: 10 }, 1)) },
        { type: "stream-done" },
      ]);
      const frames = yield* connection
        .stream({ method: "POST", path: "/session/s1/message", body: { content: "hi" } })
        .pipe(Stream.runCollect);
      expect(frames).toEqual([{ type: 10 }]);
    }).pipe(Effect.scoped),
  );

  it.effect("keeps a global event the app-server cut mid-line", () =>
    Effect.gen(function* () {
      const event = {
        kind: "event",
        type: "session.finish",
        payload_json: JSON.stringify({ sessionId: "mvs_1", status: "finished" }),
      };
      const line = sseLine(event);
      const connection = yield* tunnel(() => [
        { type: "response-start", status: 200 },
        { type: "stream-chunk", payload: line.slice(0, 20) },
        { type: "stream-chunk", payload: line.slice(20) },
        { type: "stream-done" },
      ]);
      const events = yield* connection.events.pipe(Stream.runCollect);
      expect(events).toEqual([event]);
    }).pipe(Effect.scoped),
  );

  it.effect("still answers a plain call with its whole JSON body", () =>
    Effect.gen(function* () {
      const connection = yield* tunnel(() => [
        { type: "response-start", status: 200 },
        { type: "stream-chunk", payload: '{"session_id":"' },
        { type: "stream-chunk", payload: 'native-1"}' },
        { type: "stream-done" },
      ]);
      const sessionId = yield* connection.call(
        (value) => (value as { readonly session_id?: string }).session_id,
        { method: "POST", path: "/agent/mavis/session", body: {} },
      );
      expect(sessionId).toBe("native-1");
    }).pipe(Effect.scoped),
  );
});
