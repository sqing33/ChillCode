import {
  type ChannelModelEntry,
  type CustomModelSetting,
  ProviderDriverKind,
  type ModelCapabilities,
  type ProviderOptionDescriptor,
  type RuntimeMode,
  type SelectProviderOptionDescriptor,
  type ServerProvider,
  type ServerProviderAuth,
  type ServerProviderSkill,
  type ServerProviderSlashCommand,
  type ServerProviderModel,
  type ServerProviderUpdateRequiredModel,
  ServerProviderState,
  ServerProviderUsageLimits,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { readCustomModelEntries } from "@t3tools/shared/model";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { createProviderVersionAdvisory } from "./maintenanceResolver.ts";
import { collectUint8StreamText } from "./collectStreamText.ts";

const WINDOWS_COMMAND_NOT_FOUND_PATTERNS = [
  /is not recognized as an internal or external command/i,
  /n.o . reconhecido como um comando interno/i,
  /non . riconosciuto come comando interno o esterno/i,
  /n.est pas reconnu en tant que commande interne/i,
  /no se reconoce como un comando interno o externo/i,
  /wird nicht als interner oder externer befehl/i,
] as const;

export const isWindowsCommandNotFound = Effect.fn("isWindowsCommandNotFound")(function* (
  code: number | null,
  stderr: string,
) {
  const platform = yield* HostProcess.Platform;
  if (platform !== "win32") return false;
  if (code === 9009) return true;
  return WINDOWS_COMMAND_NOT_FOUND_PATTERNS.some((pattern) => pattern.test(stderr));
});

export const DEFAULT_TIMEOUT_MS = 4_000;
export const AUTH_PROBE_TIMEOUT_MS = 10_000;

export const resolveProviderProbeTimeoutMs = (
  provider: string,
  defaultTimeoutMs: number,
  environment: NodeJS.ProcessEnv = process.env,
): number => {
  const timeoutMs = Number(environment[`T3CODE_${provider.toUpperCase()}_PROBE_TIMEOUT_MS`]);
  // Overrides only extend: callers nest these deadlines and size optional work inside them
  // against the defaults. Node timers overflow above a signed 32-bit delay.
  return Number.isInteger(timeoutMs) && timeoutMs > defaultTimeoutMs && timeoutMs <= 2_147_483_647
    ? timeoutMs
    : defaultTimeoutMs;
};

export const COMPACT_SLASH_COMMAND = {
  name: "compact",
  description: "Summarize the conversation and reduce context usage",
} satisfies ServerProviderSlashCommand;

export interface CommandResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly code: number;
}

export class ProviderCommandNotFoundError extends Schema.TaggedError<ProviderCommandNotFoundError>()(
  "ProviderCommandNotFoundError",
  {
    binaryPath: Schema.String,
    exitCode: Schema.Number,
    stdoutLength: Schema.Number,
    stderrLength: Schema.Number,
  },
) {
  override get message(): string {
    return `Provider command ${this.binaryPath} was not found (exit code ${this.exitCode}).`;
  }
}

const isProviderCommandNotFoundError = Schema.is(ProviderCommandNotFoundError);

export class ProviderProbeOutputLimitError extends Schema.TaggedError<
  ProviderProbeOutputLimitError,
  { readonly brand: unique symbol }
>()("ProviderProbeOutputLimitError", {
  stream: Schema.Literals(["stdout", "stderr"]),
  maxBytes: Schema.Number,
}) {
  override get message(): string {
    return `Provider status check produced too much ${this.stream} (limit ${this.maxBytes} bytes). Check the configured executable or wrapper in this environment's terminal.`;
  }
}

export interface ProviderProbeResult {
  readonly installed: boolean;
  readonly version: string | null;
  readonly status: Exclude<ServerProviderState, "disabled">;
  readonly auth: ServerProviderAuth;
  readonly message?: string;
  readonly usageLimits?: ServerProviderUsageLimits;
}

export interface ServerProviderPresentation {
  readonly displayName: string;
  readonly badgeLabel?: string;
  readonly showInteractionModeToggle?: boolean;
  readonly reportsContextWindow?: boolean;
  readonly supportedRuntimeModes?: ReadonlyArray<RuntimeMode>;
  readonly supportsConversationRollback?: boolean;
}

