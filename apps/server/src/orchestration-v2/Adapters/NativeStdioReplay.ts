// Replay runtime for providers whose first-party protocol is stdio line JSON-RPC
// (MiniMax Code, ZCode): outbound frames are matched against the transcript and
// the recorded inbound frames are fed back.
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import type { ProviderReplayEntry, ProviderReplayTranscript } from "@t3tools/contracts";
import { ProviderDriverKind } from "@t3tools/contracts";
import type {
  StdioJsonRpcConnection,
  StdioJsonRpcRequest,
  StdioJsonRpcRequestResult,
} from "@t3tools/provider-core/server/stdioJsonRpc";

const NATIVE_STDIO_REPLAY_PROTOCOL = "t3.native-stdio";
const NATIVE_STDIO_REPLAY_VERSION = "1";

export class NativeStdioReplayError extends Schema.TaggedError<NativeStdioReplayError>()(
  "NativeStdioReplayError",
  { detail: Schema.String },
) {
  override get message(): string {
    return this.detail;
  }
}

/** The recorded shape of one stdio frame. */
const RecordedFrame = Schema.Struct({
  direction: Schema.Literals(["sent", "received"]),
  frame: Schema.Unknown,
});
type RecordedFrame = typeof RecordedFrame.Type;
const decodeRecordedFrame = Schema.decodeUnknownOption(RecordedFrame);

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const entryFrame = (entry: ProviderReplayEntry | undefined): unknown =>
  entry !== undefined && entry.type !== "runtime_exit" ? entry.frame : undefined;

/**
 * The id of a tunnel frame carried inside `params.frame`. A provider like MiniMax
 * sends every HTTP exchange through one notification method and correlates the
 * replies by this id, so it is what keys a stream.
 */
const tunnelFrameId = (params: unknown): string | undefined => {
  const frame = asRecord(asRecord(params)?.["frame"]);
  const id = frame?.["id"];
  return typeof id === "string" ? id : undefined;
};

export interface NativeStdioReplayOptions {
  readonly driver: ProviderDriverKind;
  readonly transcript: ProviderReplayTranscript;
  /** Reports a mismatch instead of failing, so a recorder can keep going. */
  readonly onMismatch?: (detail: string) => void;
  /** Answers a server-to-client request, so the adapter's own handling is replayed. */
  readonly onRequest?: (request: StdioJsonRpcRequest) => Effect.Effect<StdioJsonRpcRequestResult>;
}

/**
 * A connection that stands in for a provider's stdio server. Plain exchanges
 * replay in order; tunnel frames are indexed by frame id and advance with the
 * recording, because several streams interleave and one may never terminate.
 */
