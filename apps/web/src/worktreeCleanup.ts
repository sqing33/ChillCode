import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import type { ThreadId } from "@t3tools/contracts";

import type { ThreadShell } from "./types";

/**
 * Whether the server's worktree occupants still name a thread other than the one being deleted.
 * `removedIds` are the threads this delete takes with it: a thread's side chats, and in a batch
 * every other thread going in the same pass.
 */
export function worktreeHasOtherOccupants(
  occupantThreadIds: ReadonlyArray<ThreadId>,
  threadId: ThreadId,
  removedIds: ReadonlySet<ThreadId>,
): boolean {
  return occupantThreadIds.some((id) => id !== threadId && !removedIds.has(id));
}

export function getOrphanedWorktreePathForThread(
  threads: ReadonlyArray<Pick<ThreadShell, "id" | "worktreePath">>,
  threadId: ThreadShell["id"],
): string | null {
  const targetThread = threads.find((thread) => thread.id === threadId);
  if (!targetThread) {
    return null;
  }

  const targetWorktreePath = targetThread.worktreePath?.trim();
  if (!targetWorktreePath) {
    return null;
  }

  // Threads can store one worktree as `/repo/wt` and `/repo/wt/`, and
  // confirming deletion force-removes the checkout for every thread on it.
  const targetKey = normalizeProjectPathForComparison(targetWorktreePath);
  const isShared = threads.some(
    (thread) =>
      thread.id !== threadId &&
      thread.worktreePath !== null &&
      normalizeProjectPathForComparison(thread.worktreePath) === targetKey,
  );

  return isShared ? null : targetWorktreePath;
}

export function formatWorktreePathForDisplay(worktreePath: string): string {
  const trimmed = worktreePath.trim();
  if (!trimmed) {
    return worktreePath;
  }

  const normalized = trimmed.replace(/\\/g, "/").replace(/\/+$/, "");
  const parts = normalized.split("/");
  const lastPart = parts[parts.length - 1]?.trim() ?? "";
  return lastPart.length > 0 ? lastPart : trimmed;
}
