// MiniMax Code provider snapshot. The version probe stays passive; reading the
// model catalog starts the app-server, which is heavier, so it only runs when
// the probe deadline allows it and never leaves a session behind.
import {
  type ModelCapabilities,
  type ServerProviderModel,
  ProviderDriverKind,
} from "@t3tools/contracts";
import { createModelCapabilities } from "@t3tools/shared/model";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as ChildProcess from "effect/process/ChildProcess";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  buildServerProvider,
  isCommandMissingCause,
  parseCliVersionResult,
  type ProviderProbeResult,
  providerModelsFromSettings,
  providerProbeEnvironment,
  type ServerProviderDraft,
  spawnAndCollect,
} from "@t3tools/provider-core/server/snapshotProbe";
import { resolveSpawnCommand } from "@t3tools/shared/shell";

import type { MiniMaxSettings } from "../settings.ts";
import { makeMiniMaxConnection } from "./connection.ts";
import { decodeMiniMaxModels, type MiniMaxModel } from "./protocol.ts";

export const MINIMAX_DRIVER_KIND = ProviderDriverKind.make("minimaxCode");
/** MiniMax's own sentinel for "whatever the account defaults to". */
export const MINIMAX_DEFAULT_MODEL_SLUG = "default";
const MINIMAX_PRESENTATION = {
  displayName: "MiniMax Code",
  showInteractionModeToggle: false,
  reportsContextWindow: true,
} as const;

const EMPTY_CAPABILITIES: ModelCapabilities = createModelCapabilities({ optionDescriptors: [] });

/** MiniMax reports one row per model variant; the variant becomes the slug suffix. */
export const minimaxModels = (
  settings: MiniMaxSettings,
  listed: ReadonlyArray<MiniMaxModel> = [],
): ReadonlyArray<ServerProviderModel> =>
  providerModelsFromSettings(
    [
      {
        slug: MINIMAX_DEFAULT_MODEL_SLUG,
        name: "Default",
        isCustom: false,
        isDefault: true,
        capabilities: EMPTY_CAPABILITIES,
      },
      ...listed.map((model) => {
        const variant = model.variant;
        const slug =
          variant === undefined || variant.length === 0
            ? model.model_id
            : `${model.model_id}:${variant}`;
        return {
          slug,
          name:
            variant === undefined || variant.length === 0
              ? (model.display_name ?? model.model_id)
              : `${model.display_name ?? model.model_id} (${variant})`,
          isCustom: false,
          capabilities: EMPTY_CAPABILITIES,
          ...(model.context_limit === undefined ? {} : { contextWindow: model.context_limit }),
        };
      }),
    ],
    settings.customModels,
    EMPTY_CAPABILITIES,
  );

const snapshot = (
  settings: MiniMaxSettings,
  checkedAt: string,
  probe: ProviderProbeResult,
  listed: ReadonlyArray<MiniMaxModel> = [],
): ServerProviderDraft =>
  buildServerProvider({
    driver: MINIMAX_DRIVER_KIND,
    presentation: MINIMAX_PRESENTATION,
    enabled: settings.enabled,
    checkedAt,
    probe,
    models: minimaxModels(settings, listed),
  });

export const buildInitialMiniMaxProviderSnapshot = (settings: MiniMaxSettings) =>
  DateTime.now.pipe(
    Effect.map((now) =>
      snapshot(settings, DateTime.formatIso(now), {
        installed: false,
        version: null,
        status: "warning",
        auth: { status: "unknown" },
        message: "MiniMax Code has not been checked yet.",
      }),
    ),
  );

export const checkMiniMaxProviderStatus = Effect.fn("checkMiniMaxProviderStatus")(function* (
  settings: MiniMaxSettings,
  environment: NodeJS.ProcessEnv,
) {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  if (!settings.enabled) {
    return snapshot(settings, checkedAt, {
      installed: false,
      version: null,
      status: "warning",
      auth: { status: "unknown" },
      message: "MiniMax Code is disabled in T3 Code settings.",
    });
  }

  const probeEnvironment = providerProbeEnvironment(environment);
  const spawnCommand = yield* resolveSpawnCommand(settings.binaryPath, ["--version"], {
    env: probeEnvironment,
  });
  const version = yield* spawnAndCollect(
    settings.binaryPath,
    ChildProcess.make(spawnCommand.command, spawnCommand.args, {
      env: probeEnvironment,
      stdin: "ignore",
    }),
  ).pipe(Effect.result);

  if (Result.isFailure(version)) {
    const missing = isCommandMissingCause(version.failure);
    return snapshot(settings, checkedAt, {
      installed: !missing,
      version: null,
      status: "error",
      auth: { status: "unknown" },
      message: missing
        ? "MiniMax Code (`mcode`) is not installed or not on PATH."
        : "Failed to run `mcode --version`.",
    });
  }

  const reportedVersion = parseCliVersionResult(version.success);
  // The catalog needs the app-server, which is heavier than a version probe; a
  // failure here keeps the version and leaves the model list to the session.
  const listed = yield* makeMiniMaxConnection({
    binaryPath: settings.binaryPath,
    cwd: environment["HOME"] ?? ".",
    environment: probeEnvironment,
    region: settings.region,
  }).pipe(
    Effect.flatMap((connection) =>
      connection
        .call((value) => Option.getOrUndefined(decodeMiniMaxModels(value))?.models, {
          method: "GET",
          path: "/models/list",
        })
        .pipe(
          Effect.map((models) => models as ReadonlyArray<MiniMaxModel>),
          Effect.ensuring(connection.close),
        ),
    ),
    Effect.scoped,
    Effect.orElseSucceed((): ReadonlyArray<MiniMaxModel> => []),
  );

  return snapshot(
    settings,
    checkedAt,
    {
      installed: true,
      version: reportedVersion,
      status: "ready",
      auth: { status: "authenticated" },
    },
    listed,
  );
});

export type MiniMaxStatusEnv = ChildProcessSpawner.ChildProcessSpawner;