export const makeNativeStdioReplayConnection = (
  options: NativeStdioReplayOptions,
): StdioJsonRpcConnection => {
  interface Indexed {
    readonly payload: Record<string, unknown>;
    /** Position in the recording, so a stream can stop at a call boundary. */
    readonly index: number;
    fed: boolean;
  }

  /** Outbound frames that carry a method, in recorded order. */
  const outbound: Array<{
    readonly payload: Record<string, unknown>;
    readonly plainBefore: number;
    readonly index: number;
    taken: boolean;
  }> = [];
  /** Inbound tunnel frames by frame id, in recorded order. */
  const tunnelInbound = new Map<string, Array<Indexed>>();
  /** Inbound frames with no tunnel id: plain answers, notifications, requests. */
  const plainInbound: Array<Indexed> = [];

  for (const [entryIndex, entry] of options.transcript.entries.entries()) {
    const recorded = Option.getOrUndefined(
      decodeRecordedFrame(asRecord(entryFrame(entry))?.["stdio"]),
    );
    const payload = asRecord(recorded?.frame);
    if (recorded === undefined || payload === undefined) continue;
    if (recorded.direction === "sent") {
      // A reply the adapter owes a server-bound request is not an outbound call.
      if (payload["method"] === undefined) continue;
      outbound.push({ payload, taken: false, plainBefore: plainInbound.length, index: entryIndex });
      continue;
    }
    const id = tunnelFrameId(payload["params"]);
    if (id === undefined) {
      plainInbound.push({ payload, index: entryIndex, fed: false });
      continue;
    }
    const frames = tunnelInbound.get(id);
    if (frames === undefined) tunnelInbound.set(id, [{ payload, index: entryIndex, fed: false }]);
    else frames.push({ payload, index: entryIndex, fed: false });
  }

  // Several consumers read notifications, so they broadcast rather than compete,
  // and a late subscriber still sees what was pushed before it started reading.
  const notificationPubSub = Effect.runSync(
    PubSub.unbounded<{ readonly method: string; readonly params: unknown }>({
      replay: Number.POSITIVE_INFINITY,
    }),
  );
  const requestQueue = Effect.runSync(Queue.unbounded<StdioJsonRpcRequest>());

  /** Offers one recorded inbound frame as a request or a notification. */
  const feedInbound = Effect.fn("NativeStdioReplay.feedInbound")(function* (
    payload: Record<string, unknown>,
  ) {
    if (payload["id"] !== undefined && payload["method"] !== undefined) {
      const request: StdioJsonRpcRequest = {
        id: payload["id"] as StdioJsonRpcRequest["id"],
        method: String(payload["method"]),
        params: payload["params"],
      };
      yield* Queue.offer(requestQueue, request);
      if (options.onRequest !== undefined) {
        // Answering must not block the replay: a permission request parks until
        // T3 responds, and the transcript has to keep moving meanwhile.
        yield* options.onRequest(request).pipe(
          Effect.catchDefect(() => Effect.void),
          Effect.forkDetach,
        );
      }
      return;
    }
    yield* PubSub.publish(notificationPubSub, {
      method: String(payload["method"] ?? ""),
      params: payload["params"],
    });
  });

  /** Tunnel streams the adapter has opened; a stream not yet opened stays silent. */
  const openedTunnels = new Set<string>();

  /**
   * Pushes the frames of an opened tunnel stream up to the recording's current
   * position. A stream's frames land where the provider sent them, not where the
   * adapter opened it, and an unopened stream stays silent or its terminal frame
   * would settle a turn that never started.
   */
  const pushTunnel = Effect.fn("NativeStdioReplay.pushTunnel")(function* (
    id: string | undefined,
    stopIndex: number | undefined,
  ) {
    if (id !== undefined) openedTunnels.add(id);
    for (const key of openedTunnels) {
      for (const frame of tunnelInbound.get(key) ?? []) {
        if (frame.fed) continue;
        if (stopIndex !== undefined && frame.index >= stopIndex) break;
        frame.fed = true;
        yield* feedInbound(frame.payload);
      }
    }
  });

  /**
   * Takes the next outbound frame matching the adapter's call. A provider may
   * send the same method repeatedly, so frames are taken in recorded order.
   */
  const takeOutbound = Effect.fn("NativeStdioReplay.takeOutbound")(function* (method: string) {
    const wanted = outbound.find((frame) => !frame.taken && frame.payload["method"] === method);
    if (wanted === undefined) {
      const detail = `The ${options.driver} transcript has no outbound ${method} left to answer.`;
      if (options.onMismatch !== undefined) {
        options.onMismatch(detail);
        return undefined;
      }
      return yield* new NativeStdioReplayError({ detail });
    }
    wanted.taken = true;
    return wanted;
  });

  /** The plain-frame boundary the next outbound call starts at. */
  const nextBoundary = (): number | undefined =>
    outbound.find((frame) => !frame.taken)?.plainBefore;

  /** The recorded position the next outbound call sits at. */
  const nextIndex = (): number | undefined => outbound.find((frame) => !frame.taken)?.index;

  /**
   * Pushes the plain inbound frames recorded before the adapter's next call.
   * Order matters: pushing the whole recording at the first call would settle a
   * turn before it started, so frames stop at the next outbound frame.
   */
  const pushPlain = Effect.fn("NativeStdioReplay.pushPlain")(function* (
    stopIndex: number | undefined,
  ) {
    for (const [index, frame] of plainInbound.entries()) {
      if (frame.fed) continue;
      if (stopIndex !== undefined && index >= stopIndex) return;
      // An answer belongs to the call waiting for it; a server-bound request is
      // handed to the responder as it is reached.
      if (frame.payload["method"] === undefined) continue;
      frame.fed = true;
      yield* feedInbound(frame.payload);
    }
  });

  /**
   * The plain inbound frame that answers the call just made. An answer carries no
   * id: a frame that does is the adapter's own reply to a server-bound request.
   */
  const takeAnswer = (
    method: string,
  ): Effect.Effect<Record<string, unknown>, NativeStdioReplayError> => {
    const answer = plainInbound.find(
      (frame) =>
        !frame.fed &&
        frame.payload["method"] === undefined &&
        frame.payload["id"] === undefined &&
        ("result" in frame.payload || "error" in frame.payload),
    );
    if (answer === undefined) {
      return new NativeStdioReplayError({
        detail: `The ${options.driver} transcript has no answer for ${method}.`,
      });
    }
    answer.fed = true;
    return Effect.succeed(answer.payload);
  };

  return {
    request: Effect.fn("NativeStdioReplay.request")(
      function* (method: string, _params?: unknown) {
        const sent = yield* takeOutbound(method);
        const id = sent === undefined ? undefined : tunnelFrameId(sent.payload["params"]);
        yield* pushTunnel(id, nextIndex());
        // Everything recorded before the adapter's next call is this call's
        // window: its answer, then the events the provider pushed meanwhile.
        yield* pushPlain(nextBoundary());
        const answer = yield* takeAnswer(method);
        yield* pushPlain(nextBoundary());
        yield* pushTunnel(undefined, nextIndex());
        if ("error" in answer) {
          const error = asRecord(answer["error"]);
          return yield* new NativeStdioReplayError({
            detail: String(error?.["message"] ?? "The provider returned an error."),
          });
        }
        return answer["result"];
      },
      Effect.mapError((cause) => cause as never),
    ),
    notify: Effect.fn("NativeStdioReplay.notify")(
      function* (method: string, params?: unknown) {
        const sent = yield* takeOutbound(method);
        const id =
          sent === undefined
            ? undefined
            : (tunnelFrameId(sent.payload["params"]) ?? tunnelFrameId(params));
        yield* pushTunnel(id, nextIndex());
        yield* pushPlain(nextBoundary());
        yield* pushTunnel(undefined, nextIndex());
      },
      Effect.mapError((cause) => cause as never),
    ),
    incomingRequests: Stream.fromQueue(requestQueue),
    notifications: Stream.fromPubSub(notificationPubSub),
    stderrTail: Effect.succeed(""),
    closed: Effect.succeed(Exit.void),
    close: Effect.void,
  };
};

/** The transcript entry a recorder writes for one stdio frame. */
export const nativeStdioFrameEntry = (input: {
  readonly direction: "sent" | "received";
  readonly frame: unknown;
}): ProviderReplayEntry => ({
  type: input.direction === "received" ? "emit_inbound" : "expect_outbound",
  frame: { stdio: { direction: input.direction, frame: input.frame } },
});

export const nativeStdioReplayHeader = (input: {
  readonly driver: ProviderDriverKind;
  readonly scenario: string;
}) => ({
  type: "transcript_start" as const,
  provider: input.driver,
  protocol: NATIVE_STDIO_REPLAY_PROTOCOL,
  version: NATIVE_STDIO_REPLAY_VERSION,
  scenario: input.scenario,
});
