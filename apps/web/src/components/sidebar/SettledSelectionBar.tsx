import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { memo } from "react";

import { cn } from "~/lib/utils";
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
      <div
        className={cn(
          "flex h-8 items-center gap-1 rounded-md border border-primary/28 bg-primary/10 px-2 text-xs",
        )}
      >
        <span className="mr-auto font-medium text-primary tabular-nums">
          {gt("{count, plural, one {{count} selected} other {{count} selected}}", {
            count: selectedShownKeys.length,
          })}
        </span>
        <button
          type="button"
          onClick={() => {
            for (const key of shownKeys) {
              if (!selectedThreadKeys.has(key)) toggleThread(key);
            }
          }}
          className="cursor-pointer rounded-sm px-2 py-1 text-sidebar-foreground/80 outline-none hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          {gt("Select all", { $context: "select every listed thread" })}
        </button>
        <button
          type="button"
          onClick={clearSelection}
          className="cursor-pointer rounded-sm px-2 py-1 text-sidebar-foreground/80 outline-none hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          {gt("Clear", { $context: "clear the thread selection" })}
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
          className="cursor-pointer rounded-sm px-2 py-1 text-destructive-foreground outline-none hover:bg-destructive/12 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-default disabled:opacity-50"
        >
          {gt("Delete", { $context: "verb, delete the selected threads" })}
        </button>
      </div>
    </li>
  );
});
