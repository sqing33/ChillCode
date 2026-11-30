import { describe, expect, it } from "vite-plus/test";

import {
  classifyWorktreeStatus,
  partitionWorktreeReviews,
  unavailableWorktreeClassification,
  type WorktreeStatusInput,
} from "./bulkWorktreeCleanup";

function status(overrides: Partial<WorktreeStatusInput> = {}): WorktreeStatusInput {
  return {
    isRepo: true,
    isDefaultRef: false,
    hasWorkingTreeChanges: false,
    aheadOfDefaultCount: 0,
    ...overrides,
  };
}

describe("classifyWorktreeStatus", () => {
  it("calls a branch with nothing beyond the default branch safe", () => {
    expect(classifyWorktreeStatus(status())).toEqual({
      risk: "safe",
      reason: null,
      aheadOfDefaultCount: 0,
    });
  });

  it.each([
    ["a path that is not a git checkout", status({ isRepo: false }), "not-a-repository"],
    ["uncommitted changes", status({ hasWorkingTreeChanges: true }), "uncommitted-changes"],
    [
      "a server that sent no divergence against the default branch",
      status({ aheadOfDefaultCount: undefined }),
      "unknown-divergence",
    ],
    [
      "commits not merged into the default branch",
      status({ aheadOfDefaultCount: 3 }),
      "unmerged-commits",
    ],
    [
      "a checkout of the default branch itself",
      status({ isDefaultRef: true }),
      "on-default-branch",
    ],
  ])("keeps %s out of the merged group", (_label, input, reason) => {
    expect(classifyWorktreeStatus(input).risk).toBe("unsafe");
    expect(classifyWorktreeStatus(input).reason).toBe(reason);
  });

  it("reports how far an unmerged branch leads the default branch", () => {
    expect(classifyWorktreeStatus(status({ aheadOfDefaultCount: 7 })).aheadOfDefaultCount).toBe(7);
  });

  it("does not fall back to the upstream divergence when the default-branch one is missing", () => {
    // aheadOfDefaultCount absent must stay unsafe even if the caller holds a zero aheadCount.
    const classification = classifyWorktreeStatus(status({ aheadOfDefaultCount: undefined }));
    expect(classification.risk).toBe("unsafe");
    expect(classification.aheadOfDefaultCount).toBeNull();
  });

  it("treats an unreadable status as unsafe", () => {
    expect(unavailableWorktreeClassification()).toEqual({
      risk: "unsafe",
      reason: "status-unavailable",
      aheadOfDefaultCount: null,
    });
  });
});

describe("partitionWorktreeReviews", () => {
  it("collects the merged worktrees into one group and keeps the rest apart", () => {
    const reviews = [
      { item: "a", classification: classifyWorktreeStatus(status()) },
      { item: "b", classification: classifyWorktreeStatus(status({ aheadOfDefaultCount: 2 })) },
      { item: "c", classification: unavailableWorktreeClassification() },
      { item: "d", classification: classifyWorktreeStatus(status()) },
    ];
    const { safe, unsafe } = partitionWorktreeReviews(reviews);
    expect(safe.map((review) => review.item)).toEqual(["a", "d"]);
    expect(unsafe.map((review) => review.item)).toEqual(["b", "c"]);
  });

  it("returns two empty groups for no reviews", () => {
    expect(partitionWorktreeReviews([])).toEqual({ safe: [], unsafe: [] });
  });
});
