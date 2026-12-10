import {
  ChannelId,
  type Channel,
  type ModelSelection,
  ProviderInstanceId,
} from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { codexSelectionTransition, makeCodexChannelRouting } from "./CodexChannelRouting.ts";

const channel = (overrides: Partial<Channel> = {}): Channel => ({
  id: ChannelId.make("nas"),
  displayName: "NAS",
  protocol: "anthropic",
  baseUrl: "https://nas.test",
  apiKey: "sk-nas",
  enabled: true,
  ...overrides,
});

const selection = (model: string): ModelSelection => ({
  instanceId: ProviderInstanceId.make("codex"),
  model,
});

describe("codexSelectionTransition", () => {
  it("starts a new native thread when crossing between channel and ordinary models", () => {
    assert.deepEqual(
      codexSelectionTransition({
        current: selection("deepseek-v4.1-flash"),
        target: selection("MiniMax-M4@nas"),
      }),
      { type: "create_with_handoff" },
    );
    assert.deepEqual(
      codexSelectionTransition({
        current: selection("MiniMax-M4@nas"),
        target: selection("deepseek-v4.1-flash"),
      }),
      { type: "create_with_handoff" },
    );
  });

  it("starts a new native thread when changing channels", () => {
    assert.deepEqual(
      codexSelectionTransition({
        current: selection("MiniMax-M4@nas"),
        target: selection("MiniMax-M4@nas-admin"),
      }),
      { type: "create_with_handoff" },
    );
  });

  it("applies model changes inside one channel or between ordinary models on the next turn", () => {
    assert.deepEqual(
      codexSelectionTransition({
        current: selection("MiniMax-M3.1-Flash@nas"),
        target: selection("MiniMax-M4@nas"),
      }),
      { type: "apply_on_next_turn" },
    );
    assert.deepEqual(
      codexSelectionTransition({
        current: selection("deepseek-v4.1-flash"),
        target: selection("gpt-6.2-astra"),
      }),
      { type: "apply_on_next_turn" },
    );
  });
});

describe("makeCodexChannelRouting", () => {
  it.effect("routes non-Responses channels through loopback and reuses the route", () =>
    Effect.gen(function* () {
      const routing = yield* makeCodexChannelRouting();
      const first = yield* routing.route(channel());
      const second = yield* routing.route(channel());
      const direct = yield* routing.route(channel({ protocol: "openai-responses" }));

      assert.match(first?.baseUrl ?? "", /^http:\/\/127\.0\.0\.1:\d+\/v1$/u);
      assert.equal(second?.baseUrl, first?.baseUrl);
      assert.isUndefined(direct);
    }).pipe(Effect.scoped),
  );

  it.effect("closes its loopback listener with the owning scope", () =>
    Effect.gen(function* () {
      const routing = yield* makeCodexChannelRouting();
      const routed = yield* routing.route(channel());
      assert.isDefined(routed);
      return routed.baseUrl;
    }).pipe(
      Effect.scoped,
      Effect.flatMap((baseUrl) =>
        Effect.promise(() =>
          // @effect-diagnostics-next-line globalFetchInEffect:off -- probing whether the loopback listener outlived its scope
          fetch(`${baseUrl}/responses`, { method: "POST", body: "{}" }).then(
            () => false,
            () => true,
          ),
        ),
      ),
      Effect.tap((closed) => Effect.sync(() => assert.isTrue(closed))),
    ),
  );
});
