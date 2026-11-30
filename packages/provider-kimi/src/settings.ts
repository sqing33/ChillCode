/**
 * Kimi Code instance settings. Shared by the server driver and the client
 * settings form, so it holds only browser-safe schema code.
 *
 * @module provider-kimi/settings
 */
import {
  CustomModelSetting,
  makeBinaryPathSetting,
  makeProviderSettingsSchema,
  TrimmedString,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const KimiSettings = makeProviderSettingsSchema(
  {
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    binaryPath: makeBinaryPathSetting("kimi").pipe(
      Schema.annotateKey({
        title: "Binary path",
        description:
          "Path to the kimi binary. Kimi Code Desktop runs the same server against ~/.kimi-code, so both see the same sessions.",
        providerSettingsForm: { placeholder: "kimi", clearWhenEmpty: "omit" },
      }),
    ),
    homePath: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "KIMI_CODE_HOME path",
        description:
          "Custom Kimi Code home. Leave empty to share ~/.kimi-code with the CLI and desktop app.",
        providerSettingsForm: { placeholder: "~/.kimi-code", clearWhenEmpty: "omit" },
      }),
    ),
    serverPort: Schema.Number.pipe(
      Schema.withDecodingDefault(Effect.succeed(0)),
      Schema.annotateKey({
        title: "Server port",
        description:
          "Port for the Kimi Code server this instance starts. 0 lets the operating system pick one.",
        providerSettingsForm: { placeholder: "0", clearWhenEmpty: "omit" },
      }),
    ),
    reuseRunningServer: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(true)),
      Schema.annotateKey({
        title: "Reuse a running Kimi server",
        description:
          "Connect to a live server already registered under the home directory (the desktop app's, or another T3 instance's) instead of starting a second one.",
      }),
    ),
    customModels: Schema.Array(CustomModelSetting).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  {
    order: ["binaryPath", "homePath", "serverPort", "reuseRunningServer"],
  },
);
export type KimiSettings = typeof KimiSettings.Type;
