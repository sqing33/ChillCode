import type { VcsStatusResult } from "@t3tools/contracts";

/** The fields that decide whether a worktree's work has already shipped. */
export type WorktreeStatusInput = Pick<
  VcsStatusResult,
  "isRepo" | "isDefaultRef" | "hasWorkingTreeChanges" | "aheadOfDefaultCount"
>;

export type WorktreeRiskReason =
  /** The path is not a git checkout, so nothing about its commits can be proven. */
  | "not-a-repository"
  /** Work in the checkout would be lost with it. */
  | "uncommitted-changes"
  /** The server sent no divergence against the default branch, so "merged" is unproven. */
  | "unknown-divergence"
  | "unmerged-commits"
  /** The checkout is the default branch itself; an empty divergence proves nothing. */
  | "on-default-branch"
  /** The status read failed, so nothing is known. */
  | "status-unavailable";

export interface WorktreeClassification {
  readonly risk: "safe" | "unsafe";
  readonly reason: WorktreeRiskReason | null;
  /** How many commits the branch leads the default branch by, when the server reported it. */
  readonly aheadOfDefaultCount: number | null;
}

/**
 * Whether deleting a worktree alongside its thread can lose work.
 *
 * Anything unproven is unsafe: a single merged-looking worktree deleted on a guess costs a
 * checkout, while an extra confirmation costs one click.
 */
export function classifyWorktreeStatus(status: WorktreeStatusInput): WorktreeClassification {
  const ahead = status.aheadOfDefaultCount ?? null;
  if (!status.isRepo) {
    return { risk: "unsafe", reason: "not-a-repository", aheadOfDefaultCount: ahead };
  }
  if (status.hasWorkingTreeChanges) {
    return { risk: "unsafe", reason: "uncommitted-changes", aheadOfDefaultCount: ahead };
  }
  // `aheadOfDefaultCount` is optional on the wire, and `aheadCount` measures against the upstream
  // rather than the default branch, so a missing value must not fall back to it.
  if (ahead === null) {
    return { risk: "unsafe", reason: "unknown-divergence", aheadOfDefaultCount: null };
  }
  if (ahead > 0) {
    return { risk: "unsafe", reason: "unmerged-commits", aheadOfDefaultCount: ahead };
  }
  if (status.isDefaultRef) {
    return { risk: "unsafe", reason: "on-default-branch", aheadOfDefaultCount: ahead };
  }
  return { risk: "safe", reason: null, aheadOfDefaultCount: ahead };
}

/** A worktree whose status could not be read at all. */
export function unavailableWorktreeClassification(): WorktreeClassification {
  return { risk: "unsafe", reason: "status-unavailable", aheadOfDefaultCount: null };
}

export interface WorktreeReview<T> {
  readonly item: T;
  readonly classification: WorktreeClassification;
}

/**
 * Splits reviewed worktrees into the one prompt that covers everything already merged and the
 * per-worktree prompts that must name why each one is risky.
 */
export function partitionWorktreeReviews<T>(reviews: ReadonlyArray<WorktreeReview<T>>): {
  readonly safe: ReadonlyArray<WorktreeReview<T>>;
  readonly unsafe: ReadonlyArray<WorktreeReview<T>>;
} {
  const safe: WorktreeReview<T>[] = [];
  const unsafe: WorktreeReview<T>[] = [];
  for (const review of reviews) {
    (review.classification.risk === "safe" ? safe : unsafe).push(review);
  }
  return { safe, unsafe };
}
