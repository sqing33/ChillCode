import { it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { describe, expect, vi } from "vite-plus/test";

import * as ServerSettings from "../serverSettings.ts";
import * as TextGenerators from "../textGeneration/TextGenerators.ts";
import * as Translation from "./Translation.ts";
import { protectedTextParts, redactSecrets } from "./protect.ts";

const codeParts = (text: string) =>
  protectedTextParts(text)
    .filter((part) => part.code)
    .map((part) => part.text);

describe("protectedTextParts", () => {
  it("keeps a fenced block whole, including an unclosed one", () => {
    expect(codeParts("Before\n\n```ts\nconst a = 1\n```\n\nAfter")).toEqual([
      "```ts\nconst a = 1\n```\n",
    ]);
    const fence = protectedTextParts("Before\n\n```ts\nconst a = 1\n").find((part) => part.code);
    expect(fence?.text).toBe("```ts\nconst a = 1\n");
    expect(fence?.complete).toBe(false);
  });

  it("marks an indented block and a shell line as code", () => {
    expect(codeParts("Run it:\n\n    npm run build\n")).toEqual(["    npm run build\n"]);
    expect(codeParts("Then run:\ngit status\n")).toEqual(["git status\n"]);
  });

  it("marks inline code, closing it only when the closing backtick arrived", () => {
    expect(codeParts("Call `render()` twice.")).toEqual(["`render()`"]);
    const streaming = protectedTextParts("Call `render(").filter((part) => part.code);
    expect(streaming).toEqual([
      { text: "`render(", start: 5, end: 13, code: true, complete: false },
    ]);
  });

  it("protects URLs, paths, file names and commands", () => {
    expect(codeParts("See https://example.com/a_(b) for more.")).toEqual([
      "https://example.com/a_(b)",
    ]);
    expect(codeParts("Open ./src/index.ts, then read.")).toEqual(["./src/index.ts"]);
    expect(codeParts("Edit C:\\Users\\me\\file.txt please.")).toEqual(["C:\\Users\\me\\file.txt"]);
    expect(codeParts("Run npm run build --watch now.")).toEqual(["npm run build --watch"]);
  });

  it("leaves prose alone, including CJK slash pairs", () => {
    const cjk = "输入/输出 和/或 入力/出力 都保持散文。";
    expect(protectedTextParts(cjk)).toEqual([
      { text: cjk, start: 0, end: cjk.length, code: false, complete: true },
    ]);
    expect(codeParts("This is ordinary prose about the build.")).toEqual([]);
  });
});

describe("redactSecrets", () => {
  it("replaces credential-shaped text", () => {
    expect(redactSecrets("key sk-proj-abcdefghijklmnopqrstuvwxyz012345")).toBe("key [REDACTED]");
    expect(redactSecrets("Authorization: Bearer abcdefghijklmnopqrstuvwxyz")).toBe(
      "Authorization: Bearer [REDACTED]",
    );
    expect(redactSecrets("ghp_abcdefghijklmnopqrstuvwxyz0123456789")).toBe("[REDACTED]");
    expect(redactSecrets("AKIAIOSFODNN7EXAMPLE")).toBe("[REDACTED]");
    expect(redactSecrets("API_KEY=9f8e7d6c5b4a39281706f5e4d3c2b1a0")).toBe("API_KEY=[REDACTED]");
  });

  it("leaves ordinary prose and identifiers alone", () => {
    const prose = "The build reads configuration from the environment before it compiles.";
    expect(redactSecrets(prose)).toBe(prose);
    expect(redactSecrets("MAX_RETRY_COUNT=3")).toBe("MAX_RETRY_COUNT=3");
  });
});

const googleReply = (text: string) => Response.json([[[text, "source", null, null]], null, "en"]);

const settingsWith = (overrides: Parameters<typeof ServerSettings.layerTest>[0]) =>
  ServerSettings.layerTest({ reasoningTranslationEnabled: true, ...overrides });

const withGenerators = (
  settings: Parameters<typeof ServerSettings.layerTest>[0],
  generators: Layer.Layer<TextGenerators.TextGenerators>,
) =>
  Layer.effect(Translation.Translation, Translation.make).pipe(
    Layer.provideMerge(settingsWith(settings)),
    Layer.provide(generators),
    Layer.provide(FetchHttpClient.layer),
  );

const realGenerators = (settings: Parameters<typeof ServerSettings.layerTest>[0]) =>
  Layer.effect(TextGenerators.TextGenerators, TextGenerators.make).pipe(
    Layer.provide(ServerSettings.layerTest(settings)),
    Layer.provide(Layer.mock(SecretResolver.SecretResolver)({})),
    Layer.provide(FetchHttpClient.layer),
    Layer.orDie,
  );

const translate = (
  settings: Parameters<typeof ServerSettings.layerTest>[0],
  text: string,
  upstream: typeof fetch,
) =>
  Effect.gen(function* () {
    const translation = yield* Translation.Translation;
    return yield* translation
      .translateReasoning({ text, targetLanguage: "zh-CN" })
      .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));
  }).pipe(Effect.provide(withGenerators(settings, realGenerators(settings))));

