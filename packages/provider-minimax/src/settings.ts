/**
 * MiniMax Code instance settings. Shared by the server driver and the client
 * settings form, so it holds only browser-safe schema code.
 *
 * @module provider-minimax/settings
 */
import {
  CustomModelSetting,
  makeBinaryPathSetting,
  makeProviderSettingsSchema,
  TrimmedString,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const MiniMaxSettings = makeProviderSettingsSchema(
  {
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    binaryPath: makeBinaryPathSetting("mcode").pipe(
      Schema.annotateKey({
        title: "Binary path",
        description:
          "Path to the mcode binary. The CLI and MiniMax Code Desktop share ~/.minimax; T3 Code shares it too unless this instance uses channel models.",
        providerSettingsForm: { placeholder: "mcode", clearWhenEmpty: "omit" },
      }),
    ),
    homePath: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "MINIMAX_DATA_DIR path",
        description:
          "Custom MiniMax Code data directory. Leave empty to share the desktop app's ~/.minimax. With channel models, T3 Code uses its own directory here instead.",
        providerSettingsForm: { placeholder: "~/.minimax", clearWhenEmpty: "omit" },
      }),
    ),
    region: Schema.Literals(["cn", "global"]).pipe(
      Schema.withDecodingDefault(Effect.succeed("cn")),
      Schema.annotateKey({
        title: "Account region",
        description: "Account region the app-server authenticates against.",
        providerSettingsForm: {
          control: "select",
          options: [
            { value: "cn", label: "China (agent.minimax.cn)" },
            { value: "global", label: "Global (agent.minimax.io)" },
          ],
        },
      }),
    ),
    /**
     * Optional on purpose: an unset value keeps the app-server's own default
     * (`remote-oauth`), so the first option is "not sent" rather than a value.
     */
    authMode: Schema.optionalKey(Schema.Literals(["remote-oauth", "desktop"])).pipe(
      Schema.annotateKey({
        title: "Sign-in mode",
        description:
          "How the app-server authenticates. Leave on Default to keep the app-server's own default (remote-oauth).",
        providerSettingsForm: {
          control: "select",
          options: [
            { value: "remote-oauth", label: "Default (remote-oauth)" },
            { value: "desktop", label: "Desktop" },
          ],
          clearWhenEmpty: "omit",
        },
      }),
    ),
    customModels: Schema.Array(CustomModelSetting).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  {
    order: ["binaryPath", "homePath", "region", "authMode"],
  },
);
export type MiniMaxSettings = typeof MiniMaxSettings.Type;
