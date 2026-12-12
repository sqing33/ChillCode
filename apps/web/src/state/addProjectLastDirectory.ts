import type { EnvironmentId } from "@t3tools/contracts";

// The folder a project was last added from, per environment. Client-local because it describes
// this browser's browsing history, not the host.
const STORAGE_KEY_PREFIX = "chill.addProject.lastDirectory.";

const remembered = new Map<string, string>();

const storageKey = (environmentId: EnvironmentId): string =>
  `${STORAGE_KEY_PREFIX}${environmentId}`;

export function readAddProjectLastDirectory(
  environmentId: EnvironmentId | null | undefined,
): string | null {
  if (!environmentId) return null;
  const storage = globalThis.localStorage;
  if (!storage) return remembered.get(environmentId) ?? null;
  try {
    return storage.getItem(storageKey(environmentId));
  } catch {
    // A blocked storage keeps the value for this page in `remembered`.
    return remembered.get(environmentId) ?? null;
  }
}

export function rememberAddProjectLastDirectory(
  environmentId: EnvironmentId,
  directoryPath: string,
): void {
  const value = directoryPath.trim();
  if (value.length === 0) return;
  remembered.set(environmentId, value);
  try {
    globalThis.localStorage?.setItem(storageKey(environmentId), value);
  } catch {
    // A blocked storage keeps the choice for this page only.
  }
}
