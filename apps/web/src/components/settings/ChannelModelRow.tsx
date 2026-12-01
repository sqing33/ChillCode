import {
  ChannelModelEntry,
  channelModelSlug,
  type Channel,
  type ChannelId,
  type ChannelThinkingLevel,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { Trash2Icon } from "lucide-react";

import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { DraftInput } from "../ui/draft-input";
import { Switch } from "../ui/switch";
import { Toggle } from "../ui/toggle";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

const THINKING_LEVELS: ReadonlyArray<ChannelThinkingLevel> = [
  "none",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

/** A row the upstream reported no limits for still needs a context and output budget to run under. */
const CHANNEL_MODEL_DEFAULT_CONTEXT_WINDOW = 512_000;
const CHANNEL_MODEL_DEFAULT_MAX_OUTPUT_TOKENS = 128_000;

const parseLimit = (value: string): number | undefined => {
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
};

export function ChannelModelRow({
  entry,
  channel,
  hidden,
  canWrite,
  onChange,
  onHiddenChange,
  onRemove,
}: {
  readonly entry: ChannelModelEntry;
  readonly channel: Channel | undefined;
  readonly hidden: boolean;
  readonly canWrite: boolean;
  /** Writes the whole `channelModels[instanceId]` list with this row replaced. */
  readonly onChange: (next: ChannelModelEntry) => void;
  readonly onHiddenChange: (hidden: boolean) => void;
  readonly onRemove: () => void;
}) {
  const gt = useGT();
  const levels = entry.thinkingLevels ?? [];
  const toggleLevel = (level: ChannelThinkingLevel) => {
    const next = levels.includes(level)
      ? levels.filter((candidate) => candidate !== level)
      : [...levels, level];
    onChange({ ...entry, thinkingLevels: next });
  };

  return (
    <div
      data-channel-model-slug={entry.slug}
      className={cn(
        "rounded-md px-2 py-2 transition-colors hover:bg-muted/30",
        hidden && "opacity-50",
      )}
    >
      <div className="flex min-w-0 items-center gap-2">
        <span className="truncate text-xs text-foreground/90">{entry.modelId}</span>
        <SharedTooltipTrigger
          render={
            <span className="inline-flex max-w-44 shrink-0 items-center gap-1.5 overflow-hidden rounded-sm border border-border/60 bg-muted/30 px-1.5 text-2xs text-muted-foreground" />
          }
          label={channel?.displayName ?? entry.channelId}
        >
          <span
            aria-hidden
            className="size-1.5 shrink-0 rounded-full"
            style={{ backgroundColor: channel?.accentColor ?? "var(--input)" }}
          />
          <span className="truncate font-mono">{channel?.displayName ?? entry.channelId}</span>
        </SharedTooltipTrigger>
        <span className="flex-1" />
        <Switch
          size="sm"
          checked={!hidden}
          disabled={!canWrite}
          onCheckedChange={(checked) => onHiddenChange(!checked)}
          aria-label={gt("Show {model} in the model picker", { model: entry.modelId })}
        />
        <Button
          type="button"
          size="icon-micro"
          variant="ghost-destructive"
          disabled={!canWrite}
          onClick={onRemove}
          aria-label={gt("Remove {model}", { model: entry.slug })}
        >
          <Trash2Icon className="size-3" />
        </Button>
      </div>
      <div className="mt-2 flex flex-wrap items-end gap-x-5 gap-y-2">
        <label className="flex flex-col gap-1">
          <span className="text-2xs text-muted-foreground">
            <T>Max input</T>
          </span>
          <DraftInput
            nativeInput
            size="compact"
            font="mono"
            className="w-28"
            inputMode="numeric"
            value={entry.contextWindow === undefined ? "" : String(entry.contextWindow)}
            onCommit={(next) => {
              const contextWindow = parseLimit(next);
              const { contextWindow: _omit, ...rest } = entry;
              onChange(contextWindow === undefined ? rest : { ...rest, contextWindow });
            }}
            aria-label={gt("Max input tokens for {model}", { model: entry.modelId })}
          />
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-2xs text-muted-foreground">
            <T>Max output</T>
          </span>
          <DraftInput
            nativeInput
            size="compact"
            font="mono"
            className="w-28"
            inputMode="numeric"
            value={entry.maxOutputTokens === undefined ? "" : String(entry.maxOutputTokens)}
            onCommit={(next) => {
              const maxOutputTokens = parseLimit(next);
              const { maxOutputTokens: _omit, ...rest } = entry;
              onChange(maxOutputTokens === undefined ? rest : { ...rest, maxOutputTokens });
            }}
            aria-label={gt("Max output tokens for {model}", { model: entry.modelId })}
          />
        </label>
        <div className="flex flex-col gap-1">
          <span className="text-2xs text-muted-foreground">
            <T>Thinking levels</T>
          </span>
          <div className="flex flex-wrap items-center gap-1">
            {THINKING_LEVELS.map((level) => (
              <Toggle
                key={level}
                size="xs"
                variant="outline-selected"
                pressed={levels.includes(level)}
                disabled={!canWrite}
                onPressedChange={() => toggleLevel(level)}
                aria-label={gt("{level} thinking for {model}", {
                  level,
                  model: entry.modelId,
                })}
              >
                {level}
              </Toggle>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

/**
 * A fetched model turned into this instance's row. Identity is the slug, never the model id. A row
 * starts with every thinking level and with the limits an upstream that reports none still needs.
 */
export function channelModelEntryFromListing(
  channelId: ChannelId,
  model: {
    readonly id: string;
    readonly name?: string | undefined;
    readonly contextWindow?: number | undefined;
    readonly maxOutputTokens?: number | undefined;
  },
): ChannelModelEntry {
  return {
    channelId,
    modelId: model.id,
    slug: channelModelSlug(model.id, channelId),
    ...(model.name === undefined ? {} : { name: model.name }),
    contextWindow: model.contextWindow ?? CHANNEL_MODEL_DEFAULT_CONTEXT_WINDOW,
    maxOutputTokens: model.maxOutputTokens ?? CHANNEL_MODEL_DEFAULT_MAX_OUTPUT_TOKENS,
    thinkingLevels: [...THINKING_LEVELS],
  };
}
