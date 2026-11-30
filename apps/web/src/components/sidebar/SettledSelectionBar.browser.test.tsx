import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { useThreadSelectionStore } from "../../threadSelectionStore";
import { SettledSelectionBar } from "./SettledSelectionBar";

const environmentId = EnvironmentId.make("settled-bar-environment");

// The bar reads only a thread's id and environment to build its scoped key.
function makeShell(id: string): EnvironmentThreadShell {
  return { id: ThreadId.make(id), environmentId } as unknown as EnvironmentThreadShell;
}

function resetSelection() {
  useThreadSelectionStore.getState().clearSelection();
}

it("mounts only while a shown thread is selected, and deletes exactly those", async () => {
  using _reset = { [Symbol.dispose]: resetSelection };
  resetSelection();
  const threads = [makeShell("a"), makeShell("b"), makeShell("c")];
  const onDelete = vi.fn();
  await using screen = await render(
    <ul>
      <SettledSelectionBar shownThreads={threads} onDelete={onDelete} canDelete />
    </ul>,
  );

  // Nothing selected: the bar must cost no height at all.
  expect(screen.container.querySelector("[data-thread-selection-safe]")).toBeNull();

  await act(() => {
    useThreadSelectionStore
      .getState()
      .toggleThread(scopedThreadKey(scopeThreadRef(environmentId, threads[1]!.id)));
  });
  await expect.element(screen.getByText("1 selected")).toBeInTheDocument();

  await userEvent.click(screen.getByRole("button", { name: "Delete" }));
  expect(onDelete).toHaveBeenCalledTimes(1);
  expect(onDelete.mock.calls[0]![0]).toEqual([scopeThreadRef(environmentId, threads[1]!.id)]);
});

it("selects every shown thread and clears, without reaching a row that is not shown", async () => {
  using _reset = { [Symbol.dispose]: resetSelection };
  resetSelection();
  const threads = [makeShell("a"), makeShell("b")];
  const onDelete = vi.fn();
  await using screen = await render(
    <ul>
      <SettledSelectionBar shownThreads={threads} onDelete={onDelete} canDelete />
    </ul>,
  );

  // A selection left over from a thread the shelf does not list must not raise the bar.
  await act(() => {
    useThreadSelectionStore
      .getState()
      .toggleThread(scopedThreadKey(scopeThreadRef(environmentId, ThreadId.make("hidden"))));
  });
  expect(screen.container.querySelector("[data-thread-selection-safe]")).toBeNull();

  await act(() => {
    useThreadSelectionStore
      .getState()
      .toggleThread(scopedThreadKey(scopeThreadRef(environmentId, threads[0]!.id)));
  });
  await userEvent.click(screen.getByRole("button", { name: "Select all" }));
  await expect.element(screen.getByText("2 selected")).toBeInTheDocument();
  expect(
    useThreadSelectionStore
      .getState()
      .selectedThreadKeys.has(
        scopedThreadKey(scopeThreadRef(environmentId, ThreadId.make("hidden"))),
      ),
  ).toBe(true);

  await userEvent.click(screen.getByRole("button", { name: "Clear" }));
  expect(useThreadSelectionStore.getState().selectedThreadKeys.size).toBe(0);
  expect(screen.container.querySelector("[data-thread-selection-safe]")).toBeNull();
});
