import { describe, expect, it } from "vite-plus/test";

import {
  resolveThreadDetailsVisibility,
  setThreadDetailsItem,
  THREAD_DETAILS_ITEMS,
} from "./threadDetailsItems";

const usage = THREAD_DETAILS_ITEMS.find((item) => item.id === "usage")!;
const servers = THREAD_DETAILS_ITEMS.find((item) => item.id === "servers")!;

describe("thread details items", () => {
  it("shows every item, Usage and Context included, by default", () => {
    const visibility = resolveThreadDetailsVisibility({ threadDetailsItems: {} });
    expect(Object.values(visibility).every(Boolean)).toBe(true);
    expect(THREAD_DETAILS_ITEMS).toHaveLength(12);
  });

  it("resolves hidden items from their overrides", () => {
    const visibility = resolveThreadDetailsVisibility({
      threadDetailsItems: { usage: false },
    });
    expect(visibility.usage).toBe(false);
    expect(visibility.context).toBe(true);
    expect(visibility.servers).toBe(true);
  });

  it("stores only choices that differ from the default", () => {
    const defaults = { threadDetailsItems: {} };
    expect(setThreadDetailsItem(defaults, usage, true)).toEqual({});
    expect(setThreadDetailsItem(defaults, usage, false)).toEqual({ usage: false });

    const hidden = { threadDetailsItems: { servers: false } };
    expect(setThreadDetailsItem(hidden, servers, true)).toEqual({});
  });
});
