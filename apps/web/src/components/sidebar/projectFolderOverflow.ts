/**
 * How many project folders the sidebar lists before the rest collapse behind one row.
 * Counted in folders, not rendered rows: a project gaining a thread would otherwise
 * push an unrelated project out of view.
 */
export const PROJECT_FOLDER_VISIBLE_COUNT = 5;

/** The minimum a folder needs for the split. Callers keep their own extra fields. */
export interface ProjectFolderLike {
  readonly threads: readonly unknown[];
}

export interface ProjectFolderOverflow<TFolder> {
  readonly visible: readonly TFolder[];
  readonly hidden: readonly TFolder[];
  /** Whether the list is longer than the limit, in either direction. */
  readonly overflows: boolean;
}

/**
 * Lists the first `limit` folders, plus the one holding the open thread when it falls
 * past the limit. Appending keeps the collapsed order stable, so a revealed folder does
 * not slide rows under the pointer. Returns hidden folders, not threads: a collapsed
 * folder carries only its open thread, which is not what a summary dot needs.
 */
export function selectVisibleProjectFolders<TFolder extends ProjectFolderLike>(input: {
  readonly folders: readonly TFolder[];
  readonly limit?: number;
  readonly expanded: boolean;
  /** Whether the folder's open thread would be hidden with it. */
  readonly holdsOpenThread?: (folder: TFolder) => boolean;
}): ProjectFolderOverflow<TFolder> {
  const limit = input.limit ?? PROJECT_FOLDER_VISIBLE_COUNT;
  const overflows = input.folders.length > limit;
  if (!overflows || input.expanded) {
    return { visible: input.folders, hidden: [], overflows };
  }
  const head = input.folders.slice(0, limit);
  const tail = input.folders.slice(limit);
  const revealed = input.holdsOpenThread
    ? tail.find((folder) => input.holdsOpenThread!(folder))
    : undefined;
  const hidden = revealed === undefined ? tail : tail.filter((folder) => folder !== revealed);
  return {
    visible: revealed === undefined ? head : [...head, revealed],
    hidden,
    overflows,
  };
}

/**
 * Whether the overflow row has anything to say. Collapsed it can only offer folders it
 * still hides, so a list whose only tail folder is the open thread's has no row to show.
 */
export function showsProjectFolderOverflowRow(input: {
  readonly expanded: boolean;
  readonly overflows: boolean;
  readonly hiddenCount: number;
}): boolean {
  return input.expanded ? input.overflows : input.hiddenCount > 0;
}
