import { describe, expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Stream from "effect/Stream";

import { makeMiniMaxConnection, type StdioJsonRpcConnection } from "./connection.ts";

/**
 * A wire that answers only the handshake and records how the process was
 * started, so the launch arguments can be asserted without a real CLI.
 */
const launch = Effect.fnUntraced(function* (input: {
  readonly region: "cn" | "global";
  readonly authMode?: "remote-oauth" | "desktop";
  readonly workspace?: string;
}) {
  let args: ReadonlyArray<string> = [];
  const connection = yield* makeMiniMaxConnection({
    binaryPath: "mcode",
    cwd: "/tmp/project",
    environment: {},
    region: input.region,
    ...(input.authMode === undefined ? {} : { authMode: input.authMode }),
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

describe("makeMiniMaxConnection launch arguments", () => {
  it.effect("always forwards the configured region", () =>
    Effect.gen(function* () {
      const { args, connection } = yield* launch({ region: "global" });
      expect(args).toEqual(["app-server", "--stdio", "--region", "global"]);
      expect(connection.version).toBe("0.7.4");
    }).pipe(Effect.scoped),
  );

  it.effect("omits --auth-mode when the setting is unset", () =>
    Effect.gen(function* () {
      const { args } = yield* launch({ region: "cn" });
      expect(args).not.toContain("--auth-mode");
    }).pipe(Effect.scoped),
  );

  it.effect("forwards --auth-mode and --workspace when both are set", () =>
    Effect.gen(function* () {
      const { args } = yield* launch({
        region: "cn",
        authMode: "desktop",
        workspace: "/tmp/project",
      });
      expect(args).toEqual([
        "app-server",
        "--stdio",
        "--workspace",
        "/tmp/project",
        "--region",
        "cn",
        "--auth-mode",
        "desktop",
      ]);
    }).pipe(Effect.scoped),
  );
});
