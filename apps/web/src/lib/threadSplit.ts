import type { ScopedThreadRef } from "@t3tools/contracts";

import {
  selectThreadRightPanelState,
  unhostRightPanel,
  useRightPanelStore,
} from "../rightPanelStore";

/** Which side of the open thread another thread is shown on, or null when it is not beside it. */
export type ThreadSplitSide = "right" | "left";

const threadSurfaceId = (ref: ScopedThreadRef) => `thread:${ref.threadId}`;

/** A thread can only sit beside the open one when both are threads of one environment. */
export function canSplitThreadBeside(
  routeRef: ScopedThreadRef | null,
  threadRef: ScopedThreadRef,
): routeRef is ScopedThreadRef {
  return (
    routeRef !== null &&
    routeRef.environmentId === threadRef.environmentId &&
    routeRef.threadId !== threadRef.threadId
  );
}

/**
 * Where `threadRef` already sits beside `routeRef`, or null. Each panel is read under its own
 * thread, since a thread shown as a panel guest routes its panel actions to the panel's host.
 */
export function threadSplitSide(
  routeRef: ScopedThreadRef | null,
  threadRef: ScopedThreadRef,
): ThreadSplitSide | null {
  if (!canSplitThreadBeside(routeRef, threadRef)) return null;
  const { byThreadKey } = useRightPanelStore.getState();
  const shows = (owner: ScopedThreadRef, guest: ScopedThreadRef) =>
    selectThreadRightPanelState(byThreadKey, owner).surfaces.some(
      (surface) => surface.id === threadSurfaceId(guest),
    );
  if (shows(routeRef, threadRef)) return "right";
  return shows(threadRef, routeRef) ? "left" : null;
}

/**
 * Shows `threadRef` on `side` of the open thread: on the right, as a tab of the open thread's
 * panel, or on the left, by opening it and showing the thread it left in its panel. Whichever
 * side it leaves stops showing the other, so a thread never appears beside itself.
 */
export function openThreadBeside(input: {
  readonly routeRef: ScopedThreadRef | null;
  readonly threadRef: ScopedThreadRef;
  readonly side: ThreadSplitSide;
  readonly navigate: (threadRef: ScopedThreadRef) => void;
}): void {
  const { threadRef, side } = input;
  const routeRef = input.routeRef;
  if (!canSplitThreadBeside(routeRef, threadRef)) return;
  const store = useRightPanelStore.getState();
  const current = threadSplitSide(routeRef, threadRef);
  if (side === "right") {
    if (current === "left") store.closeSurface(threadRef, threadSurfaceId(routeRef));
    store.openThread(routeRef, threadRef.threadId);
    return;
  }
  if (current === "right") store.closeSurface(routeRef, threadSurfaceId(threadRef));
  // The thread moves to the main screen, so its panel actions must stop reaching the panel it left.
  unhostRightPanel(threadRef);
  store.openThread(threadRef, routeRef.threadId);
  input.navigate(threadRef);
}
