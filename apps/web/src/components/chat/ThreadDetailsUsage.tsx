import type {
  ProviderInstanceId,
  ServerProvider,
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
  UsageLimitSourceSnapshots,
} from "@t3tools/contracts";
import {
  type LimitPace,
  type LimitPoolWindow,
  paceOf,
  paceRemainingPercent,
  remainingPercent,
} from "@t3tools/shared/usageLimits";
import { formatDuration, limitsNotice } from "@t3tools/shared/usageLimitsCopy";
import { Link } from "@tanstack/react-router";
import { msg, useGT, useLocale, useMessages } from "gt-react";
import type { ReactNode } from "react";

import { usePrimarySettings } from "../../hooks/useSettings";
import { useNowMinute } from "../../hooks/useNowMinute";
import type { ContextWindowSnapshot } from "@t3tools/client-runtime/state/context-window";
import type { ThreadUsageTotals } from "@t3tools/client-runtime/state/thread-usage-totals";
import { formatContextWindowTokens } from "../../lib/contextWindow";
import { cn } from "../../lib/utils";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { formatContextWindowCompactionMessage } from "./compaction.logic";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import {
  formatCacheHitPercent,
  formatFirstToken,
  formatTokensPerSecond,
  combinedUsageTotals,
  formatUsageTokens,
  otherUsageRows,
  uncachedInputTokens,
} from "./ThreadDetailsUsageTotals.logic";
import {
  nextPoolReset,
  poolSources,
  resolveThreadDetailsLimits,
  resolveThreadHttpQuotas,
} from "./ThreadDetailsUsage.logic";

const PACE_LABEL: Record<LimitPace, string> = {
  ahead: msg("Ahead of pace"),
  on: msg("On pace"),
  under: msg("Under pace"),
};

export interface ThreadDetailsUsageInput {
  readonly providerInstanceId: ProviderInstanceId | null;
  readonly model: string | null;
  readonly providers: readonly ServerProvider[];
  readonly sources: UsageLimitSourceSnapshots;
  readonly contextWindow: ContextWindowSnapshot | null;
  readonly totals: ThreadUsageTotals | null;
}

type UsageTone = "error" | "warning" | null;

function limitTone(left: number): UsageTone {
  if (left <= 10) return "error";
  if (left <= 20) return "warning";
  return null;
}

/** The selected provider's limit windows. Each row reads as room left and opens the usage page. */
export function ThreadDetailsUsage({
  providerInstanceId,
  model,
  providers,
  sources,
}: Omit<ThreadDetailsUsageInput, "contextWindow" | "totals">) {
  const gt = useGT();
  const nowMinute = useNowMinute();
  const now = Date.parse(`${nowMinute}:00Z`);
  const resolved = resolveThreadDetailsLimits(providerInstanceId, model, providers, sources, now);
  const quotas = resolveThreadHttpQuotas(providerInstanceId, sources);
  if (!resolved && quotas.length === 0) return null;

  return (
    <ThreadDetailsSection
      headingId="thread-details-usage-heading"
      title={gt("Usage limits")}
      showHeading={false}
    >
      <div className="grid grid-cols-[auto_minmax(3rem,1fr)_auto] gap-x-3 text-xs">
        {resolved?.kind === "pool"
          ? resolved.windows.map((window) => <PoolRow key={window.id} window={window} now={now} />)
          : resolved &&
            (quotas.length === 0 || limitsNotice(resolved.limits) === null) && (
              <InstanceRows limits={resolved.limits} now={now} />
            )}
        {quotas.map(({ key, accountLabel, window }) => (
          <LimitRow key={key} window={window} now={now} accountLabel={accountLabel} />
        ))}
      </div>
    </ThreadDetailsSection>
  );
}

function InstanceRows({
  limits,
  now,
}: {
  readonly limits: ServerProviderUsageLimits;
  readonly now: number;
}) {
  const gt = useGT();
  const m = useMessages();
  const notice = limitsNotice(limits, m);
  if (notice) {
    return (
      <UsageRow
        label={gt("Limits", { $context: "usage limits row label" })}
        fill={null}
        tone={null}
        value={gt("Unavailable")}
        tooltip={<span className="text-foreground">{notice}</span>}
        opensUsage
      />
    );
  }
  return limits.windows.map((window) => <LimitRow key={window.id} window={window} now={now} />);
}

