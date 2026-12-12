import type { ContextWindowSnapshot } from "@t3tools/client-runtime/state/context-window";
import type { ThreadUsageTotals } from "@t3tools/client-runtime/state/thread-usage-totals";
import { expect, it } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { ThreadDetailsContext } from "./ThreadDetailsUsage";

const usage: ContextWindowSnapshot = {
  usedTokens: 47_211,
  totalProcessedTokens: null,
  maxTokens: 258_400,
  remainingTokens: 211_189,
  usedPercentage: 18,
  remainingPercentage: 82,
  inputTokens: null,
  cachedInputTokens: null,
  outputTokens: null,
  reasoningOutputTokens: null,
  lastUsedTokens: null,
  lastInputTokens: null,
  lastCachedInputTokens: null,
  lastOutputTokens: null,
  lastReasoningOutputTokens: null,
  toolUses: null,
  durationMs: null,
  compactsAutomatically: true,
  autoCompactThreshold: null,
  cost: null,
  updatedAt: "2026-11-30T17:30:00.000Z",
};

const totals: ThreadUsageTotals = {
  turns: 12,
  steps: 87,
  inputTokens: 1_240_000,
  cachedInputTokens: 1_083_760,
  cacheCreationTokens: 0,
  outputTokens: 42_100,
  reasoningOutputTokens: 12_300,
  outputTokensPerSecond: 137.6,
  firstTokenMs: 2_400,
  toolCalls: 31,
  subagents: 2,
  otherUsage: null,
};

/** A row's label, secondary reading, and primary value, as the grid laid them out. */
function cells(row: HTMLElement) {
  return [...row.children] as HTMLElement[];
}

it("keeps every primary value on the card's right edge and the secondary reading beside it", async () => {
  await using screen = await render(
    <div className="w-[280px]">
      <ThreadDetailsContext usage={usage} totals={totals} />
    </div>,
    { router: false },
  );

  const rows = [...screen.container.querySelectorAll<HTMLElement>("[aria-label]")];
  // Row labels read "<label>: <value>", so the colon keeps "Context" off the section itself.
  const byLabel = (prefix: string) => {
    const row = rows.find((candidate) =>
      candidate.getAttribute("aria-label")?.startsWith(`${prefix}:`),
    );
    if (row === undefined) throw new Error(`no row labelled ${prefix}`);
    return row;
  };

  // Every row's primary value ends on the same right edge as the context row's.
  const contextRow = byLabel("Context");
  const rightEdge = cells(contextRow).at(-1)!.getBoundingClientRect().right;
  for (const prefix of ["Turns", "Input", "Cache read", "Output", "Speed", "Tool calls"]) {
    const value = cells(byLabel(prefix)).at(-1)!;
    expect(Math.abs(value.getBoundingClientRect().right - rightEdge), prefix).toBeLessThan(1);
  }

  // Input is what billed input leaves once the cache rows take their own share.
  expect(cells(byLabel("Input")).at(-1)!.textContent).toBe("156k");

  // The secondary reading sits in the middle column, left of the primary value.
  const cacheRow = byLabel("Cache read");
  const cacheCells = cells(cacheRow);
  expect(cacheCells).toHaveLength(3);
  expect(cacheCells[1]!.textContent).toBe("87.4%");
  expect(cacheCells[2]!.textContent).toBe("1.08m");
  expect(cacheCells[1]!.getBoundingClientRect().right).toBeLessThan(
    cacheCells[2]!.getBoundingClientRect().left + 1,
  );

  // No secondary reading is clipped: a long row must not squeeze another row's middle column.
  for (const prefix of ["Output", "Speed", "Tool calls"]) {
    const sub = cells(byLabel(prefix))[1]!;
    expect(sub.scrollWidth, prefix).toBeLessThanOrEqual(sub.clientWidth + 1);
  }

  // Turns and steps is one value with no separator and no middle-column reading.
  const turnsRow = byLabel("Turns");
  expect(cells(turnsRow).at(-1)!.textContent).toBe("12 turns 87 steps");
});

