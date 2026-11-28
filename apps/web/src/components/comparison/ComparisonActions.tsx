import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  formatComposerContextReference,
  threadContextRecord,
} from "@t3tools/shared/composerContextReferences";
import type { ComparisonGetGroupResult, ScopedThreadRef } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { PlusIcon } from "lucide-react";
import { useGT } from "gt-react";

import { useComposerDraftStore } from "../../composerDraftStore";
import { useNewThreadHandler } from "../../hooks/useHandleNewThread";
import { buildThreadRouteParams } from "../../threadRoutes";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { Button } from "../ui/button";

/**
 * The lead agent compares the members itself: each chip carries a thread reference the provider
 * turns into "read this with t3_thread_read", so nothing here copies a diff.
 */
const MERGE_INSTRUCTION =
  "把这几个实现合并成一个。逐个文件决定采纳谁，或重写。冲突时说明理由。";

export function ComparisonActions(props: {
  readonly threadRef: ScopedThreadRef;
  readonly data: ComparisonGetGroupResult;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const { threadRef, data } = props;
  const group = data.group;
  const openDraft = useNewThreadHandler();

  if (group === null) return null;

  const runAnother = async () => {
    const opened = await openDraft(
      scopeProjectRef(threadRef.environmentId, group.projectId),
    ).catch(() => null);
    if (opened === null) return;
    const store = useComposerDraftStore.getState();
    store.setPrompt(opened.draftId, group.prompt);
    store.setComparisonGroupId(opened.draftId, group.id);
  };

  const merge = () => {
    const store = useComposerDraftStore.getState();
    const lead = scopeThreadRef(threadRef.environmentId, group.leadThreadId);
    const references = data.members.map((member) => {
      const ref = scopeThreadRef(threadRef.environmentId, member.threadId);
      return formatComposerContextReference(threadContextRecord(ref, member.title));
    });
    // Prefilled, never sent: the merge is the user's call, and the prompt is theirs to edit.
    store.setPrompt(lead, [MERGE_INSTRUCTION, "", ...references].join("\n"));
    store.setThreadContexts(
      lead,
      data.members.map((member) =>
        threadContextRecord(
          scopeThreadRef(threadRef.environmentId, member.threadId),
          member.title,
        ),
      ),
    );
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(lead),
    });
  };

  return (
    <div className="flex flex-col gap-1 border-t border-border/70 p-1.5">
      <Button size="xs" variant="ghost" className="justify-start" onClick={() => void runAnother()}>
        <PlusIcon className="size-3.5" />
        {gt("Run another with the same prompt")}
      </Button>
      <Button
        size="xs"
        variant="ghost"
        className="justify-start"
        disabled={data.members.length === 0}
        onClick={merge}
      >
        <PullRequestGlyph.merged className="size-3.5" />
        {gt("Merge these implementations")}
      </Button>
    </div>
  );
}