/** The thread's context window. The bar fills as context is used; the tick marks auto-compaction. */
export function ThreadDetailsContext({
  usage,
  totals = null,
}: {
  /** Null when the provider reports no context window; the totals rows still show. */
  readonly usage: ContextWindowSnapshot | null;
  readonly totals?: ThreadUsageTotals | null;
}) {
  const maxTokens =
    usage != null && usage.maxTokens != null && usage.maxTokens > 0 ? usage.maxTokens : null;
  const used =
    usage != null && maxTokens !== null && usage.usedPercentage !== null
      ? Math.round(Math.max(0, Math.min(100, usage.usedPercentage)))
      : null;
  const threshold = usage?.autoCompactThreshold ?? null;
  const tick =
    maxTokens !== null && threshold !== null && threshold > 0 && threshold < maxTokens
      ? (threshold / maxTokens) * 100
      : null;
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const usedTokens = usage === null ? null : formatContextWindowTokens(usage.usedTokens);
  return (
    <>
      <ThreadDetailsSection
        headingId="thread-details-context-heading"
        title={gt("Context window")}
        showHeading={false}
      >
        {usage !== null && usedTokens !== null ? (
          <div className="grid grid-cols-[auto_minmax(3rem,1fr)_auto] gap-x-3 text-xs">
            <UsageRow
              label={gt("Context", { $context: "context window row label" })}
              fill={used}
              tone={used === null ? null : used >= 90 ? "error" : used >= 80 ? "warning" : null}
              tick={tick}
              muted
              value={
                maxTokens !== null
                  ? `${usedTokens} / ${formatContextWindowTokens(maxTokens)}`
                  : usedTokens
              }
              ariaValue={
                used !== null
                  ? gt("{used}% used", { used })
                  : gt("{usedTokens} tokens used", { usedTokens })
              }
              tooltip={
                <>
                  <span className="text-foreground">
                    {used !== null
                      ? gt("Context: {used}% used", { used })
                      : gt("Context: {usedTokens} tokens used", { usedTokens })}
                  </span>
                  {maxTokens !== null ? (
                    <span className="text-muted-foreground">
                      {gt("{used} of {max} tokens", {
                        used: usage.usedTokens.toLocaleString(locale),
                        max: maxTokens.toLocaleString(locale),
                      })}
                    </span>
                  ) : null}
                  {threshold !== null && threshold > 0 ? (
                    <span className="text-muted-foreground">
                      {formatContextWindowCompactionMessage(threshold, m)}
                    </span>
                  ) : null}
                </>
              }
            />
          </div>
        ) : null}
        {totals ? <ThreadDetailsTotalsRows totals={totals} /> : null}
      </ThreadDetailsSection>
      {totals ? <ThreadDetailsOtherUsage totals={totals} /> : null}
    </>
  );
}

/**
 * Work the main-agent rows leave out, and the total that adds it back. The provider reports
 * subagents and context compaction as one ledger, so the block is named for both.
 */
function ThreadDetailsOtherUsage({ totals }: { readonly totals: ThreadUsageTotals }) {
  const gt = useGT();
  const other = otherUsageRows(totals);
  const combined = combinedUsageTotals(totals);
  if (other === null || combined === null) return null;
  const rows = [
    { label: gt("Input", { $context: "thread usage row label" }), value: other.input },
    ...(other.cacheRead === null
      ? []
      : [
          {
            label: gt("Cache read", { $context: "thread usage row label" }),
            value: other.cacheRead,
          },
        ]),
    ...(other.cacheWrite === null || other.cacheWrite <= 0
      ? []
      : [
          {
            label: gt("Cache write", { $context: "thread usage row label" }),
            value: other.cacheWrite,
          },
        ]),
    { label: gt("Output", { $context: "thread usage row label" }), value: other.output },
  ];
  return (
    <>
      <ThreadDetailsSection
        headingId="thread-details-other-usage-heading"
        title={gt("Subagents & compaction")}
      >
        <div className="grid grid-cols-[auto_minmax(0,1fr)_auto] gap-x-1.5 text-xs">
          {rows.map(({ label, value }) => (
            <UsageRow
              key={label}
              label={label}
              fill={null}
              tone={null}
              value={formatUsageTokens(value)}
              tooltip={
                <>
                  <span className="text-foreground">
                    {gt("{label} {tokens}", { label, tokens: formatUsageTokens(value) })}
                  </span>
                  <span className="text-muted-foreground">
                    {gt("Work done by subagents and context compaction")}
                  </span>
                </>
              }
            />
          ))}
        </div>
        {other.cacheRead === null ? (
          <p className="mx-2.5 mt-1 text-2xs leading-snug text-muted-foreground">
            {gt("Includes context compaction. Cache usage cannot be split.")}
          </p>
        ) : null}
      </ThreadDetailsSection>
      <ThreadDetailsSection
        headingId="thread-details-combined-usage-heading"
        title={gt("Total (for reconciliation)")}
      >
        <div className="grid grid-cols-[auto_minmax(0,1fr)_auto] gap-x-1.5 text-xs">
          {[
            { label: gt("Input", { $context: "thread usage row label" }), value: combined.input },
            { label: gt("Output", { $context: "thread usage row label" }), value: combined.output },
          ].map(({ label, value }) => (
            <UsageRow
              key={label}
              label={label}
              fill={null}
              tone={null}
              strong
              value={formatUsageTokens(value)}
              tooltip={
                <>
                  <span className="text-foreground">
                    {gt("{label} {tokens}", { label, tokens: formatUsageTokens(value) })}
                  </span>
                  <span className="text-muted-foreground">
                    {gt(
                      "Main agent plus subagents and compaction. Input includes cache reads and writes.",
                    )}
                  </span>
                </>
              }
            />
          ))}
        </div>
      </ThreadDetailsSection>
    </>
  );
}

