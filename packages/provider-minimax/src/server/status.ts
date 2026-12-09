// MiniMax Code provider snapshot. The version probe stays passive; reading the
// model catalog starts the app-server, which is heavier, so it only runs when
// the probe deadline allows it and never leaves a session behind.
import {
  type ChannelModelEntry,
  type ModelCapabilities,
  type ModelSelection,
  type ProviderOptionDescriptor,
  type ServerProviderModel,
  ProviderDriverKind,
} from "@t3tools/contracts";
import { createModelCapabilities, getModelSelectionStringOptionValue } from "@t3tools/shared/model";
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

import type { MiniMaxSettings } from "../settings.ts";
import { isMiniMaxChannelProviderId, minimaxChannelRoute } from "./channels.ts";
import { makeMiniMaxConnection } from "./connection.ts";
import { asRecord, asString } from "./projection.ts";
import { decodeMiniMaxModels, type MiniMaxModel } from "./protocol.ts";
import { resolveMiniMaxSpawnCommand } from "./spawn.ts";

export const MINIMAX_DRIVER_KIND = ProviderDriverKind.make("minimaxCode");
/** MiniMax's own sentinel for "whatever the account defaults to". */
export const MINIMAX_DEFAULT_MODEL_SLUG = "default";
const MINIMAX_PRESENTATION = {
  displayName: "MiniMax Code",
  showInteractionModeToggle: false,
  reportsContextWindow: true,
  // A rollback opens a fresh native session and replays the kept turns.
  supportsConversationRollback: true,
} as const;

const EMPTY_CAPABILITIES: ModelCapabilities = createModelCapabilities({ optionDescriptors: [] });

/**
 * The app-server lists one row per (channel, model, variant). `model_id` is
 * not unique, so the channel joins the slug; without it same-named rows
 * collapse and a turn routes to whichever channel the app-server defaults to.
 */
export const minimaxModelSlug = (model: MiniMaxModel): string => {
  const variant = model.variant;
  const base =
    variant === undefined || variant.length === 0 ? model.model_id : `${model.model_id}:${variant}`;
  return model.provider_id === undefined || model.provider_id.length === 0
    ? base
    : `${base}@${model.provider_id}`;
};

const minimaxModelName = (model: MiniMaxModel): string => {
  const variant = model.variant;
  const displayName = model.display_name ?? model.model_id;
  const withVariant =
    variant === undefined || variant.length === 0 ? displayName : `${displayName} (${variant})`;
  return model.provider_name === undefined || model.provider_name.length === 0
    ? withVariant
    : `${withVariant} · ${model.provider_name}`;
};

/** The picker ids MiniMax rows expose: an effort level and a context window. */
export const MINIMAX_EFFORT_OPTION_ID = "effort";
export const MINIMAX_CONTEXT_WINDOW_OPTION_ID = "contextWindow";

export interface MiniMaxModelRoute {
  readonly provider_id?: string;
  readonly model_id: string;
  readonly variant?: string;
  readonly thinking?: { readonly effort: string };
  readonly context_limit?: number;
}

/**
 * Splits a slug back into the fields the app-server expects. Sending the slug
 * as `model_id` makes the app-server prepend its default channel, which routes
 * the turn to a channel that may not serve the model at all.
 */
export const parseMiniMaxModelSlug = (slug: string): MiniMaxModelRoute => {
  const channelAt = slug.lastIndexOf("@");
  const providerId = channelAt < 0 ? undefined : slug.slice(channelAt + 1);
  const rest = channelAt < 0 ? slug : slug.slice(0, channelAt);
  const variantAt = rest.indexOf(":");
  const modelId = variantAt < 0 ? rest : rest.slice(0, variantAt);
  const variant = variantAt < 0 ? undefined : rest.slice(variantAt + 1);
  return {
    ...(providerId === undefined || providerId.length === 0 ? {} : { provider_id: providerId }),
    model_id: modelId,
    ...(variant === undefined || variant.length === 0 ? {} : { variant }),
  };
};

const EFFORT_LEVEL_LABELS: Readonly<Record<string, string>> = {
  default: "Default",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
  on: "On",
  off: "Off",
};

const effortLabel = (effort: string): string =>
  EFFORT_LEVEL_LABELS[effort] ?? effort.charAt(0).toUpperCase() + effort.slice(1);

const contextWindowLabel = (tokens: number): string =>
  tokens >= 1_000_000
    ? `${Number((tokens / 1_000_000).toFixed(1))}M`
    : `${Math.round(tokens / 1_000)}K`;

/**
 * The controls a row offers. Every option id is a value the app-server accepts
 * verbatim: it rejects an effort or context window the row does not list by
 * failing the turn, so the picker may only offer what the row reports.
 */
