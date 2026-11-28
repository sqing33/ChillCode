import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { ChevronDownIcon } from "lucide-react";
import { useGT } from "gt-react";
import { memo } from "react";

import { cn } from "~/lib/utils";
import { useUiStateStore } from "../../uiStateStore";
import { resolveSidebarFolderDot, resolveThreadLastVisitedAt } from "../Sidebar.logic";
import { SidebarFolderDot } from "./sidebarFolderDot";

/** The row has no folder parent, so ArrowLeft only folds the list. */
const PROJECT_FOLDERS_MORE_ROW_ID = "projects:more";

/** What the row folds away. A folder's own hidden threads count too, as a closed folder's do. */
export interface HiddenProjectFolder {
  readonly threads: readonly EnvironmentThreadShell[];
  readonly hiddenThreads: readonly EnvironmentThreadShell[];
}

/**
 * Stands in for the project folders past the visible limit. Like a closed folder it
 * carries a status dot, so folding projects away cannot hide a thread that needs you.
 */
export const SidebarProjectFolderOverflowRow = memo(
  function SidebarProjectFolderOverflowRow(props: {
    expanded: boolean;
    hiddenFolders: readonly HiddenProjectFolder[];
    onToggle: () => void;
  }) {
    const gt = useGT();
    const { expanded, hiddenFolders } = props;
    const localLastVisitedAtById = useUiStateStore((state) => state.threadLastVisitedAtById);
    const dot = expanded
      ? null
      : resolveSidebarFolderDot(
          hiddenFolders
            .flatMap((folder) => [...folder.threads, ...folder.hiddenThreads])
            .map((thread) => ({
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
          data-sidebar-row={PROJECT_FOLDERS_MORE_ROW_ID}
          aria-expanded={expanded}
          onClick={props.onToggle}
          className="flex h-9 w-full cursor-pointer items-center gap-2.5 rounded-md px-2.5 text-left text-sm text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
        >
          {/* Plus means "add", so revealing more uses a chevron. */}
          <ChevronDownIcon
            aria-hidden
            className={cn("size-4 shrink-0 transition-transform", !expanded && "-rotate-90")}
          />
          <span className="min-w-0 flex-1 truncate">
            {expanded
              ? gt("Show fewer projects")
              : gt(
                  "{count, plural, one {Show {count} more project} other {Show {count} more projects}}",
                  { count: hiddenFolders.length },
                )}
          </span>
          {dot ? <SidebarFolderDot dot={dot} /> : null}
        </button>
      </li>
    );
  },
);
