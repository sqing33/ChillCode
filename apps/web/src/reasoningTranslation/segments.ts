/** Tail left untranslated while a block streams, so a half-written sentence is never sent. */
export const STREAM_MARGIN = 120;
/** A streaming batch below this is not worth a request. */
export const MIN_BATCH_CHARS = 24;
/** A streaming batch stops here so translation keeps pace with the text as it arrives. */
export const BATCH_CHARS = 900;

export interface ReasoningSegment {
  readonly text: string;
  readonly start: number;
  readonly end: number;
  /** Ends on a terminator; the trailing fragment of a streaming block does not. */
  readonly complete: boolean;
}

const SENTENCE_BOUNDARY = /[^。！？!?;\n]*[。！？!?;\n]+|[^。！？!?;\n]+/g;

export function splitSentences(text: string): ReadonlyArray<ReasoningSegment> {
  const segments: ReasoningSegment[] = [];
  SENTENCE_BOUNDARY.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = SENTENCE_BOUNDARY.exec(text)) !== null) {
    if (match[0].length === 0) {
      SENTENCE_BOUNDARY.lastIndex++;
      continue;
    }
    const start = match.index;
    const end = start + match[0].length;
    segments.push({
      text: match[0],
      start,
      end,
      complete: /[。！？!?;\n]$/.test(match[0]),
    });
  }
  return segments;
}

export interface ReasoningBatch {
  readonly batch: string;
  readonly nextIndex: number;
  readonly count: number;
}

/**
 * Collects the next run of whole sentences. `maxChars` bounds one request: a streaming block keeps
 * it at `BATCH_CHARS` so translation keeps pace, while a settled one passes the request limit so the
 * whole block costs one request instead of many.
 */
export function nextBatch(
  segments: ReadonlyArray<ReasoningSegment>,
  fromIndex: number,
  textLength: number,
  streaming: boolean,
  maxChars: number = BATCH_CHARS,
): ReasoningBatch {
  let batch = "";
  let nextIndex = fromIndex;
  let count = 0;
  for (let index = fromIndex; index < segments.length; index++) {
    const segment = segments[index];
    if (segment === undefined) break;
    if (streaming && (!segment.complete || segment.end > textLength - STREAM_MARGIN)) break;
    batch += segment.text;
    nextIndex = index + 1;
    count++;
    if (batch.length >= maxChars) break;
  }
  return { batch, nextIndex, count };
}

/** A streaming batch this short is held back until more text arrives. */
export function batchIsTooSmallForStreaming(batch: string): boolean {
  return batch.trim().length < MIN_BATCH_CHARS;
}