export type ServerProviderDraft = Omit<ServerProvider, "instanceId" | "driver">;

export function nonEmptyTrimmed(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function isCommandMissingCause(error: unknown): boolean {
  if (isProviderCommandNotFoundError(error)) return true;
  return error instanceof PlatformError.PlatformError && error.reason._tag === "NotFound";
}

/**
 * Environment for background status probes. A mise shim for a missing tool would otherwise
 * download it on every refresh and leave a partial download behind when the probe times out.
 * Sessions and user-started commands keep the plain environment, so mise still installs there.
 */
export function providerProbeEnvironment(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...environment, MISE_OFFLINE: "1" };
}

// A timed-out probe interrupts the child with SIGTERM and then waits for it to exit,
// so a CLI that ignores SIGTERM would hold the caller's timeout open without this.
const PROBE_FORCE_KILL_AFTER = "1 second";
const MAX_PROBE_OUTPUT_BYTES = 8 * 1024 * 1024;

function withProbeForceKill(command: ChildProcess.Command): ChildProcess.Command {
  if (!ChildProcess.isStandardCommand(command) || command.options.forceKillAfter !== undefined) {
    return command;
  }
  return ChildProcess.make(command.command, command.args, {
    ...command.options,
    forceKillAfter: PROBE_FORCE_KILL_AFTER,
  });
}

export const spawnAndCollect = Effect.fn("snapshotProbe.spawnAndCollect")(function* (
  binaryPath: string,
  command: ChildProcess.Command,
  options?: { readonly maxStdoutBytes: number },
) {
  const maxStdoutBytes = options?.maxStdoutBytes ?? MAX_PROBE_OUTPUT_BYTES;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(withProbeForceKill(command));
  const [stdout, stderr, exitCode] = yield* Effect.all(
    [
      collectUint8StreamText({ stream: child.stdout, maxBytes: maxStdoutBytes }),
      collectUint8StreamText({ stream: child.stderr, maxBytes: MAX_PROBE_OUTPUT_BYTES }),
      child.exitCode.pipe(Effect.map(Number)),
    ],
    { concurrency: "unbounded" },
  );

  const oversized = stdout.truncated ? "stdout" : stderr.truncated ? "stderr" : undefined;
  if (oversized !== undefined) {
    return yield* new ProviderProbeOutputLimitError({
      stream: oversized,
      maxBytes: oversized === "stdout" ? maxStdoutBytes : MAX_PROBE_OUTPUT_BYTES,
    });
  }
  const result: CommandResult = { stdout: stdout.text, stderr: stderr.text, code: exitCode };
  if (yield* isWindowsCommandNotFound(exitCode, stderr.text)) {
    return yield* new ProviderCommandNotFoundError({
      binaryPath,
      exitCode,
      stdoutLength: stdout.text.length,
      stderrLength: stderr.text.length,
    });
  }
  return result;
}, Effect.scoped);

export function parseGenericCliVersion(output: string): string | null {
  // Consume v before the digits; v2 has no internal word boundary.
  const match = output.match(/\bv?(\d+\.\d+\.\d+)\b/);
  return match?.[1] ?? null;
}

/** A failed `--version` run reports no version: its output can be a wrapper's, such as mise's. */
export function parseCliVersionResult(
  result: CommandResult,
  parse: (output: string) => string | null = parseGenericCliVersion,
): string | null {
  return result.code === 0 ? parse(`${result.stdout}\n${result.stderr}`) : null;
}

