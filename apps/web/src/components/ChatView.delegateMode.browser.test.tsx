import { createMemoryHistory } from "@tanstack/react-router";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { ThreadId } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// The route loads ChatView lazily, and its first transform (React Compiler over ~4k lines)
// takes 6-11s; importing it here keeps that out of the test's timeout.
import "~/components/ChatView";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import stylesheet from "~/index.css?inline";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  PROJECT_ID,
  dispatchedCommands,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { render } from "../../test/render";

// The socket is the only fake layer.
vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

const OFF_DELEGATE_LABEL = "Delegate mode off: this thread does the work itself";
const ON_DELEGATE_LABEL =
  "Delegate mode on: this thread splits tasks, hands them to subagents and reviews the results";

// Its own file: the app's shell subscription outlives a test, and it must list this thread.
it("the Delegate mode chip turns delegate mode on and back off for the thread", async () => {
  const thread = threadWithHistory("thread-delegate-mode", 1);
  const other = threadWithHistory("thread-delegate-mode-other", 1);
  using _environment = installFakeEnvironment([thread, other], { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText("Answer 0 for thread-delegate-mode.")).toBeVisible();

  const delegateSets = () =>
    dispatchedCommands().filter((command) => command.type === "thread.delegate-mode.set");

  const offChip = page.getByRole("button", { name: OFF_DELEGATE_LABEL, exact: true });
  await expect.element(offChip).toHaveAttribute("aria-pressed", "false");
  await offChip.click();
  await vi.waitFor(() =>
    expect(delegateSets()).toEqual([
      expect.objectContaining({ threadId: thread.id, enabled: true }),
    ]),
  );

  const onChip = page.getByRole("button", { name: ON_DELEGATE_LABEL, exact: true });
  await expect.element(onChip).toHaveAttribute("aria-pressed", "true");

  // The value belongs to this thread: another thread starts off, and this one keeps it.
  await router.navigate({
    to: "/$environmentId/$threadId",
    params: { environmentId: ENVIRONMENT_ID, threadId: other.id },
  });
  await expect.element(page.getByText("Answer 0 for thread-delegate-mode-other.")).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: OFF_DELEGATE_LABEL, exact: true }))
    .toHaveAttribute("aria-pressed", "false");

  await router.navigate({
    to: "/$environmentId/$threadId",
    params: { environmentId: ENVIRONMENT_ID, threadId: thread.id },
  });
  await expect.element(page.getByText("Answer 0 for thread-delegate-mode.")).toBeVisible();
  const restoredChip = page.getByRole("button", { name: ON_DELEGATE_LABEL, exact: true });
  await expect.element(restoredChip).toHaveAttribute("aria-pressed", "true");
  await restoredChip.click();
  await vi.waitFor(() =>
    expect(delegateSets().at(-1)).toEqual(
      expect.objectContaining({ threadId: thread.id, enabled: false }),
    ),
  );
});

it("a new draft starts with delegate mode off after another draft turned it on", async () => {
  using _environment = installFakeEnvironment([]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const firstDraft = DraftId.make("draft-delegate-mode-first");
  const secondDraft = DraftId.make("draft-delegate-mode-second");
  const store = useComposerDraftStore.getState();
  store.setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), firstDraft, {
    threadId: ThreadId.make("thread-delegate-mode-draft-first"),
  });
  store.setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), secondDraft, {
    threadId: ThreadId.make("thread-delegate-mode-draft-second"),
  });
  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${firstDraft}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();
  // The shell snapshot has arrived once the sidebar lists the project.
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

  const offChip = page.getByRole("button", { name: OFF_DELEGATE_LABEL, exact: true });
  await expect.element(offChip).toHaveAttribute("aria-pressed", "false");
  await offChip.click();
  await expect
    .element(page.getByRole("button", { name: ON_DELEGATE_LABEL, exact: true }))
    .toHaveAttribute("aria-pressed", "true");

  await router.navigate({ to: "/draft/$draftId", params: { draftId: secondDraft } });
  const secondDraftChip = page.getByRole("button", { name: OFF_DELEGATE_LABEL, exact: true });
  await expect.element(secondDraftChip).toBeVisible();
  await expect.element(secondDraftChip).toHaveAttribute("aria-pressed", "false");
});

it("the composer toggle chips hide their labels when the composer is narrow", async () => {
  const style = document.createElement("style");
  style.textContent = stylesheet;
  document.head.append(style);
  using _style = { [Symbol.dispose]: () => style.remove() };
  const thread = threadWithHistory("thread-delegate-mode-narrow", 1);
  using _environment = installFakeEnvironment([thread]);
  await page.viewport(320, 800);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText("Answer 0 for thread-delegate-mode-narrow.")).toBeVisible();

  // Both state labels still name the chips while their visible labels collapse.
  const chips = [
    page.getByRole("button", { name: OFF_DELEGATE_LABEL, exact: true }),
    page.getByRole("button", { name: "Chill Code tool injection on", exact: true }),
  ];
  for (const chip of chips) {
    await expect.element(chip).toBeVisible();
  }
  await vi.waitFor(() => {
    for (const chip of chips) {
      const label = chip.element().querySelector("[data-composer-control-label]");
      expect(label).not.toBeNull();
      expect(getComputedStyle(label!).visibility).toBe("hidden");
    }
  });
});
