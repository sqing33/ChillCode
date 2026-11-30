import type { TranslationTargetLanguage } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

/** Why the free Google endpoint could not answer; the caller decides whether to fall back. */
export class GoogleTranslationError extends Schema.TaggedError<GoogleTranslationError>()(
  "GoogleTranslationError",
  { detail: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {}

const GOOGLE_TIMEOUT = "15 seconds";
const GOOGLE_HOSTS = [
  "https://translate.google.com/",
  "https://translate.googleapis.com/",
] as const;
// Google rejects requests that arrive without a browser User-Agent.
const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

const requestUrl = (host: string, text: string, targetLanguage: TranslationTargetLanguage) =>
  `${host}translate_a/single?client=dict-chrome-ex&sl=auto&tl=${encodeURIComponent(targetLanguage)}&dt=t&q=${encodeURIComponent(text)}`;

const fetchOne = Effect.fn("Translation.google.fetch")(function* (
  host: string,
  text: string,
  targetLanguage: TranslationTargetLanguage,
) {
  const http = yield* HttpClient.HttpClient;
  const request = HttpClientRequest.get(requestUrl(host, text, targetLanguage)).pipe(
    HttpClientRequest.setHeader("user-agent", USER_AGENT),
    HttpClientRequest.setHeader("accept", "application/json"),
  );
  const response = yield* http.execute(request).pipe(
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
    Effect.provideService(HttpClient.TracerPropagationEnabled, false),
    Effect.timeoutOrElse({
      duration: GOOGLE_TIMEOUT,
      orElse: () => Effect.fail(new GoogleTranslationError({ detail: `${host} took too long.` })),
    }),
    Effect.mapError(
      (cause) => new GoogleTranslationError({ detail: `Couldn't reach ${host}.`, cause }),
    ),
  );
  if (response.status < 200 || response.status >= 300) {
    return yield* new GoogleTranslationError({
      detail: `${host} returned HTTP ${response.status}.`,
    });
  }
  const body = yield* response.json.pipe(
    Effect.mapError(
      (cause) =>
        new GoogleTranslationError({ detail: `${host} returned a reply that isn't JSON.`, cause }),
    ),
  );
  const segments: unknown = Array.isArray(body) ? body[0] : undefined;
  if (!Array.isArray(segments)) {
    return yield* new GoogleTranslationError({ detail: `${host} returned an unexpected shape.` });
  }
  const translated = segments
    .map((segment: unknown) => (Array.isArray(segment) ? segment[0] : undefined))
    .filter((value: unknown): value is string => typeof value === "string")
    .join("");
  if (!translated.trim()) {
    return yield* new GoogleTranslationError({ detail: `${host} returned an empty translation.` });
  }
  return translated;
});

/** The free gtx endpoint on either host; no key and no session. */
export const translateWithGoogle = (text: string, targetLanguage: TranslationTargetLanguage) =>
  fetchOne(GOOGLE_HOSTS[0], text, targetLanguage).pipe(
    Effect.catch((first) =>
      fetchOne(GOOGLE_HOSTS[1], text, targetLanguage).pipe(
        Effect.mapError(
          (second) =>
            new GoogleTranslationError({
              detail: `${first.detail} ${second.detail}`,
              cause: second.cause ?? first.cause,
            }),
        ),
      ),
    ),
    Effect.withSpan("Translation.google"),
  );