/** An OpenAI-compatible generator, keyed by the id the translation model selection names. */
const openAICompatibleSettings = {
  reasoningTranslationEngine: "model",
  reasoningTranslationModelSelection: {
    instanceId: ProviderInstanceId.make("custom"),
    model: "test-model",
  },
  textGenerators: {
    [ProviderInstanceId.make("custom")]: {
      kind: "openaiCompatible",
      baseUrl: "https://api.example.test/v1",
      apiKey: "sk-test",
      enabled: true,
    },
  },
} satisfies Parameters<typeof ServerSettings.layerTest>[0];

describe("Translation.translateReasoning", () => {
  it.effect("fails without calling an engine when the setting is off", () =>
    Effect.gen(function* () {
      const upstream = vi.fn<typeof fetch>();
      const failure = yield* Effect.flip(
        translate({ reasoningTranslationEnabled: false }, "Hello world", upstream),
      );
      expect(failure._tag).toBe("ReasoningTranslationError");
      expect(String(failure)).toContain("off");
      expect(upstream).not.toHaveBeenCalled();
    }),
  );

  it.effect("translates prose and keeps code byte-for-byte", () =>
    Effect.gen(function* () {
      const seen: Array<string> = [];
      const upstream = vi.fn<typeof fetch>(async (url) => {
        seen.push(new URL(String(url)).searchParams.get("q") ?? "");
        return googleReply("译");
      });
      const result = yield* translate(
        {},
        "Some prose here.\n\n```ts\nconst a = 1\n```\n\nMore prose.",
        upstream,
      );
      expect(result).toEqual({
        text: "译\n\n```ts\nconst a = 1\n```\n\n译",
        engine: "google",
      });
      expect(seen).toHaveLength(2);
      expect(seen.join("|")).not.toContain("const a = 1");
    }),
  );

  it.effect("sends no request when nothing in the text is prose", () =>
    Effect.gen(function* () {
      const upstream = vi.fn<typeof fetch>();
      const result = yield* translate({}, "`render()` + `mount()`", upstream);
      expect(result.text).toBe("`render()` + `mount()`");
      expect(upstream).not.toHaveBeenCalled();
    }),
  );

  it.effect("falls back to the model engine when Google fails", () =>
    Effect.gen(function* () {
      const upstream = vi.fn<typeof fetch>(async () => new Response("nope", { status: 500 }));
      const runner = vi.fn(
        (request: { readonly prompt: string; readonly outputSchema: Schema.Top }) =>
          Effect.succeed({ translation: `译:${request.prompt.length}` }),
      );
      const generators = Layer.succeed(
        TextGenerators.TextGenerators,
        TextGenerators.TextGenerators.of({
          runner: () => Effect.succeed(runner),
          listModels: () => Effect.die("not used"),
        }),
      );
      const translation = yield* Translation.Translation.pipe(
        Effect.provide(withGenerators({}, generators)),
      );
      const result = yield* translation
        .translateReasoning({ text: "Some prose here.", targetLanguage: "zh-CN" })
        .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));
      expect(result.engine).toBe("model");
      expect(result.text).toMatch(/^译:/);
      expect(runner).toHaveBeenCalledTimes(1);
    }),
  );

  it.effect("never reaches Google when the model engine is chosen", () =>
    Effect.gen(function* () {
      const upstream = vi.fn<typeof fetch>();
      const runner = vi.fn(
        (request: { readonly prompt: string; readonly outputSchema: Schema.Top }) =>
          Effect.succeed({ translation: `译:${request.prompt.length}` }),
      );
      const generators = Layer.succeed(
        TextGenerators.TextGenerators,
        TextGenerators.TextGenerators.of({
          runner: () => Effect.succeed(runner),
          listModels: () => Effect.die("not used"),
        }),
      );
      const translation = yield* Translation.Translation.pipe(
        Effect.provide(withGenerators({ reasoningTranslationEngine: "model" }, generators)),
      );
      const result = yield* translation
        .translateReasoning({ text: "Some prose here.", targetLanguage: "zh-CN" })
        .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));
      // Choosing the model engine is a privacy choice: the text must not reach the free endpoint.
      expect(upstream).not.toHaveBeenCalled();
      expect(result.engine).toBe("model");
      expect(runner).toHaveBeenCalledTimes(1);
    }),
  );

  it.effect("asks the model for the JSON envelope every text generator decodes", () =>
    Effect.gen(function* () {
      const prompts: Array<string> = [];
      const runner = vi.fn((request: { readonly prompt: string }) => {
        prompts.push(request.prompt);
        return Effect.succeed({ translation: "译" });
      });
      const generators = Layer.succeed(
        TextGenerators.TextGenerators,
        TextGenerators.TextGenerators.of({
          runner: () => Effect.succeed(runner),
          listModels: () => Effect.die("not used"),
        }),
      );
      const translation = yield* Translation.Translation.pipe(
        Effect.provide(withGenerators({ reasoningTranslationEngine: "model" }, generators)),
      );
      yield* translation.translateReasoning({ text: "Some prose here.", targetLanguage: "zh-CN" });
      // An HTTP text generator decodes the reply as JSON, so bare prose would be rejected.
      expect(prompts[0]).toContain('{"translation"');
      expect(prompts[0]).toContain("Simplified Chinese");
    }),
  );

  it.effect("translates through an OpenAI-compatible generator", () =>
    Effect.gen(function* () {
      const sent: Array<string> = [];
      const upstream = vi.fn<typeof fetch>(async (_url, init) => {
        sent.push(String(init?.body ?? ""));
        return Response.json({
          choices: [{ finish_reason: "stop", message: { content: '{"translation":"你好"}' } }],
        });
      });
      const result = yield* translate(openAICompatibleSettings, "Some prose here.", upstream);
      expect(result).toEqual({ text: "你好", engine: "model" });
      const body = JSON.parse(sent[0] ?? "{}") as { messages: Array<{ content: string }> };
      expect(body.messages[0]?.content).toContain('{"translation"');
    }),
  );

  it.effect("reports why an unusable model reply failed", () =>
    Effect.gen(function* () {
      // A generator that ignores the envelope, as a bare-prose answer would.
      const upstream = vi.fn<typeof fetch>(async () =>
        Response.json({
          choices: [{ finish_reason: "stop", message: { content: "这是译文" } }],
        }),
      );
      const failure = yield* Effect.flip(
        translate(openAICompatibleSettings, "Some prose here.", upstream),
      );
      expect(String(failure)).toContain("invalid structured output");
    }),
  );
});
