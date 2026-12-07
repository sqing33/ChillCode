import { describe, expect, it } from "@effect/vitest";

import { miniMaxLauncherTarget } from "./spawn.ts";

const PNPM_SHIM = [
  "@SETLOCAL",
  '@IF EXIST "%~dp0\\node.exe" (',
  '  "%~dp0\\node.exe"  "%~dp0\\..\\global\\v11\\abc\\node_modules\\@minimax-ai\\code\\cli.js" %*',
  ") ELSE (",
  "  @SET PATHEXT=%PATHEXT:;.JS;=;%",
  '  node  "%~dp0\\..\\global\\v11\\abc\\node_modules\\@minimax-ai\\code\\cli.js" %*',
  ")",
].join("\r\n");

const files = (present: ReadonlyArray<string>) => (filePath: string) =>
  present.includes(filePath.toLowerCase());

describe("miniMaxLauncherTarget", () => {
  it("runs node on the script the launcher stands for", () => {
    const target = miniMaxLauncherTarget(
      "C:\\Users\\dev\\AppData\\Local\\pnpm\\bin\\mcode.exe",
      (shimPath) => (shimPath.toLowerCase().endsWith("mcode.cmd") ? PNPM_SHIM : undefined),
      files([
        "c:\\users\\dev\\appdata\\local\\pnpm\\bin\\node.exe",
        "c:\\users\\dev\\appdata\\local\\pnpm\\global\\v11\\abc\\node_modules\\@minimax-ai\\code\\cli.js",
      ]),
    );

    expect(target).toEqual({
      node: "C:\\Users\\dev\\AppData\\Local\\pnpm\\bin\\node.exe",
      script:
        "C:\\Users\\dev\\AppData\\Local\\pnpm\\global\\v11\\abc\\node_modules\\@minimax-ai\\code\\cli.js",
    });
  });

  it("falls back to node from PATH when the launcher ships none", () => {
    const target = miniMaxLauncherTarget(
      "C:\\bin\\mcode.exe",
      () => PNPM_SHIM,
      files(["c:\\global\\v11\\abc\\node_modules\\@minimax-ai\\code\\cli.js"]),
    );

    expect(target?.node).toBe("node");
  });

  it("leaves a binary that is not a launcher alone", () => {
    expect(
      miniMaxLauncherTarget(
        "C:\\bin\\mcode.exe",
        () => undefined,
        () => true,
      ),
    ).toBeUndefined();
    expect(
      miniMaxLauncherTarget(
        "C:\\bin\\mcode.cmd",
        () => PNPM_SHIM,
        () => true,
      ),
    ).toBeUndefined();
    // The shim names a script an uninstall already removed.
    expect(
      miniMaxLauncherTarget(
        "C:\\bin\\mcode.exe",
        () => PNPM_SHIM,
        () => false,
      ),
    ).toBeUndefined();
  });
});