/**
 * The thread's token and activity totals, under the context row. Its own grid sizes the label
 * and the primary value to their content and gives the secondary reading whatever is left, so a
 * long value never stretches the label and every primary value stays flush with the card's right
 * edge. A secondary reading that cannot fit truncates; its tooltip carries the full text.
 */
function ThreadDetailsTotalsRows({ totals }: { readonly totals: ThreadUsageTotals }) {
  const gt = useGT();
  const cacheHit = formatCacheHitPercent(totals);
  const rate = formatTokensPerSecond(totals.outputTokensPerSecond);
  const firstToken = formatFirstToken(totals.firstTokenMs);
  const uncachedInput = uncachedInputTokens(totals);
  // Most models bill no cache writes, so a zero or unreported count leaves the row out.
  const cacheWrites = totals.cacheCreationTokens ?? 0;
  return (
    <div className="grid grid-cols-[auto_minmax(0,1fr)_auto] gap-x-1.5 text-xs">
      <UsageRow
        label={gt("Turns", { $context: "thread usage row label: turns and steps" })}
        fill={null}
        tone={null}
        value={gt("{turns} turns {steps} steps", { turns: totals.turns, steps: totals.steps })}
        tooltip={
          <>
            <span className="text-foreground">
              {gt("{turns} turns {steps} steps", {
                turns: totals.turns,
                steps: totals.steps,
              })}
            </span>
            <span className="text-muted-foreground">
              {gt("One turn per message you sent, one step per model request")}
            </span>
            <span className="text-muted-foreground">{gt("Rolled back turns are not counted")}</span>
          </>
        }
      />
      <UsageRow
        label={gt("Input", { $context: "thread usage row label" })}
        fill={null}
        tone={null}
        value={formatUsageTokens(uncachedInput)}
        tooltip={
          <>
            <span className="text-foreground">
              {gt("Input {tokens}", { tokens: formatUsageTokens(uncachedInput) })}
            </span>
            <span className="text-muted-foreground">
              {gt("Prompt tokens the provider processed without a cache read or write")}
            </span>
          </>
        }
      />
      <UsageRow
        label={gt("Cache read", { $context: "thread usage row label" })}
        fill={null}
        tone={null}
        sub={cacheHit}
        value={formatUsageTokens(totals.cachedInputTokens)}
        tooltip={
          <>
            <span className="text-foreground">
              {gt("Cache read {tokens}", { tokens: formatUsageTokens(totals.cachedInputTokens) })}
            </span>
            <span className="text-muted-foreground">{gt("Cache reads, part of billed input")}</span>
            {cacheHit ? (
              <span className="text-muted-foreground">
                {gt("{percent} of billed input", { percent: cacheHit })}
              </span>
            ) : null}
          </>
        }
      />
      {cacheWrites > 0 ? (
        <UsageRow
          label={gt("Cache write", { $context: "thread usage row label" })}
          fill={null}
          tone={null}
          value={formatUsageTokens(totals.cacheCreationTokens)}
          tooltip={
            <>
              <span className="text-foreground">
                {gt("Cache write {tokens}", {
                  tokens: formatUsageTokens(totals.cacheCreationTokens),
                })}
              </span>
              <span className="text-muted-foreground">
                {gt("Cache writes, part of billed input")}
              </span>
            </>
          }
        />
      ) : null}
      <UsageRow
        label={gt("Output", { $context: "thread usage row label" })}
        fill={null}
        tone={null}
        sub={
          totals.reasoningOutputTokens === null || totals.reasoningOutputTokens <= 0
            ? null
            : gt("Reasoning {tokens}", {
                tokens: formatUsageTokens(totals.reasoningOutputTokens),
              })
        }
        value={formatUsageTokens(totals.outputTokens)}
        tooltip={
          <>
            <span className="text-foreground">
              {gt("Output {tokens}", { tokens: formatUsageTokens(totals.outputTokens) })}
            </span>
            <span className="text-muted-foreground">{gt("Includes reasoning tokens")}</span>
          </>
        }
      />
      <UsageRow
        label={gt("Speed", { $context: "thread usage row label" })}
        fill={null}
        tone={null}
        sub={firstToken === null ? null : gt("First token {duration}", { duration: firstToken })}
        value={
          // oxlint-disable-next-line t3code/no-em-dash-copy -- a dash marks unreported data, not copy.
          rate === null ? "—" : gt("{rate} tok/s", { rate })
        }
        tooltip={
          <>
            <span className="text-foreground">
              {rate === null ? gt("Speed unavailable") : gt("{rate} tok/s", { rate })}
            </span>
            <span className="text-muted-foreground">
              {gt("Output tokens divided by generation time, first token to settle")}
            </span>
            <span className="text-muted-foreground">
              {gt("Excludes waiting, tool runs, and queueing")}
            </span>
          </>
        }
      />
      <UsageRow
        label={gt("Tool calls", { $context: "thread usage row label" })}
        fill={null}
        tone={null}
        sub={
          totals.subagents === 0
            ? null
            : gt("{count, plural, one {{count} subagent} other {{count} subagents}}", {
                count: totals.subagents,
              })
        }
        value={gt("{count, plural, one {{count} call} other {{count} calls}}", {
          count: totals.toolCalls,
        })}
        tooltip={
          <>
            <span className="text-foreground">
              {gt("{count, plural, one {{count} tool call} other {{count} tool calls}}", {
                count: totals.toolCalls,
              })}
            </span>
            <span className="text-muted-foreground">
              {gt("Every tool this thread ran, including subagents' own")}
            </span>
          </>
        }
      />
    </div>
  );
}

