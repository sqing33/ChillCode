/**
 * ZCode instance settings. Shared by the server driver and the client settings
 * form, so it holds only browser-safe schema code.
 *
 * @module provider-zcode/settings
 */
import {
  CustomModelSetting,
  makeBinaryPathSetting,
  makeProviderSettingsSchema,
  TrimmedString,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/**
 * `session/setModel` requires both `providerId` and `modelId`. This is the
 * provider ZCode's own `defaultModelSelection` uses out of the box.
 */
export const ZCODE_DEFAULT_PROVIDER_ID = "new-provider";

/**
 * ZCode rejects a model selection whose registry entry declares reasoning
 * levels unless one is named. `max` is what its own config uses.
 */
export const ZCODE_DEFAULT_REASONING_LEVEL = "max";

export const ZCodeSettings = makeProviderSettingsSchema(
  {
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    binaryPath: makeBinaryPathSetting("zcode").pipe(
      Schema.annotateKey({
        title: "Binary path",
        description:
          "Path to the zcode binary. ZCode Desktop ships this same bundle and shares ~/.zcode, so sessions are the same in both.",
        providerSettingsForm: { placeholder: "zcode", clearWhenEmpty: "omit" },
      }),
    ),
    homePath: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "ZCODE_DATA_BASE_DIR path",
        description:
          "Custom ZCode data directory. Leave empty to share ~/.zcode with the CLI and desktop app.",
        providerSettingsForm: { placeholder: "~/.zcode", clearWhenEmpty: "omit" },
      }),
    ),
    providerId: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed(ZCODE_DEFAULT_PROVIDER_ID)),
      Schema.annotateKey({
        title: "Provider ID",
        description:
          "The ZCode provider that serves the selected models. ZCode's own config calls it `providerId` in defaultModelSelection.",
        providerSettingsForm: { placeholder: ZCODE_DEFAULT_PROVIDER_ID, clearWhenEmpty: "omit" },
      }),
    ),
    customModels: Schema.Array(CustomModelSetting).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  {
    order: ["binaryPath", "homePath", "providerId"],
  },
);
export type ZCodeSettings = typeof ZCodeSettings.Type;

/**
 * What `ZCODE_DATA_BASE_DIR` must hold for a configured home: ZCode keeps its data in `.zcode`
 * under that base, so a path that already names the directory loses its last segment.
 */
export function zcodeDataBaseDir(homePath: string): string {
  return homePath.replace(/[\\/]\.zcode$/, "");
}
