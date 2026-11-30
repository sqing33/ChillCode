// Kimi Code provider snapshot. Reading it must stay passive: the probe reuses a
// running server when one is registered and otherwise starts a short-lived one,
// because Kimi reports models, skills and MCP servers only over its own API.
import {
  type ModelCapabilities,
  type ServerProviderModel,
  type ServerProviderSkill,
  ProviderDriverKind,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { createModelCapabilities } from "@t3tools/shared/model";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";

import {
  buildServerProvider,
  providerModelsFromSettings,
  type ProviderProbeResult,
  type ServerProviderDraft,
  resolveProviderProbeTimeoutMs,
} from "@t3tools/provider-core/server/snapshotProbe";

import type { KimiSettings } from "../settings.ts";
import { decodeKimiModelsEnvelope, makeKimiServer, type KimiServerHandle } from "./server.ts";
import { KimiEnvelope, type KimiModel } from "./protocol.ts";

export const KIMI_DRIVER_KIND = ProviderDriverKind.make("kimiCode");
/** Kimi's own sentinel for "whatever the account defaults to". */
export const KIMI_DEFAULT_MODEL_SLUG = "default";
const KIMI_PRESENTATION = {
  displayName: "Kimi Code",
  showInteractionModeToggle: false,
  reportsContextWindow: true,
} as const;

const EMPTY_CAPABILITIES: ModelCapabilities = createModelCapabilities({ optionDescriptors: [] });
// Starting a server is heavier than a `--version` probe, so the deadline is generous.
const DEFAULT_PROBE_TIMEOUT_MS = 90_000;

interface ProbedKimiServer {
  readonly version: string;
  readonly models: ReadonlyArray<KimiModel>;
  readonly skills: ReadonlyArray<ServerProviderSkill>;
}

/**
 * Kimi serves skills per session (`/api/v1/sessions/{id}/skills`), so the machine
 * snapshot lists plugins instead: those are the user-installed capabilities a
 * new session can use.
 */
const KimiPluginsEnvelope = KimiEnvelope(
  Schema.Struct({
    plugins: Schema.optional(
      Schema.Array(
        Schema.Struct({
          name: Schema.optional(Schema.String),
          id: Schema.optional(Schema.String),
          description: Schema.optional(Schema.String),
          enabled: Schema.optional(Schema.Boolean),
        }),
      ),
    ),
  }),
);
const decodeKimiPluginsEnvelope = Schema.decodeUnknownOption(KimiPluginsEnvelope);

/** Kimi's `max_context_size` becomes the model's context window. */
export const kimiModels = (
  settings: KimiSettings,
  listed: ReadonlyArray<KimiModel>,
): ReadonlyArray<ServerProviderModel> => {
  const models: Array<ServerProviderModel> = [
    {
      slug: KIMI_DEFAULT_MODEL_SLUG,
      name: "Default",
      isCustom: false,
      isDefault: true,
      capabilities: EMPTY_CAPABILITIES,
    },
    ...listed.map((model) => ({
      slug: model.model,
      name: model.display_name ?? model.model,
      isCustom: false,
      capabilities: EMPTY_CAPABILITIES,
      ...(model.max_context_size === undefined ? {} : { contextWindow: model.max_context_size }),
    })),
  ];
  return providerModelsFromSettings(models, settings.customModels, EMPTY_CAPABILITIES);
};

const snapshot = (
  settings: KimiSettings,
  checkedAt: string,
  probe: ProviderProbeResult,
  listed: ReadonlyArray<KimiModel> = [],
  skills: ReadonlyArray<ServerProviderSkill> = [],
): ServerProviderDraft =>
  buildServerProvider({
    driver: KIMI_DRIVER_KIND,
    presentation: KIMI_PRESENTATION,
    enabled: settings.enabled,
    checkedAt,
    probe,
    models: kimiModels(settings, listed),
    skills,
  });

export const buildInitialKimiProviderSnapshot = (settings: KimiSettings) =>
  DateTime.now.pipe(
    Effect.map((now) =>
      snapshot(settings, DateTime.formatIso(now), {
        installed: false,
        version: null,
        status: "warning",
        auth: { status: "unknown" },
        message: "Kimi Code has not been checked yet.",
      }),
    ),
  );

const readModels = (handle: KimiServerHandle) =>
  handle
    .data((value) => Option.getOrUndefined(decodeKimiModelsEnvelope(value)), "/api/v1/models")
    .pipe(
      Effect.map((decoded) => decoded.data?.items ?? []),
      Effect.orElseSucceed((): ReadonlyArray<KimiModel> => []),
    );

const readPlugins = (handle: KimiServerHandle) =>
  handle
    .data((value) => Option.getOrUndefined(decodeKimiPluginsEnvelope(value)), "/api/v1/plugins")
    .pipe(
      Effect.map((decoded): ReadonlyArray<ServerProviderSkill> =>
        (decoded.data?.plugins ?? []).flatMap((plugin) => {
          const name = plugin.name ?? plugin.id;
          if (name === undefined) return [];
          return [
            {
              name,
              ...(plugin.description === undefined ? {} : { description: plugin.description }),
              // Kimi resolves plugins by name from its own catalog.
              path: name,
              scope: "provider",
              enabled: plugin.enabled ?? true,
            },
          ];
        }),
      ),
      Effect.orElseSucceed((): ReadonlyArray<ServerProviderSkill> => []),
    );

/**
 * Reads the machine snapshot. A server that cannot be reached reports an
 * unavailable provider rather than a defect, so Settings can explain why.
 */
export const checkKimiProviderStatus = Effect.fn("checkKimiProviderStatus")(function* (
  settings: KimiSettings,
  environment: NodeJS.ProcessEnv,
) {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  if (!settings.enabled) {
    return snapshot(settings, checkedAt, {
      installed: false,
      version: null,
      status: "warning",
      auth: { status: "unknown" },
      message: "Kimi Code is disabled in T3 Code settings.",
    });
  }

  const timeout = resolveProviderProbeTimeoutMs("KIMI", DEFAULT_PROBE_TIMEOUT_MS, environment);
  const probe = yield* makeKimiServer({
    binaryPath: settings.binaryPath,
    homePath: settings.homePath.length === 0 ? undefined : settings.homePath,
    port: settings.serverPort,
    reuseRunningServer: settings.reuseRunningServer,
    environment,
    cwd: yield* HostProcess.HomeDirectory,
  }).pipe(
    Effect.timeoutOption(timeout),
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.succeed(Option.none<ProbedKimiServer>()),
        onSome: (handle) =>
          Effect.all([readModels(handle), readPlugins(handle)]).pipe(
            Effect.map(([models, skills]) =>
              Option.some<ProbedKimiServer>({ version: handle.version, models, skills }),
            ),
            Effect.ensuring(handle.close),
          ),
      }),
    ),
    Effect.scoped,
    Effect.result,
  );

  if (Result.isFailure(probe) || Option.isNone(probe.success)) {
    const detail = Result.isFailure(probe)
      ? "message" in probe.failure
        ? String(probe.failure.message)
        : "The Kimi Code server could not be reached."
      : "The Kimi Code server did not answer in time.";
    return snapshot(settings, checkedAt, {
      installed: true,
      version: null,
      status: "error",
      auth: { status: "unknown" },
      message: detail,
    });
  }

  const probed = probe.success.value;
  return snapshot(
    settings,
    checkedAt,
    {
      installed: true,
      version: probed.version,
      status: "ready",
      auth: { status: "authenticated" },
    },
    probed.models,
    probed.skills,
  );
});

export type KimiStatusEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | Path.Path
  | HttpClient.HttpClient;
