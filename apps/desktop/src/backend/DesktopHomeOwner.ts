// @effect-diagnostics nodeBuiltinImport:off - Probes the server's native SQLite ownership lock.
import * as NodeSqlite from "node:sqlite";

import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import { m } from "../i18n/messages.ts";
import { BACKEND_QUIT_STOP_TIMEOUT } from "./DesktopBackendManager.ts";

// The fields of the server's `server-runtime.json` that identify the owner of a T3 home.
const HomeOwnerRuntimeState = Schema.Struct({
  pid: Schema.Int,
  port: Schema.Int,
  serviceManaged: Schema.optional(Schema.Boolean),
  serverVersion: Schema.optional(Schema.String),
});
export type HomeOwner = typeof HomeOwnerRuntimeState.Type;

const decodeHomeOwner = Schema.decodeUnknownOption(Schema.fromJsonString(HomeOwnerRuntimeState));

/** Signal 0 only probes existence; EPERM still means alive. */
const isProcessAlive = (pid: number): boolean => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "EPERM";
  }
};

/**
 * Whether a server holds the T3 home's ownership lock (an exclusive transaction on
 * `server-owner.sqlite`). A read-only read is refused with SQLITE_BUSY only while it is held.
 */
const isHomeOwnershipLocked = Effect.fn("DesktopHomeOwner.isHomeOwnershipLocked")(function* () {
  const path = yield* Path.Path;
  const { stateDir } = yield* DesktopEnvironment.DesktopEnvironment;
  const lockPath = path.join(stateDir, "server-owner.sqlite");
  return yield* Effect.sync(() => {
    try {
      const db = new NodeSqlite.DatabaseSync(lockPath, { readOnly: true });
      try {
        db.exec("PRAGMA busy_timeout = 0");
        db.prepare("SELECT count(*) FROM sqlite_master").get();
        return false;
      } finally {
        db.close();
      }
    } catch (cause) {
      // Anything but SQLITE_BUSY (a missing file included) leaves the decision to the backend.
      return cause instanceof Error && "errcode" in cause && cause.errcode === 5;
    }
  });
});

// A quitting app's backend holds the lock until it exits, which can outlast the relaunch of an update.
const HOME_OWNERSHIP_RELEASE_GRACE = Duration.sum(BACKEND_QUIT_STOP_TIMEOUT, Duration.seconds(3));
const HOME_OWNERSHIP_RELEASE_POLL_INTERVAL = Duration.millis(250);

// The SSH launcher's stop script waits this long for a SIGTERMed server, which
// needs the time to checkpoint its WAL before the lock is released.
const SSH_OWNER_TERMINATE_POLL_INTERVAL = Duration.millis(100);
const SSH_OWNER_TERMINATE_TIMEOUT = Duration.seconds(10);

/** Whether the ownership lock is free, or frees within the grace a shutting-down server needs. */
export const awaitHomeOwnershipRelease = Effect.fn("DesktopHomeOwner.awaitHomeOwnershipRelease")(
  function* () {
    while (yield* isHomeOwnershipLocked()) {
      yield* Effect.sleep(HOME_OWNERSHIP_RELEASE_POLL_INTERVAL);
    }
    return true;
  },
  Effect.timeoutOrElse({
    duration: HOME_OWNERSHIP_RELEASE_GRACE,
    orElse: () => Effect.succeed(false),
  }),
);

/** The live server recorded as owning the desktop's T3 home. Only call once the ownership lock is known held: a live PID alone may be reused. */
export const readLiveHomeOwner = Effect.fn("DesktopHomeOwner.readLiveHomeOwner")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* DesktopEnvironment.DesktopEnvironment;
  const raw = yield* fs
    .readFileString(path.join(stateDir, "server-runtime.json"))
    .pipe(Effect.option);
  return Option.flatMap(raw, decodeHomeOwner).pipe(
    Option.filter((owner) => isProcessAlive(owner.pid)),
  );
});

/** A server the SSH launcher started for this T3 home, as recorded under `<baseDir>/ssh-launch/<key>`. */
export interface SshLaunchedServer {
  readonly pid: number;
  /** The `ssh-launch/<key>` directory holding this server's launch record. */
  readonly stateKey: string;
}

/**
 * Every launch record naming this PID as a server the SSH launcher started itself.
 *
 * Only `managed` records qualify: an `external` one describes a server this
 * machine's desktop started and a remote device borrowed. Several keys can name
 * one server, so this returns all of them.
 */
