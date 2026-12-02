import { describe, expect, it } from "vite-plus/test";

import { buildThreadActionMenuItems, type ThreadActionMenuState } from "./threadActionMenu.logic";

const baseState: ThreadActionMenuState = {
  canOperate: true,
  branch: null,
  projectFilter: null,
  isPinned: false,
  isSettled: false,
  autoSettleEnabled: true,
  isSnoozed: false,
  canSnoozeNow: true,
  isRegeneratingTitle: false,
  isRunning: false,
  hasCompletedRun: true,
  supports: {
    settlement: true,
    autoSettleOptOut: true,
    snooze: true,
    pinning: true,
    titleRegeneration: true,
  },
  snoozePresets: [
    { id: "hour", label: "In 1 hour", whenLabel: "3:00 PM", snoozedUntil: "2026-08-07T15:00:00Z" },
  ],
};

describe("buildThreadActionMenuItems", () => {
  it.each([false, true])(
    "disables both lifecycle directions without permission (reversed: %s)",
    (reversed) => {
      const items = buildThreadActionMenuItems({
        ...baseState,
        canOperate: false,
        isPinned: reversed,
        isSettled: reversed,
        isSnoozed: reversed,
      });
      const expected = reversed
        ? [
            "unpin",
            "unsettle",
            "unsnooze",
            "rename",
            "regenerate-title",
            "auto-settle",
            "archive",
            "delete",
          ]
        : [
            "pin",
            "settle",
            "snooze",
            "rename",
            "regenerate-title",
            "auto-settle",
            "archive",
            "delete",
          ];
      expect(items.filter((item) => item.disabled).map((item) => item.id)).toEqual(expected);
      expect(
        items.find((item) => item.id === "snooze")?.children?.every((child) => child.disabled) ??
          true,
      ).toBe(true);
    },
  );

  it("disables archive and turning into a project while the thread is running", () => {
    const items = buildThreadActionMenuItems({
      ...baseState,
      isRunning: true,
      canTurnIntoProject: true,
    });
    expect(items.find((item) => item.id === "archive")?.disabled).toBe(true);
    expect(items.find((item) => item.id === "turn-into-project")?.disabled).toBe(true);
  });

  it.each([
    ["while the thread is running", { isRunning: true }],
    ["before any run has completed", { hasCompletedRun: false }],
  ])("omits mark unread %s", (_, overrides) => {
    const items = buildThreadActionMenuItems({ ...baseState, ...overrides });
    expect(items.map((item) => item.id)).not.toContain("mark-unread");
  });

  it("disables only rename where no inline title editor exists", () => {
    const items = buildThreadActionMenuItems({ ...baseState, canRename: false });
    expect(items.filter((item) => item.disabled).map((item) => item.id)).toEqual(["rename"]);
  });

  it("offers to swap the sides while the thread is shown beside the open one", () => {
    const items = buildThreadActionMenuItems({ ...baseState, splitBeside: true });
    expect(items.map((item) => item.id)).toContain("swap-sides");
    expect(items.map((item) => item.id)).not.toContain("open-beside");
  });

  it("offers to open the thread beside the open one when it is not shown there", () => {
    const items = buildThreadActionMenuItems({ ...baseState, splitBeside: false });
    expect(items.map((item) => item.id)).toContain("open-beside");
    expect(items.map((item) => item.id)).not.toContain("swap-sides");
  });

  it.each([{}, { splitBeside: null }])(
    "offers no split where none can be made (%o)",
    (overrides) => {
      const items = buildThreadActionMenuItems({ ...baseState, ...overrides });
      expect(items.map((item) => item.id)).not.toContain("open-beside");
      expect(items.map((item) => item.id)).not.toContain("swap-sides");
    },
  );

  it("keeps the split available to a client that cannot operate threads", () => {
    const items = buildThreadActionMenuItems({
      ...baseState,
      canOperate: false,
      splitBeside: false,
    });
    expect(items.find((item) => item.id === "open-beside")?.disabled).not.toBe(true);
  });
});
