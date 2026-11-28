import { describe, expect, it } from "vite-plus/test";

import {
  PROJECT_FOLDER_VISIBLE_COUNT,
  selectVisibleProjectFolders,
  showsProjectFolderOverflowRow,
} from "./projectFolderOverflow";

function folders(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    group: { projectKey: `p${index}` },
    threads: [`t${index}`],
  }));
}

const keysOf = (list: ReadonlyArray<{ group: { projectKey: string } }>) =>
  list.map((folder) => folder.group.projectKey);

describe("selectVisibleProjectFolders", () => {
  it("lists every folder and folds nothing at the limit", () => {
    const result = selectVisibleProjectFolders({
      folders: folders(PROJECT_FOLDER_VISIBLE_COUNT),
      expanded: false,
    });

    expect(result.overflows).toBe(false);
    expect(result.hidden).toEqual([]);
    expect(keysOf(result.visible)).toEqual(["p0", "p1", "p2", "p3", "p4"]);
  });

  it("keeps the first folders and hands back the rest while collapsed", () => {
    const result = selectVisibleProjectFolders({ folders: folders(8), expanded: false });

    expect(result.overflows).toBe(true);
    expect(keysOf(result.visible)).toEqual(["p0", "p1", "p2", "p3", "p4"]);
    expect(keysOf(result.hidden)).toEqual(["p5", "p6", "p7"]);
  });

  it("lists every folder once expanded, so the row can fold them again", () => {
    const result = selectVisibleProjectFolders({ folders: folders(8), expanded: true });

    expect(result.overflows).toBe(true);
    expect(result.hidden).toEqual([]);
    expect(keysOf(result.visible)).toEqual(["p0", "p1", "p2", "p3", "p4", "p5", "p6", "p7"]);
  });

  it("appends the open thread's folder and stops treating it as hidden", () => {
    const result = selectVisibleProjectFolders({
      folders: folders(8),
      expanded: false,
      holdsOpenThread: (folder) => folder.threads.includes("t6"),
    });

    expect(keysOf(result.visible)).toEqual(["p0", "p1", "p2", "p3", "p4", "p6"]);
    expect(keysOf(result.hidden)).toEqual(["p5", "p7"]);
  });

  it("keeps a revealed folder out of the hidden list even when it is last", () => {
    const result = selectVisibleProjectFolders({
      folders: folders(6),
      expanded: false,
      holdsOpenThread: (folder) => folder.threads.includes("t5"),
    });

    expect(keysOf(result.visible)).toEqual(["p0", "p1", "p2", "p3", "p4", "p5"]);
    expect(result.hidden).toEqual([]);
  });

  it("honors an explicit limit", () => {
    const result = selectVisibleProjectFolders({ folders: folders(4), limit: 2, expanded: false });

    expect(keysOf(result.visible)).toEqual(["p0", "p1"]);
    expect(keysOf(result.hidden)).toEqual(["p2", "p3"]);
  });
});

describe("showsProjectFolderOverflowRow", () => {
  it("offers the row while there are folders to reveal", () => {
    expect(
      showsProjectFolderOverflowRow({ expanded: false, overflows: true, hiddenCount: 3 }),
    ).toBe(true);
  });

  it("drops the collapsed row when the open thread took the only tail folder", () => {
    expect(
      showsProjectFolderOverflowRow({ expanded: false, overflows: true, hiddenCount: 0 }),
    ).toBe(false);
  });

  it("keeps the expanded row so the list can fold again", () => {
    expect(showsProjectFolderOverflowRow({ expanded: true, overflows: true, hiddenCount: 0 })).toBe(
      true,
    );
  });

  it("shows no row for a list within the limit", () => {
    expect(
      showsProjectFolderOverflowRow({ expanded: true, overflows: false, hiddenCount: 0 }),
    ).toBe(false);
  });
});
