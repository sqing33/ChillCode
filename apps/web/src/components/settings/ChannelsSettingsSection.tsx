import type { Channel, ChannelId, EnvironmentId, UnifiedSettings } from "@t3tools/contracts";
import { channelKeyField } from "@t3tools/shared/channel";
import { T, useGT, Var } from "gt-react";
import { PencilIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { useState } from "react";

import { useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { useRelativeTimeState } from "../../hooks/useRelativeTimeState";
import { cn } from "../../lib/utils";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { ChannelFormDialog } from "./ChannelFormDialog";
import { channelModelCount } from "./channels.logic";
import { useSearchableSetting } from "./settingsSearch";
import { SettingsRow, SettingsSection } from "./settingsLayout";

function ChannelLastFetched({ fetchedAt }: { readonly fetchedAt: string | undefined }) {
  const gt = useGT();
  const relative = useRelativeTimeState(fetchedAt ?? null);
  if (relative.status === "missing") return <>{gt("never fetched")}</>;
  if (relative.status === "invalid") return null;
  return (
    <>
      {relative.suffix ? (
        <T context="the time is an elapsed time such as 5m">
          fetched{" "}
          <span className="font-mono tabular-nums">
            <Var>{relative.value}</Var>
          </span>{" "}
          ago
        </T>
      ) : (
        gt("fetched {time}", { time: relative.value })
      )}
    </>
  );
}

export function ChannelsSettingsSection({
  environmentId,
  channels,
  channelModels,
  readOnly,
}: {
  readonly environmentId: EnvironmentId;
  readonly channels: UnifiedSettings["channels"];
  readonly channelModels: UnifiedSettings["channelModels"];
  readonly readOnly: boolean;
}) {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const [formTarget, setFormTarget] = useState<ChannelId | "new" | null>(null);
  const [removingChannelId, setRemovingChannelId] = useState<ChannelId | null>(null);
  const entries = Object.entries(channels) as Array<[ChannelId, Channel]>;
  const takenIds = new Set(entries.map(([id]) => id as string));
  const editing =
    formTarget !== null && formTarget !== "new" ? channels[formTarget] : undefined;

  return (
    <>
      <SettingsSection
        {...searchableSetting("channels")}
        titleAction={
          <span className="text-xs text-muted-foreground">{entries.length}</span>
        }
        headerAction={
          !readOnly ? (
            <Button size="xs" variant="outline" onClick={() => setFormTarget("new")}>
              <PlusIcon className="size-3" aria-hidden />
              <T>New channel</T>
            </Button>
          ) : null
        }
      >
        {entries.length === 0 ? (
          <SettingsRow title={gt("No channels configured.")} />
        ) : (
          entries.map(([id, channel]) => {
            const modelCount = channelModelCount(channelModels, id);
            return (
              <SettingsRow
                key={id}
                title={
                  <span className={cn("flex min-w-0 items-center gap-2", !channel.enabled && "opacity-60")}>
                    <span
                      aria-hidden
                      className="size-2 shrink-0 rounded-full"
                      style={{ backgroundColor: channel.accentColor ?? "var(--input)" }}
                    />
                    <span className="truncate">{channel.displayName}</span>
                    <Badge variant="outline" size="sm">
                      {channel.protocol}
                    </Badge>
                  </span>
                }
                description={
                  <span className="break-all">
                    <code className="font-mono text-2xs">{channel.baseUrl}</code> ·{" "}
                    <code className="font-mono text-2xs">
                      {channelKeyField(channel.protocol, channel.apiKeyField)}
                    </code>{" "}
                    · {gt("{count, plural, one {{count} model} other {{count} models}}", { count: modelCount })} ·{" "}
                    <ChannelLastFetched fetchedAt={channel.fetchedAt} />
                  </span>
                }
                control={
                  !readOnly ? (
                    <div className="flex shrink-0 items-center gap-1.5">
                      <Switch
                        checked={channel.enabled}
                        onCheckedChange={(checked) =>
                          updateSettings({
                            channels: { [id]: { ...channel, enabled: Boolean(checked) } },
                          })
                        }
                        aria-label={gt("Enable {channel}", { channel: channel.displayName })}
                      />
                      <Button
                        size="icon-xs"
                        variant="ghost-muted"
                        onClick={() => setFormTarget(id)}
                        aria-label={gt("Edit {channel}", { channel: channel.displayName })}
                      >
                        <PencilIcon />
                      </Button>
                      <Button
                        size="icon-xs"
                        variant="ghost-destructive"
                        onClick={() => setRemovingChannelId(id)}
                        aria-label={gt("Remove {channel}", { channel: channel.displayName })}
                      >
                        <Trash2Icon />
                      </Button>
                    </div>
                  ) : null
                }
              />
            );
          })
        )}
      </SettingsSection>
      <p className="px-3 text-xs leading-normal text-muted-foreground sm:px-4">
        <T>
          A channel defines an endpoint and a credential; models are fetched from a channel and
          bound to it. It is injected only into processes T3 launches, and never writes{" "}
          <code className="font-mono text-2xs">~/.claude</code> or{" "}
          <code className="font-mono text-2xs">~/.codex</code>.
        </T>
      </p>

      {formTarget !== null && !readOnly ? (
        <ChannelFormDialog
          key={formTarget}
          open
          onOpenChange={(open) => {
            if (!open) setFormTarget(null);
          }}
          environmentId={environmentId}
          channel={editing}
          channelId={formTarget === "new" ? undefined : formTarget}
          takenIds={takenIds}
        />
      ) : null}

      {removingChannelId !== null ? (
        <AlertDialog
          open
          onOpenChange={(open) => {
            if (!open) setRemovingChannelId(null);
          }}
        >
          <AlertDialogPopup>
            <AlertDialogHeader>
              <AlertDialogTitle>
                <T>
                  Remove <Var>{channels[removingChannelId]?.displayName ?? removingChannelId}</Var>?
                </T>
              </AlertDialogTitle>
              <AlertDialogDescription>
                <T>
                  The saved endpoint and its credential are removed from this environment. Models
                  bound to it stay listed but stop reaching the upstream.
                </T>
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogClose render={<Button variant="outline" />}>
                <T>Cancel</T>
              </AlertDialogClose>
              <Button
                variant="destructive"
                onClick={() => {
                  updateSettings({ channels: { [removingChannelId]: null } });
                  setRemovingChannelId(null);
                }}
              >
                <T>Remove</T>
              </Button>
            </AlertDialogFooter>
          </AlertDialogPopup>
        </AlertDialog>
      ) : null}
    </>
  );
}
