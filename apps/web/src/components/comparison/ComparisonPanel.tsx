import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { formatSubagentDisplayTitle } from "@t3tools/client-runtime/state/subagent-display";
import type { RuntimeSubagentStatus } from "@t3tools/client-runtime/state/subagentRuntime";
import type { ComparisonGetGroupResult, ScopedThreadRef } from "@t3tools/contracts";
import { formatModelSlugName } from "@t3tools/shared/model";
import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import { BotIcon, GitBranchIcon } from "lucide-react";
import { T, useGT, useMessages } from "gt-react";

import { useDiffPanelStore } from "../../diffPanelStore";
import { comparisonGroup, comparisonMemberShells } from "../../state/comparison";
import { useEnvironmentQuery } from "../../state/query";
import { buildThreadRouteParams } from "../../threadRoutes";
import { useRightPanelStore } from "../../rightPanelStore";
import { AgentElapsed } from "../chat/AgentElapsed";
import {
  ThreadRelationshipIcon,
  threadRelationshipStatusLabel,
} from "../chat/ThreadRelationshipIcon";
import { Button } from "../ui/button";
import { ComparisonActions } from "./ComparisonActions";
import { cn } from "~/lib/utils";

/** A member's run status in the vocabulary the elapsed helper and the status dot share. */
const MEMBER_STATUS_BY_RUN_STATUS: Readonly<Record<string, RuntimeSubagentStatus>> = {
  preparing: "pending",
  queued: "pending",
  starting: "pending",
  running: "running",
  waiting: "waiting",
  completed: "completed",
  failed: "failed",
  cancelled: "cancelled",
  interrupted: "interrupted",
  rolled_back: "interrupted",
  pending: "pending",
  idle: "idle",
};

function memberStatus(status: string): RuntimeSubagentStatus {
  return MEMBER_STATUS_BY_RUN_STATUS[status] ?? "idle";
}

/**
 * A member's run as the elapsed helper reads it. The shell carries the timestamps, so the
 * panel never reads a member's transcript.
 */
function memberTiming(
  shell: EnvironmentThreadShell | null,
  status: RuntimeSubagentStatus,
): {
  readonly status: RuntimeSubagentStatus;
  readonly startedAt: string | null;
  readonly completedAt: string | null;
} {
  const run = shell?.latestRun ?? null;
  return {
    status,
    startedAt: run?.startedAt ?? null,
    completedAt: run?.completedAt ?? null,
  };
}

function ComparisonMemberRow(props: {
  readonly member: ComparisonGetGroupResult["members"][number];
  readonly threadRef: ScopedThreadRef;
  readonly shell: EnvironmentThreadShell | null;
  readonly baseRef: string | null;
}) {
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const { member, threadRef, shell } = props;
  const status = memberStatus(shell?.runtime?.status ?? member.status);
  const failed = status === "failed";
  const timing = memberTiming(shell, status);
  const modelLabel =
    member.model.trim() === "" ? gt("Unknown model") : formatModelSlugName(member.model);
  const title =
    member.title.trim() === "" ? gt("Comparison member") : formatSubagentDisplayTitle(member.title);

  const viewDiff = () => {
    useDiffPanelStore.getState().selectGitScope(threadRef, "branch");
    if (props.baseRef !== null) {
      useDiffPanelStore.getState().selectBranchBaseRef(threadRef, props.baseRef);
    }
    useRightPanelStore.getState().open(threadRef, "diff");
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(threadRef),
    });
  };

  return (
    <li className="flex min-h-8 items-center gap-2 rounded-lg py-1 pr-1 pl-2">
      <ThreadRelationshipIcon status={status} fallbackIcon={BotIcon} />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm font-medium leading-4 text-foreground/85">
          {title}
        </span>
        <span className="mt-0.5 flex min-w-0 items-center gap-1.5 text-2xs text-muted-foreground">
          <span className="min-w-0 truncate">{modelLabel}</span>
          {member.branch !== null ? (
            <>
              <span aria-hidden>·</span>
              <span className="flex min-w-0 items-center gap-1">
                <GitBranchIcon aria-hidden className="size-3 shrink-0" />
                <span className="truncate">{member.branch}</span>
              </span>
            </>
          ) : null}
          {member.changedFileCount !== undefined ? (
            <>
              <span aria-hidden>·</span>
              <span className="shrink-0 tabular-nums">
                {gt("{count, plural, one {{count} file} other {{count} files}}", {
                  count: member.changedFileCount,
                })}
              </span>
            </>
          ) : null}
        </span>
      </span>
      <span
        className={cn(
          "shrink-0 text-2xs tabular-nums",
          failed ? "text-destructive" : "text-muted-foreground",
        )}
      >
        {timing.startedAt !== null ? (
          <AgentElapsed agent={timing} compact />
        ) : (
          threadRelationshipStatusLabel(status, messages)
        )}
      </span>
      <Button size="xs" variant="ghost" className="shrink-0" onClick={viewDiff}>
        <T>View diff</T>
      </Button>
    </li>
  );
}

/**
 * The comparison group's members: one row per implementation, with its status, model and
 * changed-file count, and a way into that member's diff.
 */
export function ComparisonPanel(props: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const { threadRef } = props;
  const query = useEnvironmentQuery(
    comparisonGroup({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId },
    }),
  );
  const data: ComparisonGetGroupResult | null = query.data;
  const memberShells = useAtomValue(
    comparisonMemberShells(
      JSON.stringify([
        threadRef.environmentId,
        data === null ? [] : data.members.map((member) => member.threadId),
      ]),
    ),
  );

  if (data === null) {
    return (
      <p className="p-3 text-xs text-muted-foreground">
        {query.isPending ? gt("Loading comparison…") : gt("This thread is not in a comparison.")}
      </p>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col" data-comparison-panel>
      <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
        {data.members.length === 0 ? (
          <p className="p-3 text-xs text-muted-foreground">{gt("No members have run yet.")}</p>
        ) : (
          <ul className="flex flex-col gap-0.5">
            {data.members.map((member) => (
              <ComparisonMemberRow
                key={member.threadId}
                member={member}
                threadRef={scopeThreadRef(threadRef.environmentId, member.threadId)}
                shell={memberShells.get(member.threadId) ?? null}
                baseRef={data.group?.baseRef ?? null}
              />
            ))}
          </ul>
        )}
      </div>
      <ComparisonActions threadRef={threadRef} data={data} />
    </div>
  );
}
