import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { msg } from "gt-i18n";

import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopHomeOwner from "./DesktopHomeOwner.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";
import { m } from "../i18n/messages.ts";
import { makeComponentLogger } from "../app/DesktopObservability.ts";

const { logInfo, logWarning } = makeComponentLogger("desktop-home-conflict");

// Button order is the dialog's contract; `defaultId` and `cancelId` index into it.
const TAKE_OVER = 0;
const QUIT = 1;
const DISABLE = 2;

/** What startup should do about a T3 home another server owns. */
export type HomeConflictResolution = "proceed" | "quit";

/**
 * Decide what to do when another server owns this T3 home.
 *
 * Only a server the SSH launcher started is stopped: it exists for a remote
 * device's session, and that device reconnects by adopting whatever server ends
 * up owning the home. Any other owner keeps the report-and-quit behavior.
 */
export const resolveHomeOwnershipConflict = Effect.fn("DesktopHomeConflict.resolve")(function* (
  owner: Option.Option<DesktopHomeOwner.HomeOwner>,
) {
  const dialog = yield* ElectronDialog.ElectronDialog;
  const appSettings = yield* DesktopAppSettings.DesktopAppSettings;

  const sshServers = Option.isSome(owner)
    ? yield* DesktopHomeOwner.findSshLaunchedServer(owner.value.pid)
    : [];

  if (sshServers.length === 0) {
    yield* dialog.showErrorBox(
      m(msg("This T3 home is unavailable")),
      DesktopHomeOwner.homeOwnedMessage(owner),
    );
    return "quit" as const;
  }

  const { autoTakeOverSshServer } = yield* appSettings.get;
  if (!autoTakeOverSshServer) {
    yield* logInfo("ssh-launched server owns the home; automatic takeover is off", {
      pid: sshServers[0]?.pid,
    });
    yield* dialog.showErrorBox(
      m(msg("This T3 home is unavailable")),
      DesktopHomeOwner.homeOwnedMessage(owner),
    );
    return "quit" as const;
  }

  // The owner record names the process this would stop, so show it.
  const ownerDetail = Option.match(owner, {
    onNone: () => "",
    onSome: (value) =>
      ` (PID ${value.pid}, port ${value.port}${
        value.serverVersion === undefined ? "" : `, version ${value.serverVersion}`
      })`,
  });

  const choice = yield* dialog.showMessageBox({
    type: "question",
    title: m(msg("This T3 home is unavailable")),
    message: m(msg("A remote device started a service for this T3 home")) + ownerDetail,
    detail: m(
      msg(
        "Take over to stop it and start T3 Code here. The remote device reconnects on its own. Automatic takeover can be turned off in Settings, under Environments, in This app.",
      ),
    ),
    buttons: [m(msg("Take over and start")), m(msg("Quit")), m(msg("Stop asking and quit"))],
    defaultId: TAKE_OVER,
    cancelId: QUIT,
  });

  if (choice.response === DISABLE) {
    yield* appSettings.setAutoTakeOverSshServer(false).pipe(Effect.ignore);
    yield* logInfo("automatic takeover disabled from the conflict dialog");
    return "quit" as const;
  }
  if (choice.response !== TAKE_OVER) return "quit" as const;

  yield* logInfo("taking over a home owned by an ssh-launched server", {
    pid: sshServers[0]?.pid,
    stateKeys: sshServers.map((server) => server.stateKey),
  });
  const stopped = yield* DesktopHomeOwner.terminateSshLaunchedServer(sshServers);
  if (!stopped) {
    yield* logWarning("ssh-launched server did not stop; leaving the home to it", {
      pid: sshServers[0]?.pid,
    });
    yield* dialog.showErrorBox(
      m(msg("This T3 home is unavailable")),
      DesktopHomeOwner.homeOwnedMessage(owner),
    );
    return "quit" as const;
  }

  // The lock is released by the OS when the process exits, but the desktop's
  // own startup path waits on it, so confirm it is actually free.
  const released = yield* DesktopHomeOwner.awaitHomeOwnershipRelease();
  if (!released) {
    yield* logWarning("home ownership lock still held after stopping the ssh-launched server", {
      pid: sshServers[0]?.pid,
    });
    yield* dialog.showErrorBox(
      m(msg("This T3 home is unavailable")),
      DesktopHomeOwner.homeOwnedMessage(owner),
    );
    return "quit" as const;
  }
  return "proceed" as const;
});
