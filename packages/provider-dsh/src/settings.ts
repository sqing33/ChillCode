/**
 * DSH instance settings. Shared by the server driver and the client settings
 * form, so it holds only browser-safe schema code.
 *
 * @module provider-dsh/settings
 */
import {
  CustomModelSetting,
  makeBinaryPathSetting,
  makeProviderSettingsSchema,
  TrimmedString,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const DshSettings = makeProviderSettingsSchema(
  {
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    binaryPath: makeBinaryPathSetting("dsh").pipe(
      Schema.annotateKey({
        title: "Binary path",
        description:
          "Path to the dsh binary. DeepSeek Harness ships this runtime and shares ~/.dsh, so sessions are the same in the desktop app.",
        providerSettingsForm: { placeholder: "dsh", clearWhenEmpty: "omit" },
      }),
    ),
    mobileHostBinaryPath: makeBinaryPathSetting("dsh-mobile-plugin").pipe(
      Schema.annotateKey({
        title: "Mobile host binary",
        description:
          "Path to the dsh-mobile-plugin host, which serves the /api/mobile/v1 surface this driver speaks. Install it with `npm install -g dsh-mobile-plugin`.",
        providerSettingsForm: { placeholder: "dsh-mobile-plugin", clearWhenEmpty: "omit" },
      }),
    ),
    homePath: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "DSH_HOME path",
        description:
          "Custom DeepSeek Harness home. Leave empty to share ~/.dsh with the CLI and desktop app.",
        providerSettingsForm: { placeholder: "~/.dsh", clearWhenEmpty: "omit" },
      }),
    ),
    /**
     * Drive DSH through T3 Code's own host plugin instead of the mobile API.
     * The plugin needs no paired device credential and no registered workspace,
     * and exposes the host's own session events.
     */
    nativeHost: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(true)),
      Schema.annotateKey({
        title: "Use T3's own host plugin",
        description:
          "Drive DSH through t3-dsh-host, which calls the host's own session service. Turn this off to use the mobile API, which needs a paired device credential.",
      }),
    ),
    deviceCredential: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Device credential",
        description:
          "Paired device credential for the mobile API. Mint one with `dsh-mobile-plugin-pair` and paste it here.",
        providerSettingsForm: {
          control: "password",
          placeholder: "Paste paired credential",
          clearWhenEmpty: "omit",
        },
      }),
    ),
    hostPort: Schema.Number.pipe(
      Schema.withDecodingDefault(Effect.succeed(0)),
      Schema.annotateKey({
        title: "Host port",
        description:
          "Port the mobile host listens on. 0 lets the operating system pick one; the default DSH mobile port is 51887.",
        providerSettingsForm: { placeholder: "0", clearWhenEmpty: "omit" },
      }),
    ),
    customModels: Schema.Array(CustomModelSetting).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  {
    order: [
      "binaryPath",
      "nativeHost",
      "mobileHostBinaryPath",
      "homePath",
      "deviceCredential",
      "hostPort",
    ],
  },
);
export type DshSettings = typeof DshSettings.Type;
