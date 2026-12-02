import {
  type Channel,
  type ChannelId,
  type ChannelModelEntry,
  type ChannelModelListing,
  type EnvironmentId,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";
import { useState } from "react";

import { useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { m as resolveNow } from "../../i18n/messages";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Spinner } from "../ui/spinner";
import { channelModelEntryFromListing } from "./ChannelModelRow";

/** A channel's own failure in the active language; null leaves the English detail in place. */
function channelModelListErrorText(failure: unknown, gt: ReturnType<typeof useGT>): string | null {
  if (typeof failure !== "object" || failure === null) return null;
  const error = failure as {
    readonly _tag?: unknown;
    readonly code?: unknown;
    readonly channelName?: unknown;
    readonly status?: unknown;
    readonly upstreamMessage?: unknown;
  };
  if (error._tag !== "ChannelModelListError" || typeof error.code !== "string") return null;
  const channel = typeof error.channelName === "string" ? error.channelName : null;
  const status = typeof error.status === "number" ? error.status : null;
  const upstream = typeof error.upstreamMessage === "string" ? error.upstreamMessage.trim() : "";
  const text = (() => {
    switch (error.code) {
      case "missing":
        return gt("That channel no longer exists.");
      case "disabled":
        return channel === null
          ? null
          : gt("{channel} is disabled. Enable it to fetch its models.", { channel });
      case "no-key":
        return channel === null
          ? null
          : gt("{channel} has no API key saved, so its upstream would reject the request.", {
              channel,
            });
      case "secret":
        return channel === null
          ? null
          : gt("T3 Code could not read the secret {channel} names.", { channel });
      case "settings":
        return gt("T3 Code could not read this environment's settings.");
      case "unreachable":
        return channel === null
          ? null
          : gt("T3 Code could not reach {channel}. Check the base URL and your connection.", {
              channel,
            });
      case "unauthorized":
        return channel === null ? null : gt("{channel} rejected the API key.", { channel });
      case "not-found":
        return channel === null
          ? null
          : gt("{channel} has no model list at that path.", { channel });
      case "rate-limited":
        return channel === null ? null : gt("{channel} is rate-limiting requests.", { channel });
      case "http-error":
        return channel === null || status === null
          ? null
          : gt("{channel} returned HTTP {status}.", { channel, status });
      case "not-json":
        return channel === null
          ? null
          : gt(
              "{channel} has no model list at that path: it answered with something other than JSON. Check the base URL.",
              { channel },
            );
      case "unreadable":
        return channel === null
          ? null
          : gt("{channel} returned a model list T3 Code couldn't read.", { channel });
      case "timeout":
        return channel === null ? null : gt("{channel} took too long to respond.", { channel });
      default:
        return null;
    }
  })();
  if (text === null) return null;
  return upstream === "" ? text : `${text} ${upstream}`;
}

export function FetchChannelModelsDialog({
  open,
  onOpenChange,
  environmentId,
  instanceId,
  instanceLabel,
  channels,
  channelModels,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly instanceLabel: string;
  /** Every channel, so a disabled one shows why it cannot be picked. */
  readonly channels: Readonly<Record<string, Channel>>;
  readonly channelModels: ReadonlyArray<ChannelModelEntry>;
}) {
  const gt = useGT();
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const listChannelModels = useAtomCommand(serverEnvironment.listChannelModels, {
    reportFailure: false,
  });
  const channelEntries = Object.entries(channels) as Array<[ChannelId, Channel]>;
  const enabledChannels = channelEntries.filter(([, channel]) => channel.enabled);
  const [selectedChannelId, setSelectedChannelId] = useState<ChannelId | null>(
    enabledChannels[0]?.[0] ?? null,
  );
  const [listing, setListing] = useState<ChannelModelListing | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [picked, setPicked] = useState<ReadonlySet<string>>(() => new Set());

  const alreadyAdded = (modelId: string) =>
    channelModels.some(
      (entry) => entry.channelId === selectedChannelId && entry.modelId === modelId,
    );

  const fetchListing = async (channelId: ChannelId) => {
    setLoading(true);
    setError(null);
    setListing(null);
    setPicked(new Set());
    const result = await listChannelModels({ environmentId, input: { channelId } });
    setLoading(false);
    if (result._tag !== "Success") {
      const failure = squashAtomCommandFailure(result);
      setError(
        channelModelListErrorText(failure, gt) ??
          (failure instanceof Error ? errorDisplayMessage(failure, resolveNow) : null) ??
          gt("Could not fetch models from this channel."),
      );
      return;
    }
    setListing(result.value);
    const channel = channels[channelId];
    // The row's "last fetched" comes from the channel, so record when the list arrived.
    if (channel !== undefined) {
      updateSettings({
        channels: { [channelId]: { ...channel, fetchedAt: result.value.fetchedAt } },
      });
    }
  };

  const addPicked = () => {
    if (listing === null || selectedChannelId === null || picked.size === 0) return;
    const additions = listing.models
      .filter((model) => picked.has(model.id) && !alreadyAdded(model.id))
      .map((model) => channelModelEntryFromListing(selectedChannelId, model));
    if (additions.length === 0) return;
    updateSettings({ channelModels: { [instanceId]: [...channelModels, ...additions] } });
    onOpenChange(false);
  };

  const selectedCount = picked.size;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            <T>Fetch models from a channel</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Pick a channel, fetch its model list, then choose which models to add to{" "}
              <Var>{instanceLabel}</Var>. Each added model remembers the channel it came from.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="grid gap-3">
            <div className="flex flex-wrap gap-1.5">
              {channelEntries.map(([id, channel]) => {
                const selected = id === selectedChannelId;
                return (
                  <Button
                    key={id}
                    type="button"
                    size="xs"
                    variant={selected ? "default" : "outline"}
                    disabled={!channel.enabled || loading}
                    aria-pressed={selected}
                    onClick={() => {
                      setSelectedChannelId(id);
                      setListing(null);
                      setPicked(new Set());
                      setError(null);
                    }}
                  >
                    <span
                      aria-hidden
                      className="size-2 shrink-0 rounded-full"
                      style={{ backgroundColor: channel.accentColor ?? "var(--input)" }}
                    />
                    {channel.displayName}
                  </Button>
                );
              })}
            </div>
            {selectedChannelId === null ? (
              <p className="text-xs text-muted-foreground">
                <T>Enable a channel first, then fetch its models.</T>
              </p>
            ) : (
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={loading}
                  onClick={() => void fetchListing(selectedChannelId)}
                >
                  {loading ? <Spinner /> : null}
                  <T>Fetch models</T>
                </Button>
                {error ? <span className="text-xs text-destructive">{error}</span> : null}
              </div>
            )}
            {listing !== null ? (
              listing.models.length === 0 ? (
                <p className="text-xs text-muted-foreground">
                  <T>This channel returned no models.</T>
                </p>
              ) : (
                <div className="max-h-72 overflow-y-auto rounded-lg border border-border/60">
                  {listing.models.map((model) => {
                    const added = alreadyAdded(model.id);
                    return (
                      <label
                        key={model.id}
                        className="flex items-center gap-2.5 border-b border-border/50 px-3 py-2 text-xs last:border-b-0"
                      >
                        <Checkbox
                          checked={added || picked.has(model.id)}
                          disabled={added}
                          onCheckedChange={(checked) => {
                            setPicked((current) => {
                              const next = new Set(current);
                              if (checked) next.add(model.id);
                              else next.delete(model.id);
                              return next;
                            });
                          }}
                        />
                        <span className="min-w-0 flex-1 truncate font-mono">{model.id}</span>
                        {model.contextWindow !== undefined ? (
                          <span className="shrink-0 text-2xs text-muted-foreground">
                            {gt("{tokens}k context", {
                              tokens: Math.round(model.contextWindow / 1000),
                            })}
                          </span>
                        ) : null}
                        {added ? (
                          <span className="shrink-0 text-2xs text-muted-foreground">
                            <T>Already added</T>
                          </span>
                        ) : null}
                      </label>
                    );
                  })}
                </div>
              )
            ) : null}
          </div>
        </DialogPanel>
        <DialogFooter variant="bare">
          <span className="me-auto text-xs text-muted-foreground">
            {selectedCount > 0
              ? gt("{count, plural, one {{count} selected} other {{count} selected}}", {
                  count: selectedCount,
                })
              : gt("Select models to add")}
          </span>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            <T>Cancel</T>
          </Button>
          <Button disabled={selectedCount === 0 || listing === null} onClick={addPicked}>
            {selectedCount > 0
              ? gt("Add {count, plural, one {{count} model} other {{count} models}}", {
                  count: selectedCount,
                })
              : gt("Add models")}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