it("shows a cache write row only when the provider billed cache writes", async () => {
  const rowLabels = async (cacheCreationTokens: number | null) => {
    await using screen = await render(
      <div className="w-[280px]">
        <ThreadDetailsContext usage={usage} totals={{ ...totals, cacheCreationTokens }} />
      </div>,
      { router: false },
    );
    return [...screen.container.querySelectorAll<HTMLElement>("[aria-label]")].map(
      (row) => row.getAttribute("aria-label")?.split(":")[0],
    );
  };

  expect(await rowLabels(0)).not.toContain("Cache write");
  expect(await rowLabels(null)).not.toContain("Cache write");
  const withWrites = await rowLabels(31_955);
  expect(withWrites).toContain("Cache write");
  // The write row comes right after the read row, so the input rows stay together.
  expect(withWrites.indexOf("Cache write")).toBe(withWrites.indexOf("Cache read") + 1);
});

it("adds a subagent block and a reconciliation total only when other usage was reported", async () => {
  const labels = async (next: ThreadUsageTotals) => {
    await using screen = await render(
      <div className="w-[280px]">
        <ThreadDetailsContext usage={usage} totals={next} />
      </div>,
      { router: false },
    );
    return {
      headings: [...screen.container.querySelectorAll("h3")]
        .map((heading) => heading.textContent)
        .filter((heading) => heading !== "Context window"),
      rows: [...screen.container.querySelectorAll<HTMLElement>("[aria-label]")].map(
        (row) => row.getAttribute("aria-label") ?? "",
      ),
    };
  };

  expect((await labels(totals)).headings).not.toContain("Subagents & compaction");

  const split = await labels({
    ...totals,
    otherUsage: {
      inputTokens: 391_000,
      cachedInputTokens: 312_000,
      cacheCreationTokens: 41_000,
      outputTokens: 21_000,
    },
  });
  expect(split.headings).toEqual(["Subagents & compaction", "Total (for reconciliation)"]);
  // Main rows come first, then the subagent rows, then the total.
  expect(split.rows.filter((row) => row.startsWith("Input:"))).toEqual([
    "Input: 156k",
    "Input: 38k",
    "Input: 1.63m",
  ]);
  expect(split.rows.filter((row) => row.startsWith("Output:"))).toEqual([
    "Output: 42k",
    "Output: 21k",
    "Output: 63k",
  ]);

  const unsplit = await labels({
    ...totals,
    otherUsage: {
      inputTokens: 391_000,
      cachedInputTokens: null,
      cacheCreationTokens: null,
      outputTokens: 21_000,
    },
  });
  expect(unsplit.rows.filter((row) => row.startsWith("Cache read:"))).toHaveLength(1);
  expect(unsplit.rows.filter((row) => row.startsWith("Input:"))).toContain("Input: 391k");
});

it("shows no speed when the provider reported no generation timing", async () => {
  await using screen = await render(
    <div className="w-[280px]">
      <ThreadDetailsContext usage={usage} totals={{ ...totals, outputTokensPerSecond: null }} />
    </div>,
    { router: false },
  );

  const speedRow = [...screen.container.querySelectorAll<HTMLElement>("[aria-label]")].find((row) =>
    row.getAttribute("aria-label")?.startsWith("Speed:"),
  )!;
  expect(cells(speedRow).at(-1)!.textContent).toBe("—");
});

it("shows the totals without a context row when the provider reports no context window", async () => {
  await using screen = await render(
    <div className="w-[280px]">
      <ThreadDetailsContext usage={null} totals={totals} />
    </div>,
    { router: false },
  );

  const labels = [...screen.container.querySelectorAll<HTMLElement>("[aria-label]")].map(
    (row) => row.getAttribute("aria-label")?.split(":")[0],
  );
  expect(labels).not.toContain("Context");
  expect(labels).toContain("Input");
  expect(labels).toContain("Output");
});
