import { useSyncExternalStore } from "react";
import type { DraftId } from "../composerDraftStore";

// A new thread has no server record yet, so its first send carries the choice in `thread.create`.
// Each draft owns its choice: a fresh draft starts off, and nothing outlives the page.
const listeners = new Set<() => void>();

const enabledByDraft = new Map<DraftId, true>();

const notify = () => {
  for (const listener of listeners) listener();
};

export const draftDelegateMode = {
  get: (draftId: DraftId): boolean => enabledByDraft.has(draftId),
  set: (draftId: DraftId, next: boolean): void => {
    if (next === enabledByDraft.has(draftId)) return;
    if (next) enabledByDraft.set(draftId, true);
    else enabledByDraft.delete(draftId);
    notify();
  },
  /** A created thread keeps the choice; the draft it came from starts clean. */
  clear: (draftId: DraftId): void => {
    if (enabledByDraft.delete(draftId)) notify();
  },
  subscribe: (listener: () => void): (() => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
};

export function useDraftDelegateMode(draftId: DraftId | null): boolean {
  return useSyncExternalStore(
    draftDelegateMode.subscribe,
    () => (draftId === null ? false : draftDelegateMode.get(draftId)),
    () => false,
  );
}
