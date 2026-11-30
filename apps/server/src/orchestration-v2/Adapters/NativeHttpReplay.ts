// Replay runtime for providers whose first-party protocol is HTTP plus a socket
// (Kimi Code's server, DSH's mobile API): recorded REST calls answer from the
// transcript, and recorded socket frames replay in order.
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import type { ProviderReplayEntry, ProviderReplayTranscript } from "@t3tools/contracts";
import { ProviderDriverKind } from "@t3tools/contracts";

const NATIVE_HTTP_REPLAY_PROTOCOL = "t3.native-http";
const NATIVE_HTTP_REPLAY_VERSION = "1";

export class NativeHttpReplayError extends Schema.TaggedError<NativeHttpReplayError>()(
  "NativeHttpReplayError",
  { detail: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return this.detail;
  }
}

/** The recorded shape of one REST exchange. */
const RecordedCall = Schema.Struct({
  method: Schema.String,
  path: Schema.String,
  body: Schema.optional(Schema.Unknown),
  status: Schema.optional(Schema.Number),
  response: Schema.optional(Schema.Unknown),
});
type RecordedCall = typeof RecordedCall.Type;
const decodeRecordedCall = Schema.decodeUnknownOption(RecordedCall);

/** The recorded shape of one socket frame. */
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

/** `runtime_exit` carries no frame, so only framed entries are read. */
const entryFrame = (entry: ProviderReplayEntry | undefined): unknown =>
  entry !== undefined && entry.type !== "runtime_exit" ? entry.frame : undefined;

export interface NativeHttpReplayHandleOptions {
  readonly driver: ProviderDriverKind;
  readonly transcript: ProviderReplayTranscript;
  /** Reports a mismatch instead of failing, so a recorder can keep going. */
  readonly onMismatch?: (detail: string) => void;
}

export interface NativeHttpReplaySource {
  /** Answers one REST call from the transcript. */
  readonly call: <A>(
    decode: (value: unknown) => A | undefined,
    request: { readonly method?: string; readonly path: string; readonly body?: unknown },
  ) => Effect.Effect<A, NativeHttpReplayError>;
  /** The recorded socket frames, in arrival order. */
  readonly frames: Stream.Stream<Record<string, unknown>, NativeHttpReplayError>;
  /** Accepts a frame the adapter sends; the transcript records it as sent. */
  readonly send: (frame: Record<string, unknown>) => Effect.Effect<void>;
  /** Drains any frames recorded after the last call. */
  readonly flush: () => Effect.Effect<void>;
  /** How many recorded exchanges the replay has left. */
  readonly remaining: Effect.Effect<number>;
}

/**
 * Reads a transcript into a replay source. REST exchanges and socket frames are
 * interleaved in `entries`, each labelled by what it recorded.
 */
