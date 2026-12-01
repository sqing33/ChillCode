import { describe, expect, it } from "@effect/vitest";

import {
  minimaxModelSlug,
  minimaxModels,
  parseMiniMaxModelSlug,
} from "./status.ts";
import type { MiniMaxModel } from "./protocol.ts";

const model = (input: Partial<MiniMaxModel> & Pick<MiniMaxModel, "model_id">): MiniMaxModel => ({
  ...input,
});

const settings = { enabled: true, customModels: [] } as never;

describe("minimaxModelSlug", () => {
  it("keeps the channel in the slug so same-named models stay distinct", () => {
    const nas = minimaxModelSlug(
      model({
        provider_id: "custom_provider:nas",
        model_id: "glm-5.3",
        variant: "thinking",
        provider_name: "nas",
      }),
    );
    const nasMmx = minimaxModelSlug(
      model({
        provider_id: "custom_provider:nas-mmx-gpt",
        model_id: "glm-5.3",
        variant: "thinking",
        provider_name: "nas-mmx",
      }),
    );

    expect(nas).not.toBe(nasMmx);
    expect(nas).toBe("glm-5.3:thinking@custom_provider:nas");
    expect(nasMmx).toBe("glm-5.3:thinking@custom_provider:nas-mmx-gpt");
  });

  it("falls back to the bare slug when the channel is absent", () => {
    expect(minimaxModelSlug(model({ model_id: "glm-5.3", variant: "thinking" }))).toBe(
      "glm-5.3:thinking",
    );
    expect(minimaxModelSlug(model({ model_id: "glm-5.3" }))).toBe("glm-5.3");
  });
});

describe("minimaxModels", () => {
  it("does not collapse same-named models from different channels", () => {
    const models = minimaxModels(settings, [
      model({
        provider_id: "custom_provider:nas",
        model_id: "glm-5.3",
        variant: "thinking",
        display_name: "glm-5.3",
        provider_name: "nas",
      }),
      model({
        provider_id: "custom_provider:nas-mmx-gpt",
        model_id: "glm-5.3",
        variant: "thinking",
        display_name: "glm-5.3",
        provider_name: "nas-mmx",
      }),
      model({
        provider_id: "custom_provider:mmx-mafia",
        model_id: "glm-5.3",
        variant: "thinking",
        display_name: "glm-5.3",
        provider_name: "mmx-mafia",
      }),
    ]);

    const slugs = models.map((entry) => entry.slug);
    expect(new Set(slugs).size).toBe(slugs.length);

    const glmSlugs = slugs.filter((slug) => slug.startsWith("glm-5.3"));
    expect(glmSlugs).toHaveLength(3);

    // Every channel is readable in the label, so a user can tell them apart.
    const names = models.filter((entry) => entry.slug.startsWith("glm-5.3")).map((e) => e.name);
    expect(names).toContain("glm-5.3 (thinking) · nas");
    expect(names).toContain("glm-5.3 (thinking) · nas-mmx");
    expect(names).toContain("glm-5.3 (thinking) · mmx-mafia");
  });
});

describe("parseMiniMaxModelSlug", () => {
  it("splits the slug back into the fields the app-server expects", () => {
    expect(parseMiniMaxModelSlug("glm-5.3:thinking@custom_provider:nas")).toEqual({
      provider_id: "custom_provider:nas",
      model_id: "glm-5.3",
      variant: "thinking",
    });
  });

  it("omits the channel and variant when the slug carries none", () => {
    expect(parseMiniMaxModelSlug("glm-5.3")).toEqual({ model_id: "glm-5.3" });
  });

  it("keeps the provider id intact when it itself contains a colon", () => {
    // `custom_provider:nas` has its own colon; only the last `@` splits.
    expect(parseMiniMaxModelSlug("MiniMax-M3.1-Flash:thinking@custom_provider:nas")).toEqual({
      provider_id: "custom_provider:nas",
      model_id: "MiniMax-M3.1-Flash",
      variant: "thinking",
    });
  });

  it("round-trips a slug produced by minimaxModelSlug", () => {
    const source = model({
      provider_id: "custom_provider:nas-mmx-gpt",
      model_id: "MiniMax-M3-Pro",
      variant: "thinking",
    });
    expect(parseMiniMaxModelSlug(minimaxModelSlug(source))).toEqual({
      provider_id: "custom_provider:nas-mmx-gpt",
      model_id: "MiniMax-M3-Pro",
      variant: "thinking",
    });
  });
});
