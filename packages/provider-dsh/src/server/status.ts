// DSH provider snapshot. The version probe runs `dsh --version`, which stays
// passive; the model catalog needs the mobile host, so it only runs when a
// device credential is configured.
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
import * as HttpClient from "effect/http/HttpClient";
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

import type { DshSettings } from "../settings.ts";
import { makeDshHost } from "./host.ts";
import { decodeDshModels, type DshModelGroup } from "./protocol.ts";

export const DSH_DRIVER_KIND = ProviderDriverKind.make("dsh");
/** DSH's own sentinel for "whatever the profile defaults to". */
export const DSH_DEFAULT_MODEL_SLUG = "default";
const DSH_PRESENTATION = {
  displayName: "DSH",
  showInteractionModeToggle: false,
  reportsContextWindow: true,
} as const;

const EMPTY_CAPABILITIES: ModelCapabilities = createModelCapabilities({ optionDescriptors: [] });

/** `/llm/models` groups models by provider, so each row carries its provider. */
export const dshModels = (
  settings: DshSettings,
  groups: ReadonlyArray<DshModelGroup> = [],
): ReadonlyArray<ServerProviderModel> =>
  providerModelsFromSettings(
    [
      {
        slug: DSH_DEFAULT_MODEL_SLUG,
        name: "Default",
        isCustom: false,
        isDefault: true,
        capabilities: EMPTY_CAPABILITIES,
      },
      ...groups.flatMap((group) =>
        (group.models ?? []).flatMap((model) => {
          if (model.id === undefined) return [];
          return [
            {
              slug: model.id,
              name: model.name ?? model.id,
              isCustom: false,
              capabilities: EMPTY_CAPABILITIES,
              ...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow }),
              ...((group.displayName ?? group.provider) === undefined
                ? {}
                : { subProvider: group.displayName ?? group.provider }),
            },
          ];
        }),
      ),
    ],
    settings.customModels,
    EMPTY_CAPABILITIES,
  );

const snapshot = (
  settings: DshSettings,
  checkedAt: string,
  probe: ProviderProbeResult,
  groups: ReadonlyArray<DshModelGroup> = [],
): ServerProviderDraft =>
  buildServerProvider({
    driver: DSH_DRIVER_KIND,
    presentation: DSH_PRESENTATION,
    enabled: settings.enabled,
    checkedAt,
    probe,
    models: dshModels(settings, groups),
  });

export const buildInitialDshProviderSnapshot = (settings: DshSettings) =>
  DateTime.now.pipe(
    Effect.map((now) =>
      snapshot(settings, DateTime.formatIso(now), {
        installed: false,
        version: null,
        status: "warning",
        auth: { status: "unknown" },
        message: "DSH has not been checked yet.",
      }),
    ),
  );

export const checkDshProviderStatus = Effect.fn("checkDshProviderStatus")(function* (
  settings: DshSettings,
  environment: NodeJS.ProcessEnv,
) {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  if (!settings.enabled) {
    return snapshot(settings, checkedAt, {
      installed: false,
      version: null,
      status: "warning",
      auth: { status: "unknown" },
      message: "DSH is disabled in T3 Code settings.",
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
      message: missing ? "DSH is not installed or not on PATH." : "Failed to run `dsh --version`.",
    });
  }

  const reportedVersion = parseCliVersionResult(version.success);
  if (settings.deviceCredential.length === 0) {
    // Without a credential the mobile host refuses every route, so the snapshot
    // reports the CLI version and asks for pairing rather than failing hard.
    return snapshot(settings, checkedAt, {
      installed: true,
      version: reportedVersion,
      status: "warning",
      auth: { status: "unauthenticated" },
      message:
        "DSH needs a paired device credential. Run `dsh-mobile-plugin-pair` and paste it into this instance's settings.",
    });
  }

  const listed = yield* makeDshHost({
    binaryPath: settings.mobileHostBinaryPath,
    cwd: environment["HOME"] ?? ".",
    environment: probeEnvironment,
    deviceCredential: settings.deviceCredential,
    port: settings.hostPort,
  }).pipe(
    Effect.flatMap((host) =>
      host
        .call((value) => Option.getOrUndefined(decodeDshModels(value))?.groups, {
          method: "GET",
          path: "/llm/models",
        })
        .pipe(
          Effect.map((groups) => groups ?? []),
          Effect.ensuring(host.close),
        ),
    ),
    Effect.scoped,
    Effect.orElseSucceed((): ReadonlyArray<DshModelGroup> => []),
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

export type DshStatusEnv = ChildProcessSpawner.ChildProcessSpawner | HttpClient.HttpClient;