function LimitRow({
  window,
  now,
  accountLabel,
}: {
  readonly window: ServerProviderUsageWindow;
  readonly now: number;
  readonly accountLabel?: string;
}) {
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const left = remainingPercent(window);
  const pace = paceOf(window, now);
  const timeLeft = paceRemainingPercent(window, now);
  const resetsAt = window.resetsAt ? Date.parse(window.resetsAt) : Number.NaN;
  return (
    <UsageRow
      label={window.label}
      capLabel
      fill={left}
      tone={limitTone(left)}
      tick={timeLeft}
      value={`${left}%`}
      ariaValue={gt("{left}% left", { left })}
      opensUsage
      tooltip={
        <>
          <span className="text-foreground">
            {gt("{label}: {left}% left", { label: window.label, left })}
          </span>
          {accountLabel ? <span className="text-muted-foreground">{accountLabel}</span> : null}
          {pace && timeLeft !== null ? (
            <span className="text-muted-foreground">
              {m(PACE_LABEL[pace])} · {gt("{timeLeft}% of the window left", { timeLeft })}
            </span>
          ) : null}
          {window.resetsAt && resetsAt > now ? (
            <span className="text-muted-foreground">
              {gt("Resets in {duration} · {time}", {
                duration: formatDuration(resetsAt - now, m),
                time: formatUpcomingTimestamp(window.resetsAt, timestampFormat, now, undefined, m),
              })}
            </span>
          ) : null}
        </>
      }
    />
  );
}

function PoolRow({ window, now }: { readonly window: LimitPoolWindow; readonly now: number }) {
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const left = window.remainingPercent;
  const accounts = window.members.length;
  const from = poolSources(window);
  const sourceLabels = [...from.hubs, ...(from.signedIn ? [gt("Signed-in accounts")] : [])];
  const next = nextPoolReset(window, now);
  const resetsAt = next?.member.window.resetsAt;
  const reset =
    next && resetsAt
      ? {
          duration: formatDuration(next.at - now, m),
          time: formatUpcomingTimestamp(resetsAt, timestampFormat, now, undefined, m),
        }
      : null;
  return (
    <UsageRow
      label={window.label}
      capLabel
      fill={left}
      tone={limitTone(left)}
      value={`${left}%`}
      ariaValue={gt("{left}% left", { left })}
      opensUsage
      tooltip={
        <>
          <span className="text-foreground">
            {accounts > 1
              ? gt("{label}: {left}% left across {accounts} accounts", {
                  label: window.label,
                  left,
                  accounts,
                })
              : gt("{label}: {left}% left", { label: window.label, left })}
          </span>
          {window.pace ? (
            <span className="text-muted-foreground">{m(PACE_LABEL[window.pace])}</span>
          ) : null}
          {next && reset ? (
            <span className="text-muted-foreground">
              {accounts > 1
                ? gt("+{percent}% in {duration} · {time}", {
                    percent: next.restoresPercent,
                    ...reset,
                  })
                : gt("Resets in {duration} · {time}", reset)}
            </span>
          ) : null}
          {sourceLabels.length > 0 ? (
            <span className="text-muted-foreground">
              {gt("From {sources}", { sources: sourceLabels.join(", ") })}
            </span>
          ) : null}
        </>
      }
    />
  );
}

