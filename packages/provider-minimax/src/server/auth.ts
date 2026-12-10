// MiniMax Code files its OAuth credential under the data directory it runs
// from, under a key derived from that directory's path, so a credential of one
// data directory is invisible to another. This module reads the desktop app's
// credential, to hand it to an app-server that runs from a directory of ours.
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";

/** The build environments a released client signs in under. */
const AUTH_BUILD_ENVIRONMENTS = ["prod", "staging", "dev", "test"] as const;

const CredentialRecord = Schema.Struct({
  accessToken: Schema.optional(Schema.String),
  expiresAtMs: Schema.optional(Schema.Number),
  generation: Schema.optional(Schema.Number),
});

const CredentialStore = Schema.Struct({
  records: Schema.Record(Schema.String, CredentialRecord),
});

const AuthState = Schema.Struct({
  status: Schema.optional(Schema.String),
  expiresAtMs: Schema.optional(Schema.Number),
});

const DesktopIdentity = Schema.Struct({
  sharedUser: Schema.optional(Schema.Struct({ realUserID: Schema.optional(Schema.String) })),
});

/**
 * The credential the app-server hands to a client that runs it: the access
 * token it calls the account with, and when it stops being usable.
 */
export interface MiniMaxAuthContext {
  readonly accessToken: string;
  readonly realUserID: string;
  readonly expiresAtMs: number | undefined;
}

/**
 * Where the desktop app keeps its user data: the account identity the
 * app-server asks for lives beside it.
 */
export const minimaxDesktopSupportDir = (
  home: string,
  platform: NodeJS.Platform,
  environment: NodeJS.ProcessEnv,
): string => {
  if (platform === "win32") {
    const appData = environment["APPDATA"]?.trim();
    return appData !== undefined && appData.length > 0
      ? `${appData}/MiniMax`
      : `${home}/AppData/Roaming/MiniMax`;
  }
  if (platform === "linux") {
    const dataHome = environment["XDG_CONFIG_HOME"]?.trim();
    return dataHome !== undefined && dataHome.length > 0
      ? `${dataHome}/MiniMax`
      : `${home}/.config/MiniMax`;
  }
  return `${home}/Library/Application Support/MiniMax`;
};

const decodeJson = <A>(schema: Schema.Codec<A, A>, text: string): A | undefined => {
  try {
    return Schema.decodeUnknownSync(schema)(JSON.parse(text) as unknown);
  } catch {
    return undefined;
  }
};

const credentialService = (buildEnv: string, region: string): string =>
  `com.minimax.mcode.oauth.${buildEnv}.${region}`;

const namespacePath = (authHome: string, buildEnv: string, region: string): string =>
  `${authHome}/${buildEnv}/${region}/mcode-public`;

/** The credential the desktop app holds for one build environment. */
const readStoredCredential = Effect.fn("MiniMax.readStoredCredential")(function* (input: {
  readonly authHome: string;
  readonly buildEnv: string;
  readonly region: string;
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
}) {
  const namespace = input.path.join(namespacePath(input.authHome, input.buildEnv, input.region));
  const stateText = yield* input.fileSystem
    .readFileString(input.path.join(namespace, "auth-state.json"))
    .pipe(Effect.orElseSucceed(() => undefined));
  if (stateText === undefined) return undefined;
  const state = decodeJson(AuthState, stateText);
  if (state?.status !== "authenticated") return undefined;
  const storeText = yield* input.fileSystem
    .readFileString(input.path.join(namespace, "auth.json"))
    .pipe(Effect.orElseSucceed(() => undefined));
  if (storeText === undefined) return undefined;
  const store = decodeJson(CredentialStore, storeText);
  if (store === undefined) return undefined;
  const service = credentialService(input.buildEnv, input.region);
  for (const [key, record] of Object.entries(store.records)) {
    if (!key.startsWith(`${service}\0`)) continue;
    const accessToken = record.accessToken;
    if (accessToken === undefined || accessToken.length === 0) continue;
    return {
      accessToken,
      expiresAtMs: record.expiresAtMs ?? state.expiresAtMs,
      generation: record.generation ?? 0,
    };
  }
  return undefined;
});

/**
 * The account the desktop app signs in as. The app-server refuses an
 * authenticated credential transfer without it, and it names the account the
 * requests run as.
 */
const readRealUserId = Effect.fn("MiniMax.readRealUserId")(function* (input: {
  readonly desktopSupportDir: string;
  readonly region: string;
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
}) {
  const names = [
    `minimax-agent-${input.region}-config.json`,
    `minimax-agent-${input.region}-config-staging.json`,
    "minimax-agent-config.json",
  ];
  for (const name of names) {
    const text = yield* input.fileSystem
      .readFileString(input.path.join(input.desktopSupportDir, name))
      .pipe(Effect.orElseSucceed(() => undefined));
    if (text === undefined) continue;
    const identity = decodeJson(DesktopIdentity, text);
    const realUserID = identity?.sharedUser?.realUserID;
    if (realUserID !== undefined && realUserID.length > 0) return realUserID;
  }
  return undefined;
});

/**
 * The credential to hand to an app-server that runs from a directory of ours.
 * It comes from the desktop app, which owns the sign-in: the app-server keeps
 * the token in memory only, so it cannot rotate the desktop app's refresh token
 * and sign it out.
 */
export const readMiniMaxAuthContext = Effect.fn("MiniMax.readAuthContext")(function* (input: {
  /** The desktop app's data directory, where its credential lives. */
  readonly desktopDir: string;
  /** The desktop app's user-data directory, where the account identity lives. */
  readonly desktopSupportDir: string;
  readonly region: string;
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
}) {
  const authHome = input.path.join(input.desktopDir, "auth");
  let credential:
    | { accessToken: string; expiresAtMs: number | undefined; generation: number }
    | undefined;
  for (const buildEnv of AUTH_BUILD_ENVIRONMENTS) {
    const stored = yield* readStoredCredential({
      authHome,
      buildEnv,
      region: input.region,
      fileSystem: input.fileSystem,
      path: input.path,
    });
    if (stored === undefined) continue;
    if (credential === undefined || stored.generation > credential.generation) {
      credential = stored;
    }
  }
  if (credential === undefined) return undefined;
  const realUserID = yield* readRealUserId({
    desktopSupportDir: input.desktopSupportDir,
    region: input.region,
    fileSystem: input.fileSystem,
    path: input.path,
  });
  if (realUserID === undefined) return undefined;
  return {
    accessToken: credential.accessToken,
    realUserID,
    expiresAtMs: credential.expiresAtMs,
  } satisfies MiniMaxAuthContext;
});
