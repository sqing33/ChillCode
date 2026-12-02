import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { IsoDateTime, NonNegativeInt, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { SecretReference } from "./secretReference.ts";
import { SettingsSecretValue } from "./settingsSecretValue.ts";

const CHANNEL_SLUG_MAX_CHARS = 64;
const CHANNEL_SLUG_PATTERN = /^[a-zA-Z][a-zA-Z0-9_-]*$/;
const BASE_URL_MAX_CHARS = 2048;
const HEADER_NAME_MAX_CHARS = 128;
const HEADER_VALUE_MAX_CHARS = 8192;
const MODEL_ID_MAX_CHARS = 256;

// A channel id is written into env var values and settings maps, so it stays a plain slug.
export const ChannelId = TrimmedNonEmptyString.check(
  Schema.isMaxLength(CHANNEL_SLUG_MAX_CHARS),
  Schema.isPattern(CHANNEL_SLUG_PATTERN),
).pipe(Schema.brand("ChannelId"));
export type ChannelId = typeof ChannelId.Type;

/** The wire protocol a channel's upstream speaks. Decides which model-list endpoint and env vars apply. */
export const ChannelProtocol = Schema.Literals([
  "anthropic",
  "openai-chat",
  "openai-responses",
  "gemini-native",
]);
export type ChannelProtocol = typeof ChannelProtocol.Type;

/** The reasoning levels a channel model offers. Presets only; agents name their own levels. */
export const ChannelThinkingLevel = Schema.Literals([
  "none",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);
export type ChannelThinkingLevel = typeof ChannelThinkingLevel.Type;

const ChannelBaseUrl = TrimmedNonEmptyString.check(
  Schema.isMaxLength(BASE_URL_MAX_CHARS),
  Schema.makeFilter((value) => {
    try {
      const url = new URL(value);
      return (
        (url.protocol === "http:" || url.protocol === "https:") &&
        !url.username &&
        !url.password &&
        !url.search &&
        !url.hash
      );
    } catch {
      return false;
    }
  }),
);

const ChannelHeaderName = TrimmedNonEmptyString.check(Schema.isMaxLength(HEADER_NAME_MAX_CHARS));

const ChannelHeaderValue = Schema.String.check(Schema.isMaxLength(HEADER_VALUE_MAX_CHARS));

/**
 * One upstream endpoint with its credential. Channels hold no model list: a model is added to an
 * agent's list as its own entry bound to a channel, so two channels offering the same model id
 * stay two distinct rows.
 */
export const Channel = Schema.Struct({
  id: ChannelId,
  displayName: TrimmedNonEmptyString,
  accentColor: Schema.optional(TrimmedNonEmptyString),
  protocol: ChannelProtocol,
  baseUrl: ChannelBaseUrl,
  apiKey: SettingsSecretValue.pipe(
    Schema.withDecodingDefault(Effect.succeed("")),
    Schema.annotateKey({ settingsSecret: true }),
  ),
  /** Which env var carries the key, such as ANTHROPIC_AUTH_TOKEN versus ANTHROPIC_API_KEY. */
  apiKeyField: Schema.optional(TrimmedNonEmptyString),
  headers: Schema.optional(Schema.Record(ChannelHeaderName, ChannelHeaderValue)),
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  fetchedAt: Schema.optional(IsoDateTime),
});
export type Channel = typeof Channel.Type;

/** What a channel's model-list endpoint returned, before the user picks which ones to add. */
export const ChannelModelListing = Schema.Struct({
  channelId: ChannelId,
  models: Schema.Array(
    Schema.Struct({
      id: TrimmedNonEmptyString.check(Schema.isMaxLength(MODEL_ID_MAX_CHARS)),
      name: Schema.optional(TrimmedNonEmptyString),
      contextWindow: Schema.optional(NonNegativeInt),
      maxOutputTokens: Schema.optional(NonNegativeInt),
    }),
  ),
  fetchedAt: IsoDateTime,
});
export type ChannelModelListing = typeof ChannelModelListing.Type;

export const ListChannelModelsInput = Schema.Struct({ channelId: ChannelId });
export type ListChannelModelsInput = typeof ListChannelModelsInput.Type;

/** Why a channel's model list could not be read, so a client can say it in its own language. */
export const ChannelModelListErrorCode = Schema.Literals([
  "missing",
  "disabled",
  "no-key",
  "secret",
  "settings",
  "unreachable",
  "unauthorized",
  "not-found",
  "rate-limited",
  "http-error",
  "not-json",
  "unreadable",
  "timeout",
]);
export type ChannelModelListErrorCode = typeof ChannelModelListErrorCode.Type;

export class ChannelModelListError extends Schema.TaggedError<ChannelModelListError>()(
  "ChannelModelListError",
  {
    /** The English text, for logs and clients that cannot render a code. */
    detail: Schema.String,
    code: ChannelModelListErrorCode,
    channelName: Schema.optional(Schema.String),
    status: Schema.optional(Schema.Number),
    /** What the upstream itself said, shown beside the translated reason. */
    upstreamMessage: Schema.optional(Schema.String),
  },
) {
  override get message(): string {
    return this.detail;
  }
}

/** Read by the server only; a client never sends a resolved key back. */
export const ResolvedChannel = Schema.Struct({
  ...Channel.fields,
  apiKey: Schema.String,
});
export type ResolvedChannel = typeof ResolvedChannel.Type;

export const isChannelSecretReference = (value: unknown): value is SecretReference =>
  value !== null && typeof value === "object" && "provider" in value && "reference" in value;

/**
 * One model an agent instance offers through a channel. Two channels offering the same model id
 * are two entries: the row identity is `slug`, and `channelId` says which upstream serves it.
 */
export const ChannelModelEntry = Schema.Struct({
  channelId: ChannelId,
  modelId: TrimmedNonEmptyString.check(Schema.isMaxLength(MODEL_ID_MAX_CHARS)),
  /** What a model selection carries: `<modelId>@<channelId>`. */
  slug: TrimmedNonEmptyString.check(
    Schema.isMaxLength(MODEL_ID_MAX_CHARS + CHANNEL_SLUG_MAX_CHARS + 1),
  ),
  name: Schema.optional(TrimmedNonEmptyString),
  contextWindow: Schema.optional(NonNegativeInt),
  maxOutputTokens: Schema.optional(NonNegativeInt),
  thinkingLevels: Schema.optional(Schema.Array(ChannelThinkingLevel)),
});
export type ChannelModelEntry = typeof ChannelModelEntry.Type;

export const channelModelSlug = (modelId: string, channelId: string): string =>
  `${modelId}@${channelId}`;

const isChannelId = Schema.is(ChannelId);

/**
 * The model id and channel id a selection slug names, or undefined when it names no channel model.
 * A channel id the contract rejects reads as no binding: the selection keeps the agent's own model
 * rather than failing the turn.
 */
export const parseChannelModelSlug = (
  slug: string,
): { readonly modelId: string; readonly channelId: ChannelId } | undefined => {
  const at = slug.lastIndexOf("@");
  if (at <= 0 || at === slug.length - 1) return undefined;
  const channelId = slug.slice(at + 1);
  return isChannelId(channelId)
    ? { modelId: slug.slice(0, at), channelId: ChannelId.make(channelId) }
    : undefined;
};
