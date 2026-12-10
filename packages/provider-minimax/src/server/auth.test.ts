import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { minimaxDesktopSupportDir, readMiniMaxAuthContext } from "./auth.ts";

const layers = Layer.merge(NodeFileSystem.layer, NodePath.layer);

const credential = (accessToken: string, generation: number) => ({
  schemaVersion: 1,
  accessToken,
  refreshToken: "refresh",
  tokenType: "Bearer",
  clientId: "mcode-public",
  scopes: ["agent.default"],
  audience: "agent-backend",
  expiresAtMs: 1_796_912_022_724,
  generation,
  loginEpoch: "epoch",
});

const writeDesktop = Effect.fnUntraced(function* (input: {
  readonly root: string;
  readonly buildEnv: string;
  readonly region: string;
  readonly accessToken: string;
  readonly generation: number;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const namespace = path.join(input.root, "auth", input.buildEnv, input.region, "mcode-public");
  yield* fileSystem.makeDirectory(namespace, { recursive: true });
  yield* fileSystem.writeFileString(
    path.join(namespace, "auth.json"),
    JSON.stringify({
      schemaVersion: 1,
      records: {
        [`com.minimax.mcode.oauth.${input.buildEnv}.${input.region}\0account`]: credential(
          input.accessToken,
          input.generation,
        ),
      },
    }),
  );
  yield* fileSystem.writeFileString(
    path.join(namespace, "auth-state.json"),
    JSON.stringify({
      schemaVersion: 2,
      status: "authenticated",
      storeKind: "file",
      clientId: "mcode-public",
      scopes: ["agent.default"],
      audience: "agent-backend",
      buildEnv: input.buildEnv,
      region: input.region,
      generation: input.generation,
      expiresAtMs: 1_796_912_022_724,
    }),
  );
});

const writeIdentity = Effect.fnUntraced(function* (input: {
  readonly root: string;
  readonly name: string;
  readonly realUserID: string | undefined;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fileSystem.makeDirectory(input.root, { recursive: true });
  yield* fileSystem.writeFileString(
    path.join(input.root, input.name),
    JSON.stringify({
      sharedUser: input.realUserID === undefined ? {} : { realUserID: input.realUserID },
    }),
  );
});

describe("readMiniMaxAuthContext", () => {
  it.effect("reads the desktop app's credential and the account it signs in as", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "minimax-auth-" });
      const desktopDir = path.join(root, ".minimax");
      const supportDir = path.join(root, "support");
      yield* writeDesktop({
        root: desktopDir,
        buildEnv: "prod",
        region: "cn",
        accessToken: "token-prod",
        generation: 7,
      });
      yield* writeIdentity({
        root: supportDir,
        name: "minimax-agent-cn-config.json",
        realUserID: "491716676052140036",
      });

      const context = yield* readMiniMaxAuthContext({
        desktopDir,
        desktopSupportDir: supportDir,
        region: "cn",
        fileSystem,
        path,
      });

      expect(context).toEqual({
        accessToken: "token-prod",
        realUserID: "491716676052140036",
        expiresAtMs: 1_796_912_022_724,
      });
    }).pipe(Effect.scoped, Effect.provide(layers)),
  );

  it.effect("has no credential when the desktop app is signed out", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "minimax-auth-" });
      const desktopDir = path.join(root, ".minimax");
      const supportDir = path.join(root, "support");
      yield* writeIdentity({
        root: supportDir,
        name: "minimax-agent-cn-config.json",
        realUserID: "491716676052140036",
      });

      const context = yield* readMiniMaxAuthContext({
        desktopDir,
        desktopSupportDir: supportDir,
        region: "cn",
        fileSystem,
        path,
      });

      expect(context).toBeUndefined();
    }).pipe(Effect.scoped, Effect.provide(layers)),
  );

  it.effect("has no credential without the account the desktop app signs in as", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "minimax-auth-" });
      const desktopDir = path.join(root, ".minimax");
      const supportDir = path.join(root, "support");
      yield* writeDesktop({
        root: desktopDir,
        buildEnv: "prod",
        region: "cn",
        accessToken: "token-prod",
        generation: 7,
      });

      const context = yield* readMiniMaxAuthContext({
        desktopDir,
        desktopSupportDir: supportDir,
        region: "cn",
        fileSystem,
        path,
      });

      expect(context).toBeUndefined();
    }).pipe(Effect.scoped, Effect.provide(layers)),
  );

  it.effect("takes the credential of the build environment that signed in last", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "minimax-auth-" });
      const desktopDir = path.join(root, ".minimax");
      const supportDir = path.join(root, "support");
      yield* writeDesktop({
        root: desktopDir,
        buildEnv: "prod",
        region: "cn",
        accessToken: "token-prod",
        generation: 7,
      });
      yield* writeDesktop({
        root: desktopDir,
        buildEnv: "staging",
        region: "cn",
        accessToken: "token-staging",
        generation: 9,
      });
      yield* writeIdentity({
        root: supportDir,
        name: "minimax-agent-cn-config.json",
        realUserID: "491716676052140036",
      });

      const context = yield* readMiniMaxAuthContext({
        desktopDir,
        desktopSupportDir: supportDir,
        region: "cn",
        fileSystem,
        path,
      });

      expect(context?.accessToken).toBe("token-staging");
    }).pipe(Effect.scoped, Effect.provide(layers)),
  );
});

describe("minimaxDesktopSupportDir", () => {
  it("points at the desktop app's user data on each platform", () => {
    expect(minimaxDesktopSupportDir("/home/dev", "darwin", {})).toBe(
      "/home/dev/Library/Application Support/MiniMax",
    );
    expect(
      minimaxDesktopSupportDir("/home/dev", "win32", { APPDATA: "C:\\Users\\dev\\AppData" }),
    ).toBe("C:\\Users\\dev\\AppData/MiniMax");
    expect(minimaxDesktopSupportDir("/home/dev", "linux", {})).toBe("/home/dev/.config/MiniMax");
  });
});