/** One label, hairline, and value row; the whole row opens the details tooltip. With `opensUsage` it links to the usage page. */
function UsageRow({
  label,
  fill,
  tone,
  tick = null,
  value,
  sub = null,
  ariaValue = value,
  tooltip,
  muted = false,
  strong = false,
  opensUsage = false,
  capLabel = false,
}: {
  readonly label: string;
  /** Bar fill from 0 to 100. Null hides the bar. */
  readonly fill: number | null;
  readonly tone: UsageTone;
  /** A marker on the bar, from 0 to 100. */
  readonly tick?: number | null;
  readonly value: string;
  /**
   * A secondary reading that belongs to this row, such as a cache hit rate. It sits in the
   * middle column so every primary value stays flush with the card's right edge.
   */
  readonly sub?: string | null;
  readonly ariaValue?: string;
  readonly tooltip: ReactNode;
  readonly muted?: boolean;
  /** A reconciliation total: label and value read at full foreground weight. */
  readonly strong?: boolean;
  readonly opensUsage?: boolean;
  /** A provider-supplied label that can be long, so it is capped instead of squeezing the row. */
  readonly capLabel?: boolean;
}) {
  const gt = useGT();
  const rowProps = {
    "aria-label": gt("{label}: {value}", { label, value: ariaValue }),
    className: cn(
      "col-span-3 grid h-6 grid-cols-subgrid items-center rounded-lg px-2.5 outline-none hover:bg-black/[0.035] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-popup-open:bg-black/[0.035] dark:hover:bg-white/[0.08] dark:data-popup-open:bg-white/[0.08]",
      opensUsage
        ? "group cursor-pointer active:bg-black/[0.06] dark:active:bg-white/[0.12]"
        : "cursor-default",
    ),
  };
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          opensUsage ? <Link to="/usage" {...rowProps} /> : <div tabIndex={0} {...rowProps} />
        }
      >
        <span
          className={cn(
            "truncate text-muted-foreground group-hover:text-foreground",
            strong && "text-foreground",
            capLabel && "max-w-28",
          )}
        >
          {label}
        </span>
        {fill !== null ? (
          <span className="relative h-[3px] rounded-full bg-muted-foreground/30 dark:bg-muted-foreground/20">
            {fill > 0 ? (
              <span
                className={cn(
                  "absolute inset-y-0 left-0 rounded-full",
                  tone === "error"
                    ? "bg-error"
                    : tone === "warning"
                      ? "bg-warning"
                      : muted
                        ? "bg-muted-foreground"
                        : "bg-foreground/80",
                )}
                style={{ width: `max(${fill}%, 6px)` }}
              />
            ) : null}
            {tick !== null ? (
              <span
                aria-hidden
                className="absolute -top-[3px] h-[9px] w-px -translate-x-1/2 bg-foreground/75"
                style={{ left: `clamp(0.5px, ${tick}%, calc(100% - 0.5px))` }}
              />
            ) : null}
          </span>
        ) : sub !== null ? (
          <span className="truncate text-end font-normal text-muted-foreground tabular-nums">
            {sub}
          </span>
        ) : null}
        <span
          className={cn(
            // A row with no secondary reading spans the middle column, so its long value never
            // widens the shared value column and squeezes another row's secondary reading.
            "text-end font-medium tabular-nums",
            fill === null && sub === null && "col-span-2",
            tone === "error"
              ? "text-error-foreground"
              : tone === "warning"
                ? "text-warning-foreground"
                : strong
                  ? "text-foreground"
                  : fill === null
                    ? "text-muted-foreground"
                    : "text-foreground/80",
          )}
        >
          {value}
        </span>
      </TooltipTrigger>
      {/* Rows sit 8px inside the card; clear its edge instead of overlapping it. */}
      <TooltipPopup side="left" sideOffset={16}>
        <div className="flex flex-col gap-0.5">
          {tooltip}
          {opensUsage ? <span className="text-muted-foreground">{gt("Open usage")}</span> : null}
        </div>
      </TooltipPopup>
    </Tooltip>
  );
}
