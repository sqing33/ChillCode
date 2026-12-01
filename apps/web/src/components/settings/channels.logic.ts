import { ChannelId, type Channel, type ChannelProtocol } from "@t3tools/contracts";

const CHANNEL_SLUG_MAX_CHARS = 64;

/** Env vars a channel's credential can be written into, in the order the form offers them. */
export const CHANNEL_KEY_FIELDS = [
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "GEMINI_API_KEY",
] as const;
export type ChannelKeyField = (typeof CHANNEL_KEY_FIELDS)[number];

export const CHANNEL_PROTOCOLS = [
  "anthropic",
  "openai-chat",
  "openai-responses",
  "gemini-native",
] as const satisfies ReadonlyArray<ChannelProtocol>;

export const CHANNEL_ACCENT_SWATCHES = [
  "#4f7cff",
  "#8b5cf6",
  "#14b8a6",
  "#f59e0b",
  "#ef4444",
  "#64748b",
] as const;

/**
 * A channel id is a plain slug written into env var values, so it must start with a letter and
 * hold no spaces or punctuation. A name with no usable characters falls back to a numbered id.
 */
export function slugifyChannelName(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, CHANNEL_SLUG_MAX_CHARS)
    .replace(/-+$/g, "");
  return /^[a-z]/.test(slug) ? slug : "";
}

/** Settings merge channels by id, so a second channel with the same name needs its own id. */
export function nextChannelId(name: string, taken: ReadonlySet<string>): ChannelId {
  const base = slugifyChannelName(name) || "channel";
  let id = base;
  for (let suffix = 2; taken.has(id); suffix += 1) {
    id = `${base.slice(0, CHANNEL_SLUG_MAX_CHARS - String(suffix).length - 1)}-${suffix}`;
  }
  return ChannelId.make(id);
}

/** A base URL the channel contract accepts: http(s), no credentials, query, or fragment. */
export function isValidChannelBaseUrl(value: string): boolean {
  try {
    const url = new URL(value.trim());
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
}

export function channelProtocolDefaultKeyField(protocol: ChannelProtocol): ChannelKeyField {
  switch (protocol) {
    case "anthropic":
      return "ANTHROPIC_AUTH_TOKEN";
    case "gemini-native":
      return "GEMINI_API_KEY";
    default:
      return "OPENAI_API_KEY";
  }
}

/**
 * The key a save carries. The server redacts a saved key to `""` or `"••••••"`, and echoing that
 * back keeps the stored secret, so an untouched field must be sent as it arrived. A secret
 * reference survives the same way while the field stays empty.
 */
export function channelApiKeyForSave(stored: Channel["apiKey"], draft: string): Channel["apiKey"] {
  const trimmedDraft = draft.trim();
  if (typeof stored !== "string") return trimmedDraft.length === 0 ? stored : trimmedDraft;
  if (trimmedDraft.length === 0) return "";
  return trimmedDraft === stored ? stored : trimmedDraft;
}

export function channelModelCount(
  channelModels: Readonly<Record<string, ReadonlyArray<{ readonly channelId: string }>>>,
  channelId: string,
): number {
  let count = 0;
  for (const models of Object.values(channelModels)) {
    for (const model of models) {
      if (model.channelId === channelId) count += 1;
    }
  }
  return count;
}
