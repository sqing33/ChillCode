import { createMemoryHistory } from "@tanstack/react-router";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// The route loads ChatView lazily, and its first transform (React Compiler over ~4k lines)
// takes 6-11s; importing it here keeps that out of the test's timeout.
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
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

// Its own file: the app's shell subscription outlives a test, and it must list this thread.
it("the Chill Code tool injection chip turns prompt injection off and back on for the thread", async () => {
  const thread = threadWithHistory("thread-t3-prompts", 1);
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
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
  await expect.element(page.getByText("Answer 0 for thread-t3-prompts.")).toBeVisible();

  const t3InstructionSets = () =>
    dispatchedCommands().filter((command) => command.type === "thread.t3-instructions.set");

  const onChip = page.getByRole("button", { name: "Chill Code tool injection on", exact: true });
  await expect.element(onChip).toHaveAttribute("aria-pressed", "true");
  await onChip.click();
  await vi.waitFor(() =>
    expect(t3InstructionSets()).toEqual([
      expect.objectContaining({ threadId: thread.id, enabled: false }),
    ]),
  );

  const offChip = page.getByRole("button", { name: "Chill Code tool injection off", exact: true });
  await expect.element(offChip).toHaveAttribute("aria-pressed", "false");
  await offChip.click();
  await vi.waitFor(() =>
    expect(t3InstructionSets().at(-1)).toEqual(
      expect.objectContaining({ threadId: thread.id, enabled: true }),
    ),
  );
});
