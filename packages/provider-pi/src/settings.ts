// Shared with the client settings form; keep schema code browser-safe.
import { CustomModelSetting, makeProviderSettingsSchema, TrimmedString } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/** The CLI driving this instance's Pi RPC protocol. */
export const PiRuntime = Schema.Literals(["pi", "omp"]);
export type PiRuntime = typeof PiRuntime.Type;

export const PiSettings = makeProviderSettingsSchema(
  {
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    runtime: PiRuntime.pipe(
      Schema.withDecodingDefault(Effect.succeed("pi" as const)),
      Schema.annotateKey({
        title: "Runtime",
        description:
          "Which CLI runs this instance. Choose omp for oh-my-pi, which adds background tasks and its own tools.",
        providerSettingsForm: {
          control: "select",
          options: [
            { value: "pi", label: "Pi" },
            { value: "omp", label: "omp (oh-my-pi)" },
          ],
        },
      }),
    ),
    // Empty follows `runtime`; a path the user typed keeps overriding it.
    binaryPath: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Binary path",
        description: "Path to the Pi or omp binary. Leave empty to use the selected runtime.",
        providerSettingsForm: { placeholder: "pi or omp", clearWhenEmpty: "omit" },
      }),
    ),
    launchArgs: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Launch arguments",
        description: "Additional CLI arguments passed to pi --mode rpc on session start.",
        providerSettingsForm: { clearWhenEmpty: "omit" },
      }),
    ),
    customModels: Schema.Array(CustomModelSetting).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  {
    order: ["runtime", "binaryPath", "launchArgs"],
  },
);
export type PiSettings = typeof PiSettings.Type;

/** The binary to spawn: the user's own path, else the selected runtime's command. */
export function resolvePiCommand(settings: Pick<PiSettings, "runtime" | "binaryPath">): string {
  return settings.binaryPath.length > 0 ? settings.binaryPath : settings.runtime;
}
