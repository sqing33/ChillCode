/** Server-sent events framing, shared by every streaming parser and serializer. */

export interface SseFrame {
  readonly event: string | undefined;
  readonly data: string;
}

export interface SseReader {
  readonly feed: (chunk: string) => ReadonlyArray<SseFrame>;
  readonly end: () => ReadonlyArray<SseFrame>;
}

const frameOf = (block: string): SseFrame | undefined => {
  const dataLines: string[] = [];
  let event: string | undefined;
  for (const rawLine of block.split("\n")) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line.length === 0 || line.startsWith(":")) continue;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    const value = colon === -1 ? "" : line.slice(colon + 1).replace(/^ /, "");
    if (field === "data") dataLines.push(value);
    else if (field === "event") event = value;
  }
  if (dataLines.length === 0) return undefined;
  return { event, data: dataLines.join("\n") };
};

/**
 * Splits a byte stream into SSE frames. Frames arrive split across chunks at arbitrary points, so
 * the tail is kept until its terminating blank line shows up.
 */
export const createSseReader = (): SseReader => {
  let buffer = "";
  const drain = (final: boolean): SseFrame[] => {
    const frames: SseFrame[] = [];
    for (;;) {
      const boundary = buffer.search(/\r?\n\r?\n/);
      if (boundary === -1) break;
      const match = /\r?\n\r?\n/.exec(buffer.slice(boundary));
      const block = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + (match?.[0].length ?? 2));
      const frame = frameOf(block);
      if (frame !== undefined) frames.push(frame);
    }
    if (final && buffer.trim().length > 0) {
      const frame = frameOf(buffer);
      buffer = "";
      if (frame !== undefined) frames.push(frame);
    }
    return frames;
  };
  return {
    feed: (chunk) => {
      buffer += chunk;
      return drain(false);
    },
    end: () => drain(true),
  };
};

/** One SSE frame, terminated with the blank line the spec requires. */
export const sseFrame = (data: string, event?: string): string =>
  `${event === undefined ? "" : `event: ${event}\n`}data: ${data}\n\n`;

/** Frames the OpenAI protocols use to close a stream. Anthropic and Gemini have no equivalent. */
export const DONE_FRAME = "data: [DONE]\n\n";
