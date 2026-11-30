import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { ChevronDownIcon } from "lucide-react";
import { useGT } from "gt-react";
import { memo } from "react";

import { cn } from "~/lib/utils";
import { useUiStateStore } from "../../uiStateStore";
import { resolveSidebarFolderDot, resolveThreadLastVisitedAt } from "../Sidebar.logic";
import { SidebarFolderDot } from "./sidebarFolderDot";

/**
 * Stands in for a project folder's threads past the visible limit. Like a closed folder it
 * carries a status dot, so folding threads away cannot hide one that needs you.
 */
export const SidebarProjectFolderOverflowRow = memo(
  function SidebarProjectFolderOverflowRow(props: {
    /** The folder's row id, so the row reads as that folder's child in the sidebar tree. */
    parentRowId: string;
    expanded: boolean;
    hiddenThreads: readonly EnvironmentThreadShell[];
    onToggle: () => void;
  }) {
    const gt = useGT();
    const { expanded, hiddenThreads } = props;
    const localLastVisitedAtById = useUiStateStore((state) => state.threadLastVisitedAtById);
    const dot = expanded
      ? null
      : resolveSidebarFolderDot(
          hiddenThreads.map((thread) => ({
            ...thread,
            lastVisitedAt: resolveThreadLastVisitedAt(
              thread.lastVisitedAt,
              localLastVisitedAtById[
                scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id))
              ],
            ),
          })),
        );
    return (
      <li className="list-none">
        <button
          type="button"
          data-sidebar-row={`${props.parentRowId}:more`}
          data-sidebar-parent={props.parentRowId}
          aria-expanded={expanded}
          onClick={props.onToggle}
          className="flex h-9 w-full cursor-pointer items-center gap-2.5 rounded-md px-2.5 text-left text-sm text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
        >
          {/* Plus means "add", so revealing more uses a chevron. The revealed rows sit
              above this button, so folding back points up instead of down. */}
          <ChevronDownIcon
            aria-hidden
            className={cn(
              "size-4 shrink-0 transition-transform",
              expanded ? "rotate-180" : "-rotate-90",
            )}
          />
          <span className="min-w-0 flex-1 truncate">
            {expanded
              ? gt("Show fewer")
              : gt("{count, plural, one {Show {count} more} other {Show {count} more}}", {
                  count: hiddenThreads.length,
                })}
          </span>
          {dot ? <SidebarFolderDot dot={dot} /> : null}
        </button>
      </li>
    );
  },
);