export const minimaxModelCapabilities = (model: MiniMaxModel): ModelCapabilities => {
  const descriptors: ProviderOptionDescriptor[] = [];
  const efforts = model.effort_options ?? [];
  // One level is not a choice, and a control with a single option shows as an empty picker.
  if (efforts.length > 1) {
    const current = model.default_effort ?? model.thinking?.effort;
    descriptors.push({
      id: MINIMAX_EFFORT_OPTION_ID,
      label: "Effort",
      type: "select",
      role: "reasoning",
      options: efforts.map((effort) => ({
        id: effort,
        label: effortLabel(effort),
        ...(effort === model.default_effort ? { isDefault: true } : {}),
      })),
      ...(current === undefined ? {} : { currentValue: current }),
    });
  }
  const windows = model.context_window_options ?? [];
  if (windows.length > 1) {
    const current = model.default_context_limit ?? model.context_limit;
    descriptors.push({
      id: MINIMAX_CONTEXT_WINDOW_OPTION_ID,
      label: "Context window",
      type: "select",
      options: windows.map((tokens) => ({
        id: String(tokens),
        label: contextWindowLabel(tokens),
        ...(tokens === model.default_context_limit ? { isDefault: true } : {}),
      })),
      ...(current === undefined ? {} : { currentValue: String(current) }),
    });
  }
  return createModelCapabilities({ optionDescriptors: descriptors });
};

/** A channel row's effort control, narrowed to the levels its injected provider accepts. */
const minimaxChannelModelCapabilities = (entry: ChannelModelEntry): ModelCapabilities => {
  const efforts = (entry.thinkingLevels ?? []).filter((level) => level !== "none");
  if (efforts.length <= 1) return EMPTY_CAPABILITIES;
  return createModelCapabilities({
    optionDescriptors: [
      {
        id: MINIMAX_EFFORT_OPTION_ID,
        label: "Effort",
        type: "select",
        role: "reasoning",
        options: efforts.map((effort) => ({ id: effort, label: effortLabel(effort) })),
      },
    ],
  });
};

export const minimaxModels = (
  settings: MiniMaxSettings,
  listed: ReadonlyArray<MiniMaxModel> = [],
  channelModels: ReadonlyArray<ChannelModelEntry> = [],
): ReadonlyArray<ServerProviderModel> => {
  const channelEntries = new Map(channelModels.map((entry) => [entry.slug, entry]));
  return providerModelsFromSettings(
    [
      {
        slug: MINIMAX_DEFAULT_MODEL_SLUG,
        name: "Default",
        isCustom: false,
        isDefault: true,
        capabilities: EMPTY_CAPABILITIES,
      },
      // The app-server reports a row per channel T3 injected. Those models are
      // already the channel rows below, so listing them here would offer each twice.
      ...listed
        .filter((model) => !isMiniMaxChannelProviderId(model.provider_id))
        .map((model) => ({
          slug: minimaxModelSlug(model),
          name: minimaxModelName(model),
          isCustom: false,
          capabilities: minimaxModelCapabilities(model),
          ...(model.context_limit === undefined ? {} : { contextWindow: model.context_limit }),
        })),
    ],
    settings.customModels,
    EMPTY_CAPABILITIES,
    channelModels,
    MINIMAX_DRIVER_KIND,
  ).map((model) => {
    const entry = channelEntries.get(model.slug);
    return entry === undefined
      ? model
      : { ...model, capabilities: minimaxChannelModelCapabilities(entry) };
  });
};

/**
 * The `model` body a turn sends, or `undefined` when the app-server should pick.
 * The `default` slug is MiniMax's own sentinel for "whatever the account runs",
 * not a model id: sent as one it routes to a channel that has no such model and
 * the turn fails, so it must reach the app-server as an absent `model`.
 */
export const minimaxModelRoute = (
  selection: ModelSelection | undefined,
  channelModels: ReadonlyArray<ChannelModelEntry> = [],
): MiniMaxModelRoute | undefined => {
  const slug = selection?.model.trim();
  if (slug === undefined || slug.length === 0 || slug === MINIMAX_DEFAULT_MODEL_SLUG) {
    return undefined;
  }
  const effort = getModelSelectionStringOptionValue(selection, MINIMAX_EFFORT_OPTION_ID);
  // A channel row names the channel T3 injected, not a provider the app-server knows.
  const channelRoute = minimaxChannelRoute(slug, channelModels);
  if (channelRoute !== undefined) {
    return { ...channelRoute, ...(effort === undefined ? {} : { thinking: { effort } }) };
  }
  const contextWindow = getModelSelectionStringOptionValue(
    selection,
    MINIMAX_CONTEXT_WINDOW_OPTION_ID,
  );
  const parsedContext = contextWindow === undefined ? Number.NaN : Number(contextWindow);
  return {
    ...parseMiniMaxModelSlug(slug),
    ...(effort === undefined ? {} : { thinking: { effort } }),
    ...(Number.isInteger(parsedContext) && parsedContext > 0
      ? { context_limit: parsedContext }
      : {}),
  };
};

