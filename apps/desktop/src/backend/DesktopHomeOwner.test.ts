import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopHomeOwner from "./DesktopHomeOwner.ts";

const withTempHome = <A, E>(
  run: (
    userdata: string,
  ) => Effect.Effect<
    A,
    E,
    DesktopEnvironment.DesktopEnvironment | FileSystem.FileSystem | Path.Path
  >,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-desktop-home-owner-" });
    yield* fs.makeDirectory(`${home}/userdata`, { recursive: true });
    return yield* run(`${home}/userdata`).pipe(
      Effect.provide(
        DesktopEnvironment.layer({
          dirname: "/repo/apps/desktop/src",
          homeDirectory: home,
          platform: "linux",
          processArch: "x64",
          appVersion: "0.0.0",
          appPath: "/repo",
          isPackaged: true,
          resourcesPath: "/missing/resources",
          runningUnderArm64Translation: false,
        }).pipe(
          Layer.provide(
            Layer.mergeAll(NodeServices.layer, DesktopConfig.layerTest({ T3CODE_HOME: home })),
          ),
        ),
      ),
    );
  }).pipe(Effect.provide(NodeServices.layer));

const readOwnerWithRuntimeFile = (contents: string | undefined) =>
  withTempHome((userdata) =>
    Effect.gen(function* () {
      if (contents !== undefined) {
        yield* (yield* FileSystem.FileSystem).writeFileString(
          `${userdata}/server-runtime.json`,
          contents,
        );
      }
      return yield* DesktopHomeOwner.readLiveHomeOwner();
    }),
  );

describe("DesktopHomeOwner.readLiveHomeOwner", () => {
  it.effect("reports a live server recorded in server-runtime.json", () =>
    Effect.gen(function* () {
      const owner = yield* readOwnerWithRuntimeFile(
        JSON.stringify({
          version: 1,
          pid: process.pid,
          port: 3790,
          origin: "http://127.0.0.1:3790",
          startedAt: "2026-01-01T00:00:00.000Z",
          serverVersion: "1.2.3",
        }),
      );
      assert.deepStrictEqual(
        owner,
        Option.some({ pid: process.pid, port: 3790, serverVersion: "1.2.3" }),
      );
      assert.include(
        DesktopHomeOwner.homeOwnedMessage(owner),
        `PID ${process.pid}, port 3790, version 1.2.3`,
      );
    }),
  );

  it.effect("ignores a missing, malformed or dead owner record", () =>
    Effect.gen(function* () {
      assert.isTrue(Option.isNone(yield* readOwnerWithRuntimeFile(undefined)));
      assert.isTrue(Option.isNone(yield* readOwnerWithRuntimeFile("{not json")));
      assert.isTrue(
        Option.isNone(yield* readOwnerWithRuntimeFile(JSON.stringify({ pid: 0, port: 3790 }))),
      );
    }),
  );
});

describe("DesktopHomeOwner.awaitHomeOwnershipRelease", () => {
  it.effect("waits for a shutting-down owner to release the lock, then gives up", () =>
    withTempHome((userdata) =>
      Effect.gen(function* () {
        assert.isTrue(yield* DesktopHomeOwner.awaitHomeOwnershipRelease());

        const lock = new NodeSqlite.DatabaseSync(`${userdata}/server-owner.sqlite`);
        lock.exec("BEGIN EXCLUSIVE;");
        const released = yield* Effect.forkChild(DesktopHomeOwner.awaitHomeOwnershipRelease());
        yield* TestClock.adjust("5 seconds");
        lock.close();
        yield* TestClock.adjust("1 second");
        assert.isTrue(yield* Fiber.join(released));

        const held = new NodeSqlite.DatabaseSync(`${userdata}/server-owner.sqlite`);
        held.exec("BEGIN EXCLUSIVE;");
        const owned = yield* Effect.forkChild(DesktopHomeOwner.awaitHomeOwnershipRelease());
        yield* TestClock.adjust("1 minute");
        assert.isFalse(yield* Fiber.join(owned));
        held.close();
      }),
    ),
  );
});

