import {
  NodeId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Run,
  type TurnTokenUsage,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { ThreadStructureTurnItem } from "./models.ts";
import { cacheHitPercent, deriveThreadUsageTotals } from "./threadUsageTotals.ts";

const providerThreadId = ProviderThreadId.make("provider-thread-1");
const otherProviderThreadId = ProviderThreadId.make("provider-thread-2");

function providerTurn(
  id: string,
  usage: TurnTokenUsage | undefined,
  threadId = providerThreadId,
): OrchestrationV2ProviderTurn {
  return {
    id: ProviderTurnId.make(id),
    providerThreadId: threadId,
    nodeId: NodeId.make(`node-${id}`),
    runAttemptId: null,
    nativeTurnRef: null,
    ordinal: 1,
    status: "completed",
    startedAt: null,
    completedAt: null,
    ...(usage === undefined ? {} : { turnTokenUsage: usage }),
  };
}

function run(id: string, status: OrchestrationV2Run["status"]): OrchestrationV2Run {
  return { id: RunId.make(id), status } as OrchestrationV2Run;
}

function usage(overrides: Partial<TurnTokenUsage> = {}): TurnTokenUsage {
  return {
    usageStatus: "complete",
    usageScope: "main_agent",
    inputTokens: 1000,
    cachedInputTokens: 800,
    outputTokens: 200,
    reasoningTokens: 50,
    hasSubagents: false,
    ...overrides,
  } as TurnTokenUsage;
}

function toolItem(type: string): { readonly item: ThreadStructureTurnItem } {
  return { item: { type } as ThreadStructureTurnItem };
}

describe("deriveThreadUsageTotals", () => {
  it("counts a run per turn and a provider turn per step, skipping rolled-back runs", () => {
    const totals = deriveThreadUsageTotals({
      runs: [run("run-1", "completed"), run("run-2", "rolled_back"), run("run-3", "failed")],
      providerThreads: [{ id: providerThreadId }],
      providerTurns: [
        providerTurn("turn-1", usage()),
        providerTurn("turn-2", usage()),
        providerTurn("turn-3", usage()),
      ],
      visibleTurnItems: [],
      subagents: [],
    });

    expect(totals.turns).toBe(2);
    expect(totals.steps).toBe(3);
  });

  it("sums tokens across turns and reads cache and reasoning as subsets", () => {
    const totals = deriveThreadUsageTotals({
      runs: [],
      providerThreads: [{ id: providerThreadId }],
      providerTurns: [
        providerTurn(
          "turn-1",
          usage({ inputTokens: 1000, cachedInputTokens: 900, cacheCreationTokens: 50 }),
        ),
        providerTurn("turn-2", usage({ inputTokens: 1000, cachedInputTokens: 100 })),
      ],
      visibleTurnItems: [],
      subagents: [],
    });

    expect(totals.inputTokens).toBe(2000);
    expect(totals.cachedInputTokens).toBe(1000);
    expect(totals.cacheCreationTokens).toBe(50);
    expect(cacheHitPercent(totals)).toBe(50);
  });

  it("leaves a counter null when no turn reported it, so a surface never shows a false zero", () => {
    const totals = deriveThreadUsageTotals({
      runs: [],
      providerThreads: [{ id: providerThreadId }],
      providerTurns: [providerTurn("turn-1", undefined)],
      visibleTurnItems: [],
      subagents: [],
    });

    expect(totals.inputTokens).toBeNull();
    expect(totals.cachedInputTokens).toBeNull();
    expect(totals.cacheCreationTokens).toBeNull();
    expect(totals.outputTokens).toBeNull();
    expect(totals.reasoningOutputTokens).toBeNull();
    expect(totals.outputTokensPerSecond).toBeNull();
    expect(totals.firstTokenMs).toBeNull();
    expect(cacheHitPercent(totals)).toBeNull();
  });

  it("counts a native subagent's provider thread as its own, not as this thread's steps", () => {
    const totals = deriveThreadUsageTotals({
      runs: [],
      providerThreads: [{ id: providerThreadId }],
      providerTurns: [
        providerTurn("turn-1", usage()),
        providerTurn("child-turn", usage({ inputTokens: 5000 }), otherProviderThreadId),
      ],
      visibleTurnItems: [],
      subagents: [],
    });

    expect(totals.steps).toBe(1);
    expect(totals.inputTokens).toBe(1000);
  });

  it("weights speed by output tokens over summed generation time", () => {
    const totals = deriveThreadUsageTotals({
      runs: [],
      providerThreads: [{ id: providerThreadId }],
      providerTurns: [
        providerTurn(
          "turn-1",
          usage({ outputTokens: 100, timing: { firstTokenMs: 500, generationMs: 1000 } }),
        ),
        providerTurn(
          "turn-2",
          usage({ outputTokens: 900, timing: { firstTokenMs: 1500, generationMs: 3000 } }),
        ),
      ],
      visibleTurnItems: [],
      subagents: [],
    });

    // 1000 tokens over 4s, not the mean of 100 tok/s and 300 tok/s.
    expect(totals.outputTokensPerSecond).toBe(250);
    expect(totals.firstTokenMs).toBe(1000);
  });

  it("drops a turn whose timing implies an impossible speed instead of averaging it in", () => {
    const totals = deriveThreadUsageTotals({
      runs: [],
      providerThreads: [{ id: providerThreadId }],
      providerTurns: [
        providerTurn(
          "turn-1",
          usage({ outputTokens: 100, timing: { generationMs: 1000, firstTokenMs: 100 } }),
        ),
        // A clock jump: 5,000,000 tokens in 1ms.
        providerTurn(
          "turn-2",
          usage({ outputTokens: 5_000_000, timing: { generationMs: 1, firstTokenMs: 1 } }),
        ),
      ],
      visibleTurnItems: [],
      subagents: [],
    });

    expect(totals.outputTokensPerSecond).toBe(100);
    expect(totals.firstTokenMs).toBe(100);
  });

  it("counts tool calls and subagents separately", () => {
    const totals = deriveThreadUsageTotals({
      runs: [],
      providerThreads: [{ id: providerThreadId }],
      providerTurns: [],
      visibleTurnItems: [
        toolItem("command_execution"),
        toolItem("file_change"),
        toolItem("dynamic_tool"),
        toolItem("mcp_tool_call"),
        toolItem("subagent"),
        toolItem("assistant_message"),
        toolItem("reasoning"),
      ],
      subagents: [{}, {}],
    });

    expect(totals.toolCalls).toBe(4);
    expect(totals.subagents).toBe(2);
  });
});

describe("deriveThreadUsageTotals other usage", () => {
  const derive = (usages: ReadonlyArray<TurnTokenUsage>) =>
    deriveThreadUsageTotals({
      runs: [],
      providerThreads: [{ id: providerThreadId }],
      providerTurns: usages.map((turnUsage, index) => providerTurn(`turn-${index}`, turnUsage)),
      visibleTurnItems: [],
      subagents: [],
    });

  it("is null when no turn reported usage beyond the main agent", () => {
    expect(derive([usage()]).otherUsage).toBeNull();
    expect(
      derive([usage({ otherUsage: { inputTokens: 0, outputTokens: 0 } })]).otherUsage,
    ).toBeNull();
  });

  it("sums subagent usage and its cache split across turns", () => {
    const totals = derive([
      usage({
        otherUsage: {
          inputTokens: 500,
          outputTokens: 20,
          cachedInputTokens: 300,
          cacheCreationTokens: 100,
        },
      }),
      usage({
        otherUsage: {
          inputTokens: 250,
          outputTokens: 10,
          cachedInputTokens: 200,
          cacheCreationTokens: 0,
        },
      }),
    ]);

    expect(totals.otherUsage).toEqual({
      inputTokens: 750,
      outputTokens: 30,
      cachedInputTokens: 500,
      cacheCreationTokens: 100,
    });
    expect(totals.inputTokens).toBe(2000);
  });

  it("drops the cache split when any turn could not report one", () => {
    const totals = derive([
      usage({
        otherUsage: {
          inputTokens: 500,
          outputTokens: 20,
          cachedInputTokens: 300,
          cacheCreationTokens: 100,
        },
      }),
      usage({ otherUsage: { inputTokens: 250, outputTokens: 10 } }),
    ]);

    expect(totals.otherUsage).toEqual({
      inputTokens: 750,
      outputTokens: 30,
      cachedInputTokens: null,
      cacheCreationTokens: null,
    });
  });
});
