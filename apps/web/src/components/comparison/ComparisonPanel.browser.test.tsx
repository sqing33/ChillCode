import { EnvironmentId, ThreadId, type ComparisonGetGroupResult } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";

const state = vi.hoisted(() => ({
  group: null as ComparisonGetGroupResult | null,
  memberShells: new Map<string, unknown>(),
}));

vi.mock("~/state/comparison", () => ({
  comparisonGroup: () => ({ __query: true }),
  comparisonMemberShells: (key: string) => ({ __shells: key }),
}));

vi.mock("~/state/query", () => ({
  useEnvironmentQuery: () => ({
    data: state.group,
    error: null,
    isPending: false,
    isSuccess: state.group !== null,
    refresh: () => {},
  }),
}));

vi.mock("@effect/atom-react", async (original) => ({
  ...(await original()),
  useAtomValue: (atom: { readonly __shells: string }) => {
    const threadIds = JSON.parse(atom.__shells)[1] as ReadonlyArray<string>;
    return new Map(threadIds.map((id) => [id, state.memberShells.get(id) ?? null]));
  },
}));

import { ComparisonPanel } from "./ComparisonPanel";
import { useDiffPanelStore } from "~/diffPanelStore";
import { useRightPanelStore } from "~/rightPanelStore";

const environmentId = EnvironmentId.make("environment-comparison");
const leadThreadId = ThreadId.make("thread-lead");
const memberThreadId = ThreadId.make("thread-member");

it("renders the group's members with their status, model and changed files", async () => {
  state.group = {
    group: {
      id: leadThreadId as never,
      leadThreadId,
      projectId: "project-1" as never,
      prompt: "Add a login form",
      baseRef: "main",
      createdAt: null as never,
    },
    members: [
      {
        threadId: memberThreadId,
        title: "Add a login form",
        status: "completed",
        model: "claude-opus-4",
        providerInstanceId: "claude",
        worktreePath: "/worktrees/member",
        branch: "compare/member",
        changedFileCount: 3,
      },
    ],
  };
  state.memberShells.clear();

  await using screen = await render(
    <ComparisonPanel threadRef={{ environmentId, threadId: leadThreadId }} />,
  );

  await expect.element(screen.getByText("Add a login form")).toBeVisible();
  await expect.element(screen.getByText("Claude Opus 4")).toBeVisible();
  await expect.element(screen.getByText("3 files")).toBeVisible();
  await expect.element(screen.getByText("compare/member")).toBeVisible();

  // The status reads before the action, so the row ends with what the user can do.
  const text = screen.container.querySelector("li")!.textContent ?? "";
  expect(text.indexOf("Done")).toBeGreaterThan(-1);
  expect(text.indexOf("View diff")).toBeGreaterThan(text.indexOf("Done"));
});

it("keeps a long member row inside a narrow panel", async () => {
  state.group = {
    group: {
      id: leadThreadId as never,
      leadThreadId,
      projectId: "project-1" as never,
      prompt: "Add a login form",
      baseRef: "main",
      createdAt: null as never,
    },
    members: [
      {
        threadId: memberThreadId,
        title: "A very long implementation title that would overflow a narrow panel",
        status: "completed",
        model: "claude-opus-4",
        providerInstanceId: "claude",
        worktreePath: "/worktrees/member",
        branch: "compare/a-very-long-branch-name-for-the-comparison",
        changedFileCount: 128,
      },
    ],
  };
  state.memberShells.clear();

  const container = document.createElement("div");
  container.style.width = "320px";
  container.style.height = "400px";
  await using screen = await render(
    <ComparisonPanel threadRef={{ environmentId, threadId: leadThreadId }} />,
    { container },
  );

  const row = screen.container.querySelector("li")!;
  expect(row.scrollWidth).toBeLessThanOrEqual(row.getBoundingClientRect().width + 1);
});

it("opens the member's diff panel against the group's base ref", async () => {
  const diffSelections: Array<{ threadId: string; scope: string; baseRef: string | null }> = [];
  const opened: Array<{ threadId: string; kind: string }> = [];

  const originalDiffStore = useDiffPanelStore.getState();
  useDiffPanelStore.setState({
    ...originalDiffStore,
    selectGitScope: (ref: { threadId: string }, scope: string) => {
      diffSelections.push({ threadId: ref.threadId, scope, baseRef: null });
    },
    selectBranchBaseRef: (ref: { threadId: string }, baseRef: string | null) => {
      diffSelections.push({ threadId: ref.threadId, scope: "base", baseRef });
    },
  });
  const originalPanelStore = useRightPanelStore.getState();
  useRightPanelStore.setState({
    ...originalPanelStore,
    open: (ref: { threadId: string }, kind: string) => {
      opened.push({ threadId: ref.threadId, kind });
    },
  });

  await using screen = await render(
    <ComparisonPanel threadRef={{ environmentId, threadId: leadThreadId }} />,
  );

  const viewDiff = screen.getByRole("button", { name: "View diff" });
  await userEvent.click(viewDiff);

  expect(diffSelections).toEqual([
    { threadId: memberThreadId, scope: "branch", baseRef: null },
    { threadId: memberThreadId, scope: "base", baseRef: "main" },
  ]);
  expect(opened).toEqual([{ threadId: memberThreadId, kind: "diff" }]);
});
