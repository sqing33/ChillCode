import type { ProviderInstanceId, ServerSettings, ServerSettingsError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Stream from "effect/Stream";

import * as ProviderHost from "./ProviderHost.ts";

export interface ProviderSnapshotSettings<Settings> {
  readonly provider: Settings;
  readonly enableProviderUpdateChecks: boolean;
  /** The instance's channel-bound models, so a settings change republishes its model list. */
  readonly channelModels: ServerSettings["channelModels"][ProviderInstanceId];
}

function makeProviderSnapshotSettings<Settings>(
  provider: Settings,
  settings: ServerSettings,
  instanceId: ProviderInstanceId,
): ProviderSnapshotSettings<Settings> {
  return {
    provider,
    enableProviderUpdateChecks: settings.enableProviderUpdateChecks,
    channelModels: settings.channelModels[instanceId] ?? [],
  };
}

export function haveProviderSnapshotSettingsChanged<Settings>(
  previous: ProviderSnapshotSettings<Settings>,
  next: ProviderSnapshotSettings<Settings>,
): boolean {
  return !Equal.equals(previous, next);
}

export const makeProviderSnapshotSettingsSource = Effect.fn(
  "snapshotSettings.makeProviderSnapshotSettingsSource",
)(function* <Settings>(
  provider: Settings,
  instanceId: ProviderInstanceId,
): Effect.fn.Return<
  {
    readonly getSettings: Effect.Effect<ProviderSnapshotSettings<Settings>, ServerSettingsError>;
    readonly streamSettings: Stream.Stream<ProviderSnapshotSettings<Settings>>;
  },
  never,
  ProviderHost.ProviderHost
> {
  const { settings } = yield* ProviderHost.ProviderHost;
  const mapSettings = (current: ServerSettings) =>
    makeProviderSnapshotSettings(provider, current, instanceId);
  return {
    getSettings: settings.get.pipe(Effect.map(mapSettings)),
    streamSettings: settings.changes.pipe(Stream.map(mapSettings)),
  };
});