export function providerModelsFromSettings(
  builtInModels: ReadonlyArray<ServerProviderModel>,
  customModels: ReadonlyArray<CustomModelSetting>,
  customModelCapabilities: ModelCapabilities | null,
  channelModels: ReadonlyArray<ChannelModelEntry> = [],
  channelDriver?: ProviderDriverKind,
): ReadonlyArray<ServerProviderModel> {
  const entries = readCustomModelEntries(customModels);
  const channelRows: ServerProviderModel[] = channelModels.map((entry) => ({
    slug: entry.slug,
    name: entry.name ?? entry.modelId,
    channelId: entry.channelId,
    isCustom: true,
    capabilities: channelModelCapabilities(
      entry,
      customModelCapabilities,
      channelReasoningControl(channelDriver ?? CODEX_DRIVER_KIND),
    ),
  }));
  if (entries.length === 0) return [...builtInModels, ...channelRows];

  const nameOverrides = new Map(
    entries.filter((entry) => entry.name !== entry.slug).map((entry) => [entry.slug, entry.name]),
  );
  const resolvedBuiltInModels = builtInModels.map((model) => {
    const name = nameOverrides.get(model.slug);
    if (!name) return model;
    const { shortName: _shortName, ...rest } = model;
    return { ...rest, name };
  });
  const seen = new Set([
    ...resolvedBuiltInModels.map((model) => model.slug),
    ...channelRows.map((model) => model.slug),
  ]);
  const customEntries: ServerProviderModel[] = [];

  for (const entry of entries) {
    if (seen.has(entry.slug)) {
      continue;
    }
    seen.add(entry.slug);
    customEntries.push({
      slug: entry.slug,
      name: entry.name,
      isCustom: true,
      capabilities: entry.capabilities ?? customModelCapabilities,
    });
  }

  return [...resolvedBuiltInModels, ...customEntries, ...channelRows];
}

/**
 * A channel row's capabilities. The agent's own reasoning control is narrowed to the levels the row
 * allows; a row whose agent offers none keeps its levels as a control of its own, in that agent's
 * wording, so the picker can still offer what the user chose.
 */
function channelModelCapabilities(
  entry: ChannelModelEntry,
  fallback: ModelCapabilities | null,
  reasoning: { readonly id: string; readonly label: string },
): ModelCapabilities | null {
  const levels = entry.thinkingLevels;
  if (levels === undefined || levels.length === 0) return fallback;
  const allowed = new Set<string>(levels);
  const descriptors: ReadonlyArray<ProviderOptionDescriptor> = fallback?.optionDescriptors ?? [];
  const kept: ProviderOptionDescriptor[] = [];
  let keepsReasoning = false;
  for (const descriptor of descriptors) {
    if (!isReasoningSelect(descriptor)) {
      kept.push(descriptor);
      continue;
    }
    const options = descriptor.options.filter((option) => allowed.has(effortLevelId(option.id)));
    // A control left with nothing to choose would show as an empty picker; the row's own replaces it.
    if (options.length === 0) continue;
    kept.push({ ...descriptor, options });
    keepsReasoning = true;
  }
  if (keepsReasoning) return { optionDescriptors: kept };
  return {
    optionDescriptors: [
      ...kept,
      {
        id: reasoning.id,
        label: reasoning.label,
        type: "select",
        role: "reasoning",
        options: CHANNEL_THINKING_LEVELS.filter((level) => allowed.has(level)).map((level) => ({
          id: level as string,
          label: CHANNEL_THINKING_LEVEL_LABELS[level] ?? level,
        })),
      },
    ],
  };
}

/** Channel rows offer the presets `none/low/medium/high/xhigh/max`; agents name their own levels. */
const CHANNEL_THINKING_LEVELS = ["none", "low", "medium", "high", "xhigh", "max"] as const;
const CHANNEL_THINKING_LEVEL_LABELS: Readonly<Record<string, string>> = {
  none: "None",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
};
const CODEX_DRIVER_KIND = ProviderDriverKind.make("codex");

/** Reasoning control ids agents use, for the ones that do not mark themselves with `role`. */
const REASONING_OPTION_IDS: ReadonlySet<string> = new Set([
  "effort",
  "reasoningEffort",
  "reasoning",
  "reasoning_effort",
  "thinking",
  "thinking_level",
  "thought_level",
  "variant",
]);

const isReasoningSelect = (
  descriptor: ProviderOptionDescriptor,
): descriptor is SelectProviderOptionDescriptor =>
  descriptor.type === "select" &&
  (descriptor.role === "reasoning" || REASONING_OPTION_IDS.has(descriptor.id));

/** The reasoning control an agent names, so a channel row's levels reach that agent's own option. */
function channelReasoningControl(driver: ProviderDriverKind): {
  readonly id: string;
  readonly label: string;
} {
  return driver === "codex"
    ? { id: "reasoningEffort", label: "Reasoning" }
    : { id: "effort", label: "Reasoning" };
}