export const findSshLaunchedServer = Effect.fn("DesktopHomeOwner.findSshLaunchedServer")(function* (
  pid: number,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* DesktopEnvironment.DesktopEnvironment;
  // The launch records live beside `userdata`, not inside it.
  const sshLaunchDir = path.join(path.dirname(stateDir), "ssh-launch");
  const entries = yield* fs.readDirectory(sshLaunchDir).pipe(Effect.option);
  // A home no remote device ever launched a server for has no records at all.
  if (Option.isNone(entries)) return [];

  const matches: Array<SshLaunchedServer> = [];
  for (const stateKey of entries.value) {
    const recordDir = path.join(sshLaunchDir, stateKey);
    const readRecord = (name: string) =>
      fs.readFileString(path.join(recordDir, name)).pipe(Effect.option);
    const [recordedPid, managed] = yield* Effect.all([readRecord("pid"), readRecord("managed")]);
    if (Option.isNone(recordedPid) || Option.isNone(managed)) continue;
    // A trailing newline is normal; anything else means the file is not a PID.
    const trimmedPid = recordedPid.value.trim();
    if (!/^[0-9]+$/u.test(trimmedPid) || Number(trimmedPid) !== pid) continue;
    if (managed.value.trim() !== "managed") continue;
    matches.push({ pid, stateKey });
  }
  // Several launch records can name one server; the caller clears them all.
  return matches;
});

/**
 * Stop an SSH-launched server and clear the launch records naming it.
 *
 * The removed files mirror the SSH launcher's own stop script; `launcher` and
 * `run-t3.sh` stay, because a reconnecting device reuses them.
 */
export const terminateSshLaunchedServer = Effect.fn("DesktopHomeOwner.terminateSshLaunchedServer")(
  function* (servers: ReadonlyArray<SshLaunchedServer>) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { stateDir } = yield* DesktopEnvironment.DesktopEnvironment;
    const sshLaunchDir = path.join(path.dirname(stateDir), "ssh-launch");
    const [first] = servers;
    if (first === undefined) return false;

    if (isProcessAlive(first.pid)) {
      yield* Effect.sync(() => {
        try {
          process.kill(first.pid, "SIGTERM");
        } catch {
          // Already gone between the liveness check and the signal.
        }
      });
      const exited = yield* Effect.gen(function* () {
        while (isProcessAlive(first.pid)) {
          yield* Effect.sleep(SSH_OWNER_TERMINATE_POLL_INTERVAL);
        }
        return true;
      }).pipe(
        Effect.timeoutOrElse({
          duration: SSH_OWNER_TERMINATE_TIMEOUT,
          orElse: () => Effect.succeed(false),
        }),
      );
      // A server that ignored SIGTERM still holds the lock; leave its record for the SSH launcher.
      if (!exited) return false;
    }

    for (const server of servers) {
      const recordDir = path.join(sshLaunchDir, server.stateKey);
      for (const name of ["pid", "port", "managed"]) {
        yield* fs.remove(path.join(recordDir, name)).pipe(Effect.ignore);
      }
    }
    return true;
  },
);

export const homeOwnedMessage = (owner: Option.Option<HomeOwner>): string =>
  Option.match(owner, {
    onNone: () =>
      m(
        msg(
          "Another T3 Code server, such as the background service, is using this data directory, or an older background service is set up for it. Stop that server or try `t3 update`. If the older launcher cannot update, run `t3 service uninstall` and optionally reinstall with `t3 service install` from a current CLI. Use `npx t3@latest` if `t3` is missing or outdated, and pass `--base-dir` with the service's T3 home to each command. Then reopen T3 Code. You can also set a separate T3CODE_HOME and pair with the running server.",
        ),
      ),
    onSome: (owner) => {
      const variables = {
        pid: String(owner.pid),
        port: String(owner.port),
        version: owner.serverVersion ?? "",
      };
      if (owner.serviceManaged) {
        return owner.serverVersion
          ? m(
              msg(
                "The T3 Code background service is using this T3 home (PID {pid}, port {port}, version {version}). Stop it with `t3 service uninstall`, passing `--base-dir` with this T3 home, and reopen T3 Code. You can also set a separate T3CODE_HOME and pair with the running server.",
              ),
              variables,
            )
          : m(
              msg(
                "The T3 Code background service is using this T3 home (PID {pid}, port {port}). Stop it with `t3 service uninstall`, passing `--base-dir` with this T3 home, and reopen T3 Code. You can also set a separate T3CODE_HOME and pair with the running server.",
              ),
              variables,
            );
      }
      return owner.serverVersion
        ? m(
            msg(
              "Another T3 Code server (for example `t3 serve`, or one started over SSH) is using this T3 home (PID {pid}, port {port}, version {version}). If a T3 Code app on another machine started it over SSH, that app restarts it: remove or disconnect that SSH environment there, or quit that app. Then stop the server, and reopen T3 Code. You can also set a separate T3CODE_HOME and pair with the running server.",
            ),
            variables,
          )
        : m(
            msg(
              "Another T3 Code server (for example `t3 serve`, or one started over SSH) is using this T3 home (PID {pid}, port {port}). If a T3 Code app on another machine started it over SSH, that app restarts it: remove or disconnect that SSH environment there, or quit that app. Then stop the server, and reopen T3 Code. You can also set a separate T3CODE_HOME and pair with the running server.",
            ),
            variables,
          );
    },
  });
