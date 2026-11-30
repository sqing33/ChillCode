import { useSyncExternalStore } from "react";

// A new thread has no server record yet, so its first send carries the choice in `thread.create`.
const STORAGE_KEY = "t3.draft.t3InstructionsEnabled";

const listeners = new Set<() => void>();

const read = (): boolean => {
  try {
    return globalThis.localStorage?.getItem(STORAGE_KEY) !== "false";
  } catch {
    return true;
  }
};

let enabled = read();

export const draftT3Instructions = {
  get: (): boolean => enabled,
  set: (next: boolean): void => {
    if (next === enabled) return;
    enabled = next;
    try {
      globalThis.localStorage?.setItem(STORAGE_KEY, String(next));
    } catch {
      // A blocked storage keeps the choice for this page only.
    }
    for (const listener of listeners) listener();
  },
  subscribe: (listener: () => void): (() => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
};

export function useDraftT3Instructions(): boolean {
  return useSyncExternalStore(draftT3Instructions.subscribe, draftT3Instructions.get, () => true);
}
