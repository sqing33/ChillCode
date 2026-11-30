import { msg, useMessages } from "gt-react";

import { cn } from "~/lib/utils";

const FOLDER_DOT_CLASS_NAME = {
  attention: "bg-warning",
  failed: "bg-error",
  unread: "bg-success",
  working: "bg-info",
} as const;

const FOLDER_DOT_LABEL = {
  attention: msg(", needs you", { $context: "project folder status, read after its name" }),
  failed: msg(", failed", { $context: "project folder status, read after its name" }),
  unread: msg(", done", { $context: "project folder status, read after its name" }),
  working: msg(", working", { $context: "project folder status, read after its name" }),
} as const;

export type SidebarFolderDotKind = keyof typeof FOLDER_DOT_CLASS_NAME;

/** The dot a row shows for the threads it keeps out of the list. */
export function SidebarFolderDot(props: { readonly dot: SidebarFolderDotKind }) {
  const m = useMessages();
  return (
    <span className={cn("size-1.5 shrink-0 rounded-full", FOLDER_DOT_CLASS_NAME[props.dot])}>
      <span className="sr-only">{m(FOLDER_DOT_LABEL[props.dot])}</span>
    </span>
  );
}
