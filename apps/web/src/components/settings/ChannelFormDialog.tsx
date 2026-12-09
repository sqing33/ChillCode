import type { Channel, ChannelId, ChannelProtocol, EnvironmentId } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { useId, useState } from "react";

import { useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import {
  CHANNEL_ACCENT_SWATCHES,
  CHANNEL_KEY_FIELDS,
  CHANNEL_PROTOCOLS,
  channelApiKeyForSave,
  channelProtocolDefaultKeyField,
  isValidChannelBaseUrl,
  nextChannelId,
  type ChannelKeyField,
} from "./channels.logic";

/** The key the server shows for a stored credential; echoing it back keeps that credential. */
const REDACTED_API_KEY = "••••••";

export function ChannelFormDialog({
  open,
  onOpenChange,
  environmentId,
  channel,
  channelId,
  takenIds,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly environmentId: EnvironmentId;
  /** Undefined while creating. */
  readonly channel: Channel | undefined;
  /** The id being edited, so its own id never counts as taken. */
  readonly channelId: ChannelId | undefined;
  readonly takenIds: ReadonlySet<string>;
}) {
  const gt = useGT();
  const formId = useId();
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const [displayName, setDisplayName] = useState(channel?.displayName ?? "");
  const [protocol, setProtocol] = useState<ChannelProtocol>(channel?.protocol ?? "anthropic");
  const [apiKeyField, setApiKeyField] = useState<ChannelKeyField>(
    (channel?.apiKeyField as ChannelKeyField | undefined) ??
      channelProtocolDefaultKeyField(channel?.protocol ?? "anthropic"),
  );
  const [baseUrl, setBaseUrl] = useState(channel?.baseUrl ?? "");
  const [apiKey, setApiKey] = useState(() =>
    typeof channel?.apiKey === "string" ? channel.apiKey : "",
  );
  const [accentColor, setAccentColor] = useState<string>(
    channel?.accentColor ?? CHANNEL_ACCENT_SWATCHES[0],
  );
  const [enabled, setEnabled] = useState(channel?.enabled ?? true);

  const trimmedName = displayName.trim();
  const trimmedBaseUrl = baseUrl.trim();
  const canSave = trimmedName.length > 0 && isValidChannelBaseUrl(trimmedBaseUrl);

  const save = () => {
    if (!canSave) return;
    const id = channelId ?? nextChannelId(trimmedName, takenIds);
    const next: Channel = {
      id,
      displayName: trimmedName,
      accentColor,
      protocol,
      baseUrl: trimmedBaseUrl,
      apiKey: channelApiKeyForSave(channel?.apiKey ?? "", apiKey),
      apiKeyField,
      enabled,
      ...(channel?.fetchedAt !== undefined ? { fetchedAt: channel.fetchedAt } : {}),
      ...(channel?.headers !== undefined ? { headers: channel.headers } : {}),
    };
    updateSettings({ channels: { [id]: next } });
    onOpenChange(false);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>{channel ? <T>Edit channel</T> : <T>New channel</T>}</DialogTitle>
          <DialogDescription>
            <T>
              A channel stores an endpoint and a credential. Models are picked separately and bound
              to the channel.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id={formId}
            className="grid gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              save();
            }}
          >
            <div className="grid gap-1.5">
              <Label htmlFor="channel-display-name">
                <T>Display name</T>
              </Label>
              <Input
                id="channel-display-name"
                value={displayName}
                onChange={(event) => setDisplayName(event.target.value)}
                placeholder={gt("e.g. MiniMax", { $context: "example channel name" })}
                autoFocus
                spellCheck={false}
              />
            </div>
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="grid gap-1.5">
                <Label htmlFor="channel-protocol">
                  <T>Protocol</T>
                </Label>
                <Select
                  value={protocol}
                  onValueChange={(value) => {
                    if (value === null) return;
                    const nextProtocol = value as ChannelProtocol;
                    const previousDefault = channelProtocolDefaultKeyField(protocol);
                    setProtocol(nextProtocol);
                    // Keep a field the user chose; move only one that merely followed the protocol.
                    if (apiKeyField === previousDefault) {
                      setApiKeyField(channelProtocolDefaultKeyField(nextProtocol));
                    }
                  }}
                >
                  <SelectTrigger id="channel-protocol" size="sm">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectPopup>
                    {CHANNEL_PROTOCOLS.map((value) => (
                      <SelectItem key={value} value={value}>
                        {value}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
                <span className="text-2xs text-muted-foreground">
                  <T>Decides the model-list endpoint and the injected variables.</T>
                </span>
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor="channel-key-field">
                  <T>Key field</T>
                </Label>
                <Select
                  value={apiKeyField}
                  onValueChange={(value) => {
                    if (value === null) return;
                    setApiKeyField(value as ChannelKeyField);
                  }}
                >
                  <SelectTrigger id="channel-key-field" size="sm">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectPopup>
                    {CHANNEL_KEY_FIELDS.map((value) => (
                      <SelectItem key={value} value={value}>
                        {value}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
                <span className="text-2xs text-muted-foreground">
                  <T>Which environment variable carries the key.</T>
                </span>
              </div>
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="channel-base-url">
                <T>Base URL</T>
              </Label>
              <Input
                id="channel-base-url"
                value={baseUrl}
                onChange={(event) => setBaseUrl(event.target.value)}
                placeholder="https://api.example.com/v1"
                spellCheck={false}
              />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="channel-api-key">
                <T>API Key</T>
              </Label>
              <Input
                id="channel-api-key"
                type="password"
                autoComplete="off"
                spellCheck={false}
                value={apiKey}
                onChange={(event) => setApiKey(event.target.value)}
                placeholder={
                  apiKey === REDACTED_API_KEY
                    ? gt("Stored key, enter a new value to replace")
                    : "sk-…"
                }
              />
            </div>
            <div className="grid gap-1.5">
              <span className="text-xs font-medium text-foreground">
                <T>Accent color</T>
              </span>
              <div className="flex flex-wrap items-center gap-2">
                {CHANNEL_ACCENT_SWATCHES.map((swatch) => (
                  <Button
                    key={swatch}
                    type="button"
                    size="icon-sm"
                    variant="ghost"
                    aria-label={gt("Use accent color {color}", { color: swatch })}
                    aria-pressed={accentColor === swatch}
                    style={{ backgroundColor: swatch }}
                    onClick={() => setAccentColor(swatch)}
                  />
                ))}
              </div>
            </div>
            <div className="flex items-center justify-between gap-4">
              <span className="text-xs font-medium text-foreground">
                <T>Enabled</T>
              </span>
              <Switch
                checked={enabled}
                onCheckedChange={(checked) => setEnabled(Boolean(checked))}
                aria-label={gt("Enable channel")}
              />
            </div>
          </form>
        </DialogPanel>
        <DialogFooter variant="bare">
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            <T>Cancel</T>
          </Button>
          <Button type="submit" form={formId} disabled={!canSave}>
            {channel ? <T>Save changes</T> : <T>Create channel</T>}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
