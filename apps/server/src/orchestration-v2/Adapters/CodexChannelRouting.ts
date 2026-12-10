import { type Channel, type ModelSelection, parseChannelModelSlug } from "@t3tools/contracts";
import type { ProviderSelectionTransitionPlan } from "@t3tools/provider-core/server/selectionTransition";
import { turnScopedSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { startLocalRouter, type LocalRouter } from "../../routing/localRouter.ts";

class CodexChannelRoutingError extends Schema.TaggedError<
  CodexChannelRoutingError,
  { readonly brand: unique symbol }
>()("CodexChannelRoutingError", {
  detail: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return this.detail;
  }
}

interface ActiveRouter {
  readonly channel: Channel;
  readonly router: LocalRouter;
}

interface CodexChannelRoute {
  readonly baseUrl: string;
}

/** Codex speaks Responses; other channel protocols need the loopback translator. */
const codexChannelNeedsProxy = (channel: Pick<Channel, "protocol">): boolean =>
  channel.protocol !== "openai-responses";

/**
 * A native Codex thread keeps the model provider it opened with. Crossing a channel boundary needs
 * a new native thread, while changing models on the same channel can apply to the next turn.
 */
export const codexSelectionTransition = (input: {
  readonly current: ModelSelection;
  readonly target: ModelSelection;
}): ProviderSelectionTransitionPlan => {
  const currentChannel = parseChannelModelSlug(input.current.model)?.channelId;
  const targetChannel = parseChannelModelSlug(input.target.model)?.channelId;
  return currentChannel !== targetChannel
    ? { type: "create_with_handoff" }
    : turnScopedSelectionTransition();
};

export const makeCodexChannelRouting = Effect.fn("CodexChannelRouting.make")(function* () {
  const routers = yield* Ref.make<ReadonlyArray<ActiveRouter>>([]);
  const lock = yield* Semaphore.make(1);
  yield* Effect.addFinalizer(() =>
    Ref.get(routers).pipe(
      Effect.flatMap((active) =>
        Effect.forEach(active, ({ router }) => router.close, { discard: true }),
      ),
    ),
  );

  const route = Effect.fn("CodexChannelRouting.route")(function* (channel: Channel) {
    if (!codexChannelNeedsProxy(channel)) return undefined;
    const existing = (yield* Ref.get(routers)).find((entry) =>
      Equal.equals(entry.channel, channel),
    );
    if (existing !== undefined) {
      return { baseUrl: `http://127.0.0.1:${existing.router.port}/v1` } satisfies CodexChannelRoute;
    }
    const router = yield* startLocalRouter({ channels: [channel] }).pipe(
      Effect.mapError(
        (cause) =>
          new CodexChannelRoutingError({
            detail: `Could not start the local route for ${channel.displayName}.`,
            cause,
          }),
      ),
    );
    yield* Ref.update(routers, (active) => [...active, { channel, router }]);
    return { baseUrl: `http://127.0.0.1:${router.port}/v1` } satisfies CodexChannelRoute;
  });

  return { route: (channel: Channel) => lock.withPermits(1)(route(channel)) } as const;
});
