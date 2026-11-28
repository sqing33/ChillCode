import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { Atom, AtomRegistry } from "effect/reactivity";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  threads: [] as ReadonlyArray<unknown>,
}));

vi.mock("./threads", () => ({
  environmentThreadShells: {
    environmentThreadsAtom: (environmentId: string) =>
      Atom.make(() =>
        state.threads.filter(
          (thread) => (thread as { environmentId: string }).environmentId === environmentId,
        ),
      ),
  },
}));

import { comparisonMemberShells } from "./comparison";

const environmentId = EnvironmentId.make("environment-comparison");
const memberThreadId = ThreadId.make("thread-member");
const otherThreadId = ThreadId.make("thread-other");

const now = DateTime.makeUnsafe("2026-01-01T00:00:00Z");

function shell(id: ThreadId, overrides: Record<string, unknown> = {}) {
  return {
    environmentId,
    id,
    projectId: "project-1",
    title: `Member ${id}`,
    providerInstanceId: "codex",
    modelSelection: { instanceId: "codex", model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: "compare/member",
    worktreePath: "/worktrees/member",
    activeProviderThreadId: null,
    lineage: { rootThreadId: id, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    latestRunId: "run-1",
    activeRunId: null,
    status: "running",
    latestRunStartedAt: now,
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
    ...overrides,
  };
}

describe("comparison member shells", () => {
  beforeEach(() => {
    state.threads = [];
  });

  it("reads only the group's member shells", () => {
    state.threads = [shell(memberThreadId), shell(otherThreadId)];
    const registry = AtomRegistry.make();
    const shells = registry.get(
      comparisonMemberShells(JSON.stringify([environmentId, [memberThreadId]])),
    );
    expect([...shells.keys()]).toEqual([memberThreadId]);
    expect(shells.get(memberThreadId)?.branch).toBe("compare/member");
  });

  it("reads nothing when the group has no members", () => {
    state.threads = [shell(memberThreadId)];
    const registry = AtomRegistry.make();
    const shells = registry.get(comparisonMemberShells(JSON.stringify([environmentId, []])));
    expect(shells.size).toBe(0);
  });

  it("reads nothing for a key it cannot parse", () => {
    state.threads = [shell(memberThreadId)];
    const registry = AtomRegistry.make();
    const shells = registry.get(comparisonMemberShells("not json"));
    expect(shells.size).toBe(0);
  });
});
