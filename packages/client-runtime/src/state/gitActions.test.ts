import { SourceControlProviderKind, type VcsStatusResult } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { sourceControlClients } from "../sourceControlClients.ts";
import {
  buildMenuItems,
  getGitActionDisabledReason,
  resolveDefaultBranchActionDialogCopy,
  resolveQuickAction,
} from "./gitActions.ts";

function status(overrides: Partial<VcsStatusResult> = {}): VcsStatusResult {
  return {
    isRepo: true,
    hasPrimaryRemote: true,
    isDefaultRef: false,
    refName: "feature/test",
    hasWorkingTreeChanges: false,
    workingTree: { files: [], insertions: 0, deletions: 0 },
    hasUpstream: true,
    aheadCount: 0,
    behindCount: 0,
    pr: null,
    ...overrides,
  };
}

const gitLab = {
  sourceControlProvider: {
    kind: SourceControlProviderKind.make("gitlab"),
    name: "GitLab",
    baseUrl: "https://gitlab.com",
  },
};

const openPr = {
  number: 7,
  title: "Feature",
  url: "https://example.com/pr/7",
  baseRef: "main",
  headRef: "feature/test",
  state: "open" as const,
};

describe("git action copy", () => {
  it("says PR for a GitHub ref", () => {
    expect(resolveQuickAction(status({ aheadCount: 1 }), false).label).toBe("Push & create PR");
    expect(resolveQuickAction(status({ pr: openPr }), false).label).toBe("View PR");
    const [, , prItem] = buildMenuItems(status(), false);
    expect(prItem?.label).toBe("Create PR");
    expect(
      getGitActionDisabledReason({
        item: prItem!,
        gitStatus: status(),
        isBusy: false,
        hasOriginRemote: true,
      }),
    ).toBe("No local commits to include in a PR.");
  });

  it("says MR for a GitLab ref", () => {
    expect(resolveQuickAction(status({ ...gitLab, aheadCount: 1 }), false).label).toBe(
      "Push & create MR",
    );
    expect(
      resolveQuickAction(status({ ...gitLab, hasWorkingTreeChanges: true }), false).label,
    ).toBe("Commit, push & MR");
    expect(resolveQuickAction(status({ ...gitLab, pr: openPr }), false).label).toBe("View MR");
    const [, , prItem] = buildMenuItems(status(gitLab), false);
    expect(prItem?.label).toBe("Create MR");
    expect(
      getGitActionDisabledReason({
        item: prItem!,
        gitStatus: status(gitLab),
        isBusy: false,
        hasOriginRemote: true,
      }),
    ).toBe("No local commits to include in an MR.");
  });

  it("offers creating a PR after the feature branch has been fully pushed", () => {
    const pushed = status({ aheadCount: 0, behindCount: 0, aheadOfDefaultCount: 1 });
    expect(resolveQuickAction(pushed, false)).toMatchObject({
      disabled: false,
      kind: "run_action",
      action: "create_pr",
    });
    expect(resolveQuickAction({ ...pushed, isDefaultRef: true }, false, true).disabled).toBe(true);
  });

  it.each([
    { tracking: "with an upstream", hasUpstream: true },
    { tracking: "without an upstream", hasUpstream: false },
  ])("pushes existing commits from a clean default branch $tracking", ({ hasUpstream }) => {
    const cleanDefaultBranch = status({
      refName: "main",
      isDefaultRef: true,
      hasUpstream,
      aheadCount: 1,
    });
    expect(resolveQuickAction(cleanDefaultBranch, false, true)).toMatchObject({
      disabled: false,
      kind: "run_action",
      action: "push",
    });
  });

  it("names the host's change request in the default-branch dialog", () => {
    const input = { action: "commit_push_pr", branchName: "main", includesCommit: true } as const;
    expect(
      resolveDefaultBranchActionDialogCopy({
        ...input,
        terminology: sourceControlClients.get("github").changeRequest,
      }).title,
    ).toBe("Commit, push & create PR from default branch?");
    expect(
      resolveDefaultBranchActionDialogCopy({
        ...input,
        terminology: sourceControlClients.get("gitlab").changeRequest,
      }).continueLabel,
    ).toBe("Commit, push & create MR");
  });
});

describe("merge into base branch", () => {
  const mergeItem = (overrides: Partial<VcsStatusResult> = {}) =>
    buildMenuItems(status({ aheadOfDefaultCount: 2, ...overrides }), false).find(
      (item) => item.id === "merge",
    )!;

  it("offers a merge on a clean branch that leads its base", () => {
    const item = mergeItem();
    expect(item.label).toBe("Merge into base branch");
    expect(item.disabled).toBe(false);
    expect(item.dialogAction).toBe("merge");
  });

  it("does not offer a merge on the base branch itself", () => {
    const item = mergeItem({ isDefaultRef: true, refName: "main" });
    expect(item.disabled).toBe(true);
    expect(
      getGitActionDisabledReason({
        item,
        gitStatus: status({ isDefaultRef: true, refName: "main", aheadOfDefaultCount: 2 }),
        isBusy: false,
        hasOriginRemote: true,
      }),
    ).toBe("This is the base branch. Merge from a branch cut from it.");
  });

  it("does not offer a merge while the worktree has uncommitted changes", () => {
    const overrides = { hasWorkingTreeChanges: true, aheadOfDefaultCount: 2 };
    const item = mergeItem(overrides);
    expect(item.disabled).toBe(true);
    expect(
      getGitActionDisabledReason({
        item,
        gitStatus: status(overrides),
        isBusy: false,
        hasOriginRemote: true,
      }),
    ).toBe("Commit or stash local changes before merging.");
  });

  it("does not offer a merge when the base already contains the branch", () => {
    const overrides = { aheadCount: 0, aheadOfDefaultCount: 0 };
    const item = mergeItem(overrides);
    expect(item.disabled).toBe(true);
    expect(
      getGitActionDisabledReason({
        item,
        gitStatus: status(overrides),
        isBusy: false,
        hasOriginRemote: true,
      }),
    ).toBe("Nothing to merge: the base branch already contains this branch.");
  });

  it("does not offer a merge from a detached HEAD", () => {
    const overrides = { refName: null, aheadOfDefaultCount: 2 };
    const item = mergeItem(overrides);
    expect(item.disabled).toBe(true);
    expect(
      getGitActionDisabledReason({
        item,
        gitStatus: status(overrides),
        isBusy: false,
        hasOriginRemote: true,
      }),
    ).toBe("Detached HEAD: checkout a branch before merging.");
  });

  it("offers a merge without a remote, since the merge is local", () => {
    const item = buildMenuItems(
      status({ hasPrimaryRemote: false, hasUpstream: false, aheadOfDefaultCount: 1 }),
      false,
      false,
    ).find((entry) => entry.id === "merge")!;
    expect(item.disabled).toBe(false);
  });
});