const snapshot = (
  settings: MiniMaxSettings,
  checkedAt: string,
  probe: ProviderProbeResult,
  listed: ReadonlyArray<MiniMaxModel> = [],
  channelModels: ReadonlyArray<ChannelModelEntry> = [],
): ServerProviderDraft =>
  buildServerProvider({
    driver: MINIMAX_DRIVER_KIND,
    presentation: MINIMAX_PRESENTATION,
    enabled: settings.enabled,
    checkedAt,
    probe,
    models: minimaxModels(settings, listed, channelModels),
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
  launch?: {
    /** The prepared data directory, when channel models gave the instance its own. */
    readonly dataDir?: string | undefined;
    /** The instance's channel rows, which the app-server also reports as its own. */
    readonly channelModels?: ReadonlyArray<ChannelModelEntry> | undefined;
  },
) {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  if (!settings.enabled) {
    return snapshot(
      settings,
      checkedAt,
      {
        installed: false,
        version: null,
        status: "warning",
        auth: { status: "unknown" },
        message: "MiniMax Code is disabled in T3 Code settings.",
      },
      [],
      launch?.channelModels,
    );
  }

  const launchEnvironment =
    launch?.dataDir === undefined
      ? environment
      : { ...environment, MINIMAX_DATA_DIR: launch.dataDir };
  const probeEnvironment = providerProbeEnvironment(launchEnvironment);
  const spawnCommand = yield* resolveMiniMaxSpawnCommand(settings.binaryPath, ["--version"], {
    env: probeEnvironment,
  });
  const version = yield* spawnAndCollect(
    settings.binaryPath,
    ChildProcess.make(spawnCommand.command, spawnCommand.args, {
      env: probeEnvironment,
      stdin: "ignore",
      shell: spawnCommand.shell,
    }),
  ).pipe(Effect.result);

  if (Result.isFailure(version)) {
    const missing = isCommandMissingCause(version.failure);
    return snapshot(
      settings,
      checkedAt,
      {
        installed: !missing,
        version: null,
        status: "error",
        auth: { status: "unknown" },
        message: missing
          ? "MiniMax Code (`mcode`) is not installed or not on PATH."
          : "Failed to run `mcode --version`.",
      },
      [],
      launch?.channelModels,
    );
  }

  const reportedVersion = parseCliVersionResult(version.success);
  // The catalog needs the app-server, which is heavier than a version probe; a
  // failure here keeps the version and leaves the model list to the session.
  const probed = yield* makeMiniMaxConnection({
    binaryPath: settings.binaryPath,
    cwd: launchEnvironment["HOME"] ?? ".",
    environment: probeEnvironment,
    region: settings.region,
    ...(launch?.dataDir === undefined ? {} : { dataDir: launch.dataDir }),
  }).pipe(
    Effect.flatMap((connection) =>
      Effect.gen(function* () {
        // A signed-out data directory lists models but refuses every turn, so the
        // account state is part of the status rather than an assumption.
        const account = yield* connection.invoke("account/read").pipe(
          Effect.map((value) => asString(asRecord(value)?.["state"])),
          Effect.orElseSucceed(() => undefined),
        );
        const models = yield* connection
          .call((value) => Option.getOrUndefined(decodeMiniMaxModels(value))?.models, {
            method: "GET",
            path: "/models/list",
          })
          .pipe(
            Effect.map((listed) => listed as ReadonlyArray<MiniMaxModel>),
            Effect.orElseSucceed((): ReadonlyArray<MiniMaxModel> => []),
          );
        return { account, models };
      }).pipe(Effect.ensuring(connection.close)),
    ),
    Effect.scoped,
    Effect.orElseSucceed(() => ({ account: undefined, models: [] as ReadonlyArray<MiniMaxModel> })),
  );

  return snapshot(
    settings,
    checkedAt,
    {
      installed: true,
      version: reportedVersion,
      status: "ready",
      auth:
        probed.account === "authenticated"
          ? { status: "authenticated" }
          : probed.account === undefined
            ? { status: "unknown" }
            : {
                status: "unauthenticated",
                label: "Sign in with MiniMax Code, then refresh this provider.",
              },
    },
    probed.models,
    launch?.channelModels,
  );
});

export type MiniMaxStatusEnv = ChildProcessSpawner.ChildProcessSpawner;