function effortLevelId(optionId: string): string {
  if (optionId === "off" || optionId === "default") return "none";
  if (optionId === "minimal") return "low";
  return optionId;
}

export function buildSelectOptionDescriptor(input: {
  readonly id: string;
  readonly label: string;
  readonly options:
    | ReadonlyArray<{
        value: string;
        label: string;
        description?: string | undefined;
        isDefault?: boolean | undefined;
      }>
    | undefined;
  readonly description?: string;
  readonly promptInjectedValues?: ReadonlyArray<string>;
}) {
  const options = (input.options ?? []).map((option) => ({
    id: option.value,
    label: option.label,
    ...(option.description ? { description: option.description } : {}),
    ...(option.isDefault ? { isDefault: true } : {}),
  }));
  const currentValue = options.find((option) => option.isDefault)?.id;
  return {
    id: input.id,
    label: input.label,
    type: "select" as const,
    options,
    ...(currentValue ? { currentValue } : {}),
    ...(input.description ? { description: input.description } : {}),
    ...(input.promptInjectedValues && input.promptInjectedValues.length > 0
      ? { promptInjectedValues: [...input.promptInjectedValues] }
      : {}),
  };
}

export function buildBooleanOptionDescriptor(input: {
  readonly id: string;
  readonly label: string;
  readonly currentValue?: boolean;
  readonly description?: string;
}) {
  return {
    id: input.id,
    label: input.label,
    type: "boolean" as const,
    ...(input.description ? { description: input.description } : {}),
    ...(typeof input.currentValue === "boolean" ? { currentValue: input.currentValue } : {}),
  };
}

export function buildServerProvider(input: {
  driver?: ProviderDriverKind;
  presentation: ServerProviderPresentation;
  enabled: boolean;
  checkedAt: string;
  models: ReadonlyArray<ServerProviderModel>;
  updateRequiredModels?: ReadonlyArray<ServerProviderUpdateRequiredModel>;
  slashCommands?: ReadonlyArray<ServerProviderSlashCommand>;
  skills?: ReadonlyArray<ServerProviderSkill>;
  probe: ProviderProbeResult;
}): ServerProviderDraft {
  const versionAdvisory = input.driver
    ? createProviderVersionAdvisory({
        driver: input.driver,
        currentVersion: input.probe.version,
        checkedAt: input.checkedAt,
      })
    : undefined;
  return {
    displayName: input.presentation.displayName,
    ...(typeof input.presentation.supportsConversationRollback === "boolean"
      ? { supportsConversationRollback: input.presentation.supportsConversationRollback }
      : {}),
    ...(input.presentation.badgeLabel ? { badgeLabel: input.presentation.badgeLabel } : {}),
    ...(typeof input.presentation.showInteractionModeToggle === "boolean"
      ? { showInteractionModeToggle: input.presentation.showInteractionModeToggle }
      : {}),
    ...(typeof input.presentation.reportsContextWindow === "boolean"
      ? { reportsContextWindow: input.presentation.reportsContextWindow }
      : {}),
    ...(input.presentation.supportedRuntimeModes === undefined
      ? {}
      : { supportedRuntimeModes: [...input.presentation.supportedRuntimeModes] }),
    enabled: input.enabled,
    installed: input.probe.installed,
    version: input.probe.version,
    status: input.enabled ? input.probe.status : "disabled",
    auth: input.probe.auth,
    // Drivers with in-app setup replace these CLI-owned defaults.
    setup: { canAuthenticate: false, canInstall: false },
    checkedAt: input.checkedAt,
    ...(input.probe.message ? { message: input.probe.message } : {}),
    models: input.models,
    ...(input.updateRequiredModels?.length
      ? { updateRequiredModels: input.updateRequiredModels }
      : {}),
    slashCommands: [...(input.slashCommands ?? [])],
    skills: [...(input.skills ?? [])],
    ...(input.probe.usageLimits ? { usageLimits: input.probe.usageLimits } : {}),
    ...(versionAdvisory ? { versionAdvisory } : {}),
  };
}

export const collectStreamAsString = <E>(
  stream: Stream.Stream<Uint8Array, E>,
  options?: { readonly maxBytes?: number | undefined },
): Effect.Effect<string, E> =>
  collectUint8StreamText({ stream, ...options }).pipe(Effect.map((collected) => collected.text));
