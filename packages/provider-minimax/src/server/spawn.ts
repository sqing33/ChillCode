// `pnpm add -g @minimax-ai/code` installs `mcode` as a launcher that re-execs
// node on the package's cli.js. A launcher started without a console hands its
// child a new visible one, so every probe and session flashes a terminal
// window; running node on the script the launcher names skips that process.
// @effect-diagnostics nodeBuiltinImport:off
import * as Effect from "effect/Effect";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  resolveSpawnCommand,
  type ResolvedSpawnCommand,
  type SpawnCommandOptions,
} from "@t3tools/shared/shell";

/** The launcher's own cmd shim: `"%~dp0\node.exe" "%~dp0\<script>" %*`. */
const NODE_SHIM_SCRIPT = /"%~dp0\\node\.exe"\s+"%~dp0\\([^"]+)"\s+%\*/i;

function readFileSyncOrUndefined(filePath: string): string | undefined {
  try {
    return NodeFS.readFileSync(filePath, "utf8");
  } catch {
    return undefined;
  }
}

function isFileSync(filePath: string): boolean {
  try {
    return NodeFS.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/**
 * The node and script an `.exe` launcher stands for, read from the cmd shim
 * beside it. Undefined leaves the launcher in place.
 */
export const miniMaxLauncherTarget = (
  executable: string,
  readFile: (filePath: string) => string | undefined = readFileSyncOrUndefined,
  isFile: (filePath: string) => boolean = isFileSync,
): { readonly node: string; readonly script: string } | undefined => {
  const path = NodePath.win32;
  const extension = path.extname(executable);
  if (extension.toLowerCase() !== ".exe") return undefined;
  const directory = path.dirname(executable);
  const shim = readFile(path.join(directory, `${path.basename(executable, extension)}.cmd`));
  const script = NODE_SHIM_SCRIPT.exec(shim ?? "")?.[1];
  if (script === undefined) return undefined;
  const scriptPath = path.join(directory, script);
  if (!isFile(scriptPath)) return undefined;
  // The shim prefers the node it ships beside itself, then node from PATH.
  const siblingNode = path.join(directory, "node.exe");
  return { node: isFile(siblingNode) ? siblingNode : "node", script: scriptPath };
};

export const resolveMiniMaxSpawnCommand = Effect.fnUntraced(function* (
  binaryPath: string,
  args: ReadonlyArray<string>,
  options: SpawnCommandOptions = {},
): Effect.fn.Return<ResolvedSpawnCommand> {
  const resolved = yield* resolveSpawnCommand(binaryPath, args, options);
  if ((yield* HostProcess.Platform) !== "win32") return resolved;
  const target = miniMaxLauncherTarget(resolved.command);
  if (target === undefined) return resolved;
  const node = yield* resolveSpawnCommand(target.node, [target.script, ...args], options);
  return { command: node.command, args: node.args, shell: node.shell };
});
