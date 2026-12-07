import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils";
import { Debouncer } from "@tanstack/react-pacer";
import { useAtomValue } from "@effect/atom-react";
import {
  DEFAULT_SERVER_SETTINGS,
  type EnvironmentId,
  type ServerSettings,
  type ThreadId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { Atom } from "effect/reactivity";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { serverEnvironment } from "../state/server";
import { BATCH_CHARS, batchIsTooSmallForStreaming, nextBatch, splitSentences } from "./segments";

export type ReasoningTranslationStatus = "idle" | "translating" | "done" | "failed";

const CACHE_KEY = "t3code:reasoning-translation-cache";
const MAX_CACHE_ENTRIES = 200;
/** The RPC rejects text longer than this, so one request never carries more. */
const MAX_REQUEST_CHARS = 4_000;

const CachedTranslation = Schema.Struct({ source: Schema.String, translated: Schema.String });
const TranslationCache = Schema.Record(Schema.String, CachedTranslation);
type TranslationCache = typeof TranslationCache.Type;
const decodeTranslationCache = Schema.decodeUnknownSync(Schema.fromJsonString(TranslationCache));

interface LoopState {
  readonly segIdx: number;
  readonly transText: string;
  readonly done: boolean;
  readonly failed: boolean;
  readonly busy: boolean;
  readonly retryAt: number;
}

const initialLoopState: LoopState = {
  segIdx: 0,
  transText: "",
  done: false,
  failed: false,
  busy: false,
  retryAt: 0,
};

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function sourceHash(text: string): string {
  return bytesToHex(sha256(utf8ToBytes(text))).slice(0, 32);
}

function cacheEntryKey(input: {
  readonly threadId: ThreadId;
  readonly itemId: string;
  readonly text: string;
  readonly engine: string;
  readonly targetLanguage: string;
}): string {
  return [
    input.threadId,
    input.itemId,
    sourceHash(input.text),
    input.engine,
    input.targetLanguage,
  ].join("|");
}

function chunkText(text: string, size: number): ReadonlyArray<string> {
  const chunks: string[] = [];
  for (let offset = 0; offset < text.length; offset += size) {
    chunks.push(text.slice(offset, offset + size));
  }
  return chunks;
}

let pendingCache: TranslationCache = {};

function readStoredCache(): TranslationCache {
  try {
    const raw = window.localStorage.getItem(CACHE_KEY);
    return raw === null ? {} : decodeTranslationCache(raw);
  } catch {
    return {};
  }
}

// One serialized write per burst of finished blocks, not one per block.
const flushCache = new Debouncer(
  () => {
    const entries = Object.entries(pendingCache);
    if (entries.length === 0) return;
    pendingCache = {};
    try {
      const merged = { ...readStoredCache(), ...Object.fromEntries(entries) };
      const kept = Object.entries(merged).slice(-MAX_CACHE_ENTRIES);
      window.localStorage.setItem(CACHE_KEY, JSON.stringify(Object.fromEntries(kept)));
    } catch {}
  },
  { wait: 500 },
);

function readCachedTranslation(key: string): string | null {
  const entry = pendingCache[key] ?? readStoredCache()[key];
  return entry ? entry.translated : null;
}

function writeCachedTranslation(key: string, source: string, translated: string): void {
  pendingCache = { ...pendingCache, [key]: { source, translated } };
  flushCache.maybeExecute();
}

const noEnvironmentSettingsAtom = Atom.make<ServerSettings | null>(null);

type TranslationSettings = Pick<
  ServerSettings,
  | "reasoningTranslationEnabled"
  | "reasoningTranslationTargetLanguage"
  | "reasoningTranslationEngine"
  | "reasoningTranslationTiming"
>;

const DEFAULT_TRANSLATION_SETTINGS: TranslationSettings = {
  reasoningTranslationEnabled: DEFAULT_SERVER_SETTINGS.reasoningTranslationEnabled,
  reasoningTranslationTargetLanguage: DEFAULT_SERVER_SETTINGS.reasoningTranslationTargetLanguage,
  reasoningTranslationEngine: DEFAULT_SERVER_SETTINGS.reasoningTranslationEngine,
  reasoningTranslationTiming: DEFAULT_SERVER_SETTINGS.reasoningTranslationTiming,
};

function selectTranslationSettings(settings: ServerSettings | null): TranslationSettings {
  if (settings === null) return DEFAULT_TRANSLATION_SETTINGS;
  return {
    reasoningTranslationEnabled: settings.reasoningTranslationEnabled,
    reasoningTranslationTargetLanguage: settings.reasoningTranslationTargetLanguage,
    reasoningTranslationEngine: settings.reasoningTranslationEngine,
    reasoningTranslationTiming: settings.reasoningTranslationTiming,
  };
}

/** One reasoning block's translation, driven by a self-paced loop over the block's growing text. */
export function useReasoningTranslation(input: {
  readonly text: string;
  readonly streaming: boolean;
  readonly itemId: string;
  readonly threadId: ThreadId | null;
  readonly environmentId: EnvironmentId | null;
}): {
  readonly translated: string;
  readonly status: ReasoningTranslationStatus;
  readonly failed: boolean;
  readonly retry: () => void;
} {
  const { text, streaming, itemId, threadId, environmentId } = input;
  const serverSettings = useAtomValue(
    environmentId ? serverEnvironment.settingsValueAtom(environmentId) : noEnvironmentSettingsAtom,
  );
  const settings = selectTranslationSettings(serverSettings);
  const {
    reasoningTranslationEnabled: enabled,
    reasoningTranslationTargetLanguage: targetLanguage,
    reasoningTranslationEngine: engine,
    reasoningTranslationTiming: timing,
  } = settings;
  const active = enabled && environmentId !== null && threadId !== null;

  // Language, engine and block changes start a new translation; the loop keys off this.
  const resetKey = `${threadId ?? ""}|${itemId}|${engine}|${targetLanguage}|${timing}`;
  const [snapshot, setSnapshot] = useState<{ readonly key: string; readonly state: LoopState }>({
    key: resetKey,
    state: initialLoopState,
  });

  // Latest inputs live in a ref the loop reads, so a streaming update never restarts it. An
  // effect that depended on the text would clean up mid-request and drop the in-flight result.
  const loopRef = useRef<LoopState>(initialLoopState);
  const latestRef = useRef({ text, streaming, active });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes each render's streaming inputs to the out-of-React translation loop
  useEffect(() => {
    latestRef.current = { text, streaming, active };
  });

  const mutate = useEffectEvent((next: LoopState) => {
    loopRef.current = next;
    setSnapshot({ key: resetKey, state: next });
  });
  const readLatest = useEffectEvent(() => latestRef.current);

  // Clearing the cooldown is enough: the loop is still running and picks the block up again.
  const retry = () => {
    mutate({ ...loopRef.current, failed: false, retryAt: 0, done: false });
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- runs the out-of-React translation request loop while the block is mounted
  useEffect(() => {
    if (!active || environmentId === null || threadId === null) return;
    const targetEnvironmentId = environmentId;
    const targetThreadId = threadId;
    const run = { alive: true };
    loopRef.current = initialLoopState;
    void (async () => {
      while (run.alive) {
        const current = loopRef.current;
        if (current.done) return;
        if (current.busy) {
          await sleep(150);
          continue;
        }
        if (current.retryAt > 0 && Date.now() < current.retryAt) {
          await sleep(300);
          continue;
        }
        const latest = readLatest();
        if (!latest.active) return;
        const source = latest.text;
        if (!source.trim()) {
          await sleep(200);
          continue;
        }

        const key = cacheEntryKey({
          threadId: targetThreadId,
          itemId,
          text: source,
          engine,
          targetLanguage,
        });
        const cached = readCachedTranslation(key);
        if (cached !== null) {
          mutate({ ...current, transText: cached, segIdx: Number.MAX_SAFE_INTEGER, done: true });
          return;
        }

        const settled = !latest.streaming;
        if (timing === "settled" && !settled) {
          await sleep(200);
          continue;
        }

        const segments = splitSentences(source);
        if (current.segIdx >= segments.length) {
          // Only a settled block is finished; a streaming one may still grow past this segment.
          if (!settled) {
            await sleep(200);
            continue;
          }
          const finished: LoopState = { ...current, done: true };
          mutate(finished);
          // A half-streamed translation must never be cached as the block's translation.
          if (finished.transText.length > 0) {
            writeCachedTranslation(key, source, finished.transText);
          }
          return;
        }
        const { batch, nextIndex, count } = nextBatch(
          segments,
          current.segIdx,
          source.length,
          !settled,
          // A block that already finished is translated in as few requests as the RPC allows.
          settled ? MAX_REQUEST_CHARS : BATCH_CHARS,
        );
        if (count === 0 || (!settled && batchIsTooSmallForStreaming(batch))) {
          await sleep(200);
          continue;
        }
        if (!batch.trim()) {
          mutate({ ...current, segIdx: nextIndex });
          continue;
        }

        mutate({ ...current, busy: true });
        const parts: string[] = [];
        let failed = false;
        for (const chunk of chunkText(batch, MAX_REQUEST_CHARS)) {
          const result = await runAtomCommand(
            appAtomRegistry,
            serverEnvironment.translateReasoning,
            {
              environmentId: targetEnvironmentId,
              input: { text: chunk, targetLanguage },
            },
            { reportFailure: false },
          ).catch(() => null);
          if (!run.alive) return;
          if (result?._tag === "Success") {
            parts.push(result.value.text);
          } else {
            failed = true;
            break;
          }
        }
        const previous = loopRef.current;
        // A batch that failed part-way is re-sent whole, so no translated part is appended twice.
        if (failed) {
          mutate({
            ...previous,
            busy: false,
            failed: true,
            retryAt: Math.max(Date.now() + 2500, Date.now() + 30000),
          });
          continue;
        }
        mutate({
          ...previous,
          busy: false,
          failed: false,
          retryAt: 0,
          transText: previous.transText + parts.join(""),
          segIdx: Math.max(previous.segIdx, nextIndex),
        });
      }
    })();
    return () => {
      run.alive = false;
      loopRef.current = { ...loopRef.current, busy: false };
    };
  }, [active, environmentId, itemId, threadId, engine, targetLanguage, timing]);

  // A snapshot from a previous language or block must not show while the new loop starts.
  const current = snapshot.key === resetKey ? snapshot.state : initialLoopState;
  return {
    translated: current.transText,
    status: !active
      ? "idle"
      : current.failed
        ? "failed"
        : current.done
          ? "done"
          : current.transText.length > 0 || current.busy
            ? "translating"
            : "idle",
    failed: active && current.failed,
    retry,
  };
}