const writeSshLaunchRecord = (
  userdata: string,
  stateKey: string,
  record: { readonly pid: string; readonly managed: string },
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    // The launch records live beside `userdata`, which is where the code looks.
    const dir = `${userdata}/../ssh-launch/${stateKey}`;
    yield* fs.makeDirectory(dir, { recursive: true });
    yield* fs.writeFileString(`${dir}/pid`, record.pid);
    yield* fs.writeFileString(`${dir}/managed`, record.managed);
    yield* fs.writeFileString(`${dir}/port`, "3773");
    yield* fs.writeFileString(`${dir}/launcher`, "a".repeat(32));
    yield* fs.writeFileString(`${dir}/run-t3.sh`, "#!/bin/sh\n");
    return dir;
  });

describe("DesktopHomeOwner.findSshLaunchedServer", () => {
  it.effect("finds a managed record naming the server's pid", () =>
    withTempHome((userdata) =>
      Effect.gen(function* () {
        yield* writeSshLaunchRecord(userdata, "key-a", { pid: "4242\n", managed: "managed" });
        const found = yield* DesktopHomeOwner.findSshLaunchedServer(4242);
        assert.deepStrictEqual(found, [{ pid: 4242, stateKey: "key-a" }]);
      }),
    ),
  );

  it.effect("reports every managed record naming one pid", () =>
    withTempHome((userdata) =>
      Effect.gen(function* () {
        yield* writeSshLaunchRecord(userdata, "key-a", { pid: "4242", managed: "managed" });
        yield* writeSshLaunchRecord(userdata, "key-b", { pid: "4242", managed: "managed" });
        const found = yield* DesktopHomeOwner.findSshLaunchedServer(4242);
        assert.deepStrictEqual([...found].map((server) => server.stateKey).sort(), [
          "key-a",
          "key-b",
        ]);
      }),
    ),
  );

  it.effect("ignores an external record, a foreign pid and a malformed pid", () =>
    withTempHome((userdata) =>
      Effect.gen(function* () {
        yield* writeSshLaunchRecord(userdata, "borrowed", { pid: "4242", managed: "external" });
        yield* writeSshLaunchRecord(userdata, "other", { pid: "99", managed: "managed" });
        yield* writeSshLaunchRecord(userdata, "garbage", { pid: "4242x", managed: "managed" });

        assert.deepStrictEqual(yield* DesktopHomeOwner.findSshLaunchedServer(4242), []);
        assert.deepStrictEqual(yield* DesktopHomeOwner.findSshLaunchedServer(1234), []);
      }),
    ),
  );

  it.effect("reports none when no launch record exists", () =>
    withTempHome((_userdata) =>
      Effect.gen(function* () {
        assert.deepStrictEqual(yield* DesktopHomeOwner.findSshLaunchedServer(4242), []);
      }),
    ),
  );
});

describe("DesktopHomeOwner.terminateSshLaunchedServer", () => {
  it.effect("clears every launch record but keeps the launcher and runner", () =>
    withTempHome((userdata) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const first = yield* writeSshLaunchRecord(userdata, "key-a", {
          // A pid that cannot be running, so termination is only the cleanup path.
          pid: "2147483647",
          managed: "managed",
        });
        const second = yield* writeSshLaunchRecord(userdata, "key-b", {
          pid: "2147483647",
          managed: "managed",
        });

        assert.isTrue(
          yield* DesktopHomeOwner.terminateSshLaunchedServer([
            { pid: 2147483647, stateKey: "key-a" },
            { pid: 2147483647, stateKey: "key-b" },
          ]),
        );
        for (const dir of [first, second]) {
          assert.isFalse(yield* fs.exists(`${dir}/pid`));
          assert.isFalse(yield* fs.exists(`${dir}/port`));
          assert.isFalse(yield* fs.exists(`${dir}/managed`));
          // A remote device reconnecting later reuses these to adopt the new server.
          assert.isTrue(yield* fs.exists(`${dir}/launcher`));
          assert.isTrue(yield* fs.exists(`${dir}/run-t3.sh`));
        }
      }),
    ),
  );

  it.effect("refuses an empty record list", () =>
    withTempHome((_userdata) =>
      Effect.gen(function* () {
        assert.isFalse(yield* DesktopHomeOwner.terminateSshLaunchedServer([]));
      }),
    ),
  );
});
