/**
 * How many thread rows a project folder lists before the rest fold behind one row.
 * Counted per folder, so one busy project cannot crowd its neighbours out of the list.
 */
export const PROJECT_FOLDER_VISIBLE_THREAD_COUNT = 5;

export interface FolderThreadFold<TThread> {
  readonly threads: readonly TThread[];
  /** Threads the row can still reveal. Empty when nothing is folded. */
  readonly hidden: readonly TThread[];
}

/**
 * Lists a folder's first `limit` threads, plus the open one when it falls past the limit:
 * a user must never lose the row they are looking at. Appending keeps the folded order
 * stable, so a revealed row does not slide under the pointer and steal a click.
 */
export function foldFolderThreads<TThread>(input: {
  readonly threads: readonly TThread[];
  readonly limit?: number;
  readonly expanded: boolean;
  readonly isOpenThread?: (thread: TThread) => boolean;
}): FolderThreadFold<TThread> {
  const limit = input.limit ?? PROJECT_FOLDER_VISIBLE_THREAD_COUNT;
  if (input.expanded || input.threads.length <= limit) {
    return { threads: input.threads, hidden: [] };
  }
  const head = input.threads.slice(0, limit);
  const tail = input.threads.slice(limit);
  const openThread = input.isOpenThread ? tail.find(input.isOpenThread) : undefined;
  if (openThread === undefined) return { threads: head, hidden: tail };
  return {
    threads: [...head, openThread],
    hidden: tail.filter((thread) => thread !== openThread),
  };
}

/**
 * Whether a folder needs the row at all. Folded it can only offer threads it still hides,
 * so a folder whose only tail thread is the open one has nothing to reveal; unfolded it
 * needs the row so the list can fold again.
 */
export function showsFolderOverflowRow(input: {
  readonly threadCount: number;
  readonly limit?: number;
  readonly expanded: boolean;
  readonly hiddenCount: number;
}): boolean {
  const overflows = input.threadCount > (input.limit ?? PROJECT_FOLDER_VISIBLE_THREAD_COUNT);
  return input.expanded ? overflows : input.hiddenCount > 0;
}
