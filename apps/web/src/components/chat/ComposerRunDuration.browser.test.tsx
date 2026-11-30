import "~/index.css";

import { EnvironmentId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { fakeTimers, render } from "../../../test/render";
import { ComposerRunDuration } from "./ComposerRunDuration";

const environmentId = EnvironmentId.make("environment:test");
const now = Date.UTC(2026, 0, 1, 0, 0, 0);

it("shows the finished run's time and does not tick", async () => {
  using _timers = fakeTimers({ now });
  await using screen = await render(
    <ComposerRunDuration
      environmentId={environmentId}
      timing={{ startMs: now - 90_000, endMs: now - 42_000 }}
    />,
    { router: false },
  );

  expect(screen.container.textContent).toBe("48s");
  await vi.advanceTimersByTimeAsync(3_000);
  expect(screen.container.textContent).toBe("48s");
});

it("counts up while the run is open", async () => {
  // A whole-second clock, so each shared tick lands on a boundary and the reading is exact.
  using _timers = fakeTimers({ now });
  await using screen = await render(
    <ComposerRunDuration
      environmentId={environmentId}
      timing={{ startMs: now - 5_000, endMs: null }}
    />,
    { router: false },
  );

  expect(screen.container.textContent).toBe("5s");
  await vi.advanceTimersByTimeAsync(3_000);
  expect(screen.container.textContent).toBe("8s");
});
