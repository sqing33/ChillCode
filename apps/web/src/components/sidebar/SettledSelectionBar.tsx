import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { memo } from "react";

import { useThreadSelectionStore } from "../../threadSelectionStore";

/**
 * The Settled shelf's selection bar. It mounts only while something is selected, so an unselected
 * shelf costs no height, and it subscribes to the selection itself so picking a row re-renders
 * this line rather than the sidebar.
 */
export const SettledSelectionBar = memo(function SettledSelectionBar(props: {
  /** The settled rows the shelf currently renders, which are the only ones Select all reaches. */
  readonly shownThreads: ReadonlyArray<EnvironmentThreadShell>;
  readonly onDelete: (targets: ReadonlyArray<ScopedThreadRef>) => void;
  readonly canDelete: boolean;
}) {
  const gt = useGT();
  const selectedThreadKeys = useThreadSelectionStore((state) => state.selectedThreadKeys);
  const toggleThread = useThreadSelectionStore((state) => state.toggleThread);
  const clearSelection = useThreadSelectionStore((state) => state.clearSelection);

  const shownKeys = props.shownThreads.map((thread) =>
    scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
  );
  const selectedShownKeys = shownKeys.filter((key) => selectedThreadKeys.has(key));
  // A selection can outlive the rows that made it, such as a scope change or a settle elsewhere.
  if (selectedShownKeys.length === 0) return null;

  return (
    <li data-thread-selection-safe className="list-none px-0.5 pb-1">
      <div className="flex h-8 items-center gap-1 rounded-md border border-primary/28 bg-primary/10 px-2 text-xs">
        <span className="mr-auto truncate font-medium text-primary tabular-nums">
          {gt("{count, plural, one {{count} selected} other {{count} selected}}", {
            count: selectedShownKeys.length,
          })}
        </span>
        {/* Fixed labels: a wrapped button grows the bar and misaligns the rest. */}
        <button
          type="button"
          onClick={() => {
            for (const key of shownKeys) {
              if (!selectedThreadKeys.has(key)) toggleThread(key);
            }
          }}
          className="shrink-0 cursor-pointer rounded-sm px-2 py-1 whitespace-nowrap text-sidebar-foreground/80 outline-none hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          {gt("All")}
        </button>
        <button
          type="button"
          onClick={clearSelection}
          className="shrink-0 cursor-pointer rounded-sm px-2 py-1 whitespace-nowrap text-sidebar-foreground/80 outline-none hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          {gt("Clear")}
        </button>
        <button
          type="button"
          disabled={!props.canDelete}
          onClick={() =>
            props.onDelete(
              selectedShownKeys.flatMap((key) => {
                const thread = props.shownThreads.find(
                  (candidate) =>
                    scopedThreadKey(scopeThreadRef(candidate.environmentId, candidate.id)) === key,
                );
                return thread ? [scopeThreadRef(thread.environmentId, thread.id)] : [];
              }),
            )
          }
          className="shrink-0 cursor-pointer rounded-sm px-2 py-1 whitespace-nowrap text-destructive-foreground outline-none hover:bg-destructive/12 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-default disabled:opacity-50"
        >
          {gt("Delete")}
        </button>
      </div>
    </li>
  );
});