export const makeNativeHttpReplaySource = (
  options: NativeHttpReplayHandleOptions,
): NativeHttpReplaySource => {
  const entries = [...options.transcript.entries];
  let cursor = 0;
  /**
   * Recorded socket frames arrive between HTTP calls, so they are drained into
   * one eager queue that the frame stream reads. A replay runs on a TestClock,
   * so nothing here sleeps.
   */
  const frameQueue = Effect.runSync(
    Queue.unbounded<Record<string, unknown>, NativeHttpReplayError>(),
  );

  const peek = () => (cursor < entries.length ? entries[cursor] : undefined);
  const advance = () =>
    Effect.sync(() => {
      cursor += 1;
    });

  /** Moves every recorded inbound socket frame at the cursor into the queue. */
  const drainFrames = Effect.gen(function* () {
    while (true) {
      const entry = peek();
      if (entry === undefined || entry.type !== "emit_inbound") return;
      const frame = asRecord(entryFrame(entry));
      const recorded =
        frame === undefined
          ? undefined
          : Option.getOrUndefined(decodeRecordedFrame(frame["socket"]));
      yield* advance();
      if (recorded === undefined || recorded.direction !== "received") continue;
      const payload = asRecord(recorded.frame);
      if (payload !== undefined) yield* Queue.offer(frameQueue, payload);
    }
  });

  // oxlint-disable-next-line t3code/prefer-effect-fn -- inline field, not a reusable function
  const call = <A>(
    decode: (value: unknown) => A | undefined,
    request: { readonly method?: string; readonly path: string; readonly body?: unknown },
  ): Effect.Effect<A, NativeHttpReplayError> =>
    Effect.gen(function* () {
      const method = request.method ?? "GET";
      // Frames recorded before this call belong to the adapter already; the
      // ones recorded after the previous call were drained when it returned.
      yield* drainFrames;
      // A recorded exchange answers the next call; a mismatch means the
      // transcript no longer matches the adapter's own request order.
      const entry = peek();
      if (entry === undefined) {
        return yield* new NativeHttpReplayError({
          detail: `The ${options.driver} transcript ended before ${method} ${request.path}.`,
        });
      }
      const frame = asRecord(entryFrame(entry));
      const recorded =
        frame === undefined ? undefined : Option.getOrUndefined(decodeRecordedCall(frame["http"]));
      if (recorded === undefined) {
        const detail = `The ${options.driver} transcript has no HTTP exchange for ${method} ${request.path}.`;
        if (options.onMismatch !== undefined) {
          options.onMismatch(detail);
          return undefined as A;
        }
        return yield* new NativeHttpReplayError({ detail });
      }
      if (recorded.path !== request.path || recorded.method !== method) {
        const detail = `The ${options.driver} transcript recorded ${recorded.method} ${recorded.path}, but the adapter asked for ${method} ${request.path}.`;
        if (options.onMismatch !== undefined) {
          options.onMismatch(detail);
        } else {
          return yield* new NativeHttpReplayError({ detail });
        }
      }
      yield* advance();
      // Frames recorded right after this exchange are the adapter's next input.
      yield* drainFrames;
      const decoded = decode(recorded.response);
      if (decoded === undefined) {
        return yield* new NativeHttpReplayError({
          detail: `The ${options.driver} transcript has an unreadable response for ${method} ${request.path}.`,
        });
      }
      return decoded;
    });

  /** The recorded socket frames, as the request path and the stream share them. */
  const frames = Stream.fromQueue(frameQueue);

  /** Drains whatever frames remain, for a caller that knows the run is over. */
  const flush = (): Effect.Effect<void> => drainFrames.pipe(Effect.asVoid);

  const send = (frame: Record<string, unknown>): Effect.Effect<void> =>
    Effect.sync(() => {
      options.onMismatch?.(
        `The ${options.driver} replay received an unscripted outbound frame ${String(frame["type"])}.`,
      );
    });

  return {
    call,
    frames,
    send,
    flush,
    remaining: Effect.sync(() => Math.max(0, entries.length - cursor)),
  };
};

/** The transcript entry a recorder writes for one REST exchange. */
export const nativeHttpCallEntry = (input: {
  readonly method: string;
  readonly path: string;
  readonly body?: unknown;
  readonly status: number;
  readonly response: unknown;
}): ProviderReplayEntry => ({
  type: "expect_outbound",
  frame: {
    http: {
      method: input.method,
      path: input.path,
      ...(input.body === undefined ? {} : { body: input.body }),
      status: input.status,
      response: input.response,
    },
  },
});

/** The transcript entry a recorder writes for one socket frame. */
export const nativeHttpFrameEntry = (input: {
  readonly direction: "sent" | "received";
  readonly frame: unknown;
}): ProviderReplayEntry => ({
  type: input.direction === "received" ? "emit_inbound" : "expect_outbound",
  frame: { socket: { direction: input.direction, frame: input.frame } },
});

export const nativeHttpReplayHeader = (input: {
  readonly driver: ProviderDriverKind;
  readonly scenario: string;
  readonly metadata?: Record<string, unknown>;
}) => ({
  type: "transcript_start" as const,
  provider: input.driver,
  protocol: NATIVE_HTTP_REPLAY_PROTOCOL,
  version: NATIVE_HTTP_REPLAY_VERSION,
  scenario: input.scenario,
  ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
});
