import { describe, expect, it } from "vite-plus/test";

import {
  foldFolderThreads,
  PROJECT_FOLDER_VISIBLE_THREAD_COUNT,
  showsFolderOverflowRow,
} from "./projectFolderOverflow";

const threads = (count: number) => Array.from({ length: count }, (_, index) => `t${index}`);

describe("foldFolderThreads", () => {
  it("lists every thread within the limit", () => {
    const result = foldFolderThreads({
      threads: threads(PROJECT_FOLDER_VISIBLE_THREAD_COUNT),
      expanded: false,
    });

    expect(result.threads).toEqual(["t0", "t1", "t2", "t3", "t4"]);
    expect(result.hidden).toEqual([]);
  });

  it("lists the first threads and hands back the rest", () => {
    const result = foldFolderThreads({ threads: threads(8), expanded: false });

    expect(result.threads).toEqual(["t0", "t1", "t2", "t3", "t4"]);
    expect(result.hidden).toEqual(["t5", "t6", "t7"]);
  });

  it("lists every thread once expanded, so the row can fold them again", () => {
    const result = foldFolderThreads({ threads: threads(8), expanded: true });

    expect(result.threads).toEqual(["t0", "t1", "t2", "t3", "t4", "t5", "t6", "t7"]);
    expect(result.hidden).toEqual([]);
  });

  it("appends the open thread past the limit and stops counting it as hidden", () => {
    const result = foldFolderThreads({
      threads: threads(8),
      expanded: false,
      isOpenThread: (thread) => thread === "t6",
    });

    expect(result.threads).toEqual(["t0", "t1", "t2", "t3", "t4", "t6"]);
    expect(result.hidden).toEqual(["t5", "t7"]);
  });

  it("leaves the open thread in place when it is already within the limit", () => {
    const result = foldFolderThreads({
      threads: threads(8),
      expanded: false,
      isOpenThread: (thread) => thread === "t2",
    });

    expect(result.threads).toEqual(["t0", "t1", "t2", "t3", "t4"]);
    expect(result.hidden).toEqual(["t5", "t6", "t7"]);
  });

  it("honors an explicit limit", () => {
    const result = foldFolderThreads({ threads: threads(4), limit: 2, expanded: false });

    expect(result.threads).toEqual(["t0", "t1"]);
    expect(result.hidden).toEqual(["t2", "t3"]);
  });
});

describe("showsFolderOverflowRow", () => {
  it("offers the row while there are threads to reveal", () => {
    expect(showsFolderOverflowRow({ threadCount: 8, expanded: false, hiddenCount: 3 })).toBe(true);
  });

  it("drops the folded row when the open thread took the only tail thread", () => {
    expect(showsFolderOverflowRow({ threadCount: 6, expanded: false, hiddenCount: 0 })).toBe(false);
  });

  it("keeps the expanded row so the folder can fold again", () => {
    expect(showsFolderOverflowRow({ threadCount: 8, expanded: true, hiddenCount: 0 })).toBe(true);
  });

  it("shows no row for a folder within the limit", () => {
    expect(showsFolderOverflowRow({ threadCount: 5, expanded: true, hiddenCount: 0 })).toBe(false);
  });
});
