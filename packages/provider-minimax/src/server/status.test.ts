import { describe, expect, it } from "@effect/vitest";
import { ChannelId, type ChannelModelEntry } from "@t3tools/contracts";

import {
  minimaxModelCapabilities,
  minimaxModelRoute,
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

describe("minimaxModelCapabilities", () => {
  it("offers only the efforts the row lists", () => {
    const capabilities = minimaxModelCapabilities(
      model({
        model_id: "MiniMax-M3.1-Flash",
        effort_options: ["default", "low", "medium", "high", "xhigh", "max"],
        default_effort: "default",
      }),
    );
    const effort = capabilities.optionDescriptors?.[0];
    expect(effort?.id).toBe("effort");
    expect(effort?.type).toBe("select");
    expect(effort?.type === "select" ? effort.options.map((option) => option.id) : []).toEqual([
      "default",
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
  });

  it("offers no effort control when the row lists one level or none", () => {
    expect(
      minimaxModelCapabilities(model({ model_id: "glm-5.3", effort_options: ["max"] }))
        .optionDescriptors,
    ).toEqual([]);
    expect(
      minimaxModelCapabilities(model({ model_id: "subq-savant-1.4" })).optionDescriptors,
    ).toEqual([]);
  });

  it("offers the context windows the row lists, with its default marked", () => {
    const capabilities = minimaxModelCapabilities(
      model({
        model_id: "MiniMax-M4",
        context_limit: 400000,
        context_window_options: [400000, 1000000],
        default_context_limit: 400000,
      }),
    );
    const window = capabilities.optionDescriptors?.find((d) => d.id === "contextWindow");
    expect(window?.type === "select" ? window.options : []).toEqual([
      { id: "400000", label: "400K", isDefault: true },
      { id: "1000000", label: "1M" },
    ]);
  });
});

describe("minimaxModelRoute", () => {
  const instanceId = "minimaxCode" as never;

  it("omits the model for the default sentinel so the app-server picks", () => {
    expect(minimaxModelRoute({ instanceId, model: "default" })).toBeUndefined();
    expect(minimaxModelRoute(undefined)).toBeUndefined();
  });

  it("sends the channel, variant and picked options the app-server expects", () => {
    expect(
      minimaxModelRoute({
        instanceId,
        model: "MiniMax-M3.1-Flash:thinking@minimax",
        options: [
          { id: "effort", value: "low" },
          { id: "contextWindow", value: "1000000" },
        ],
      }),
    ).toEqual({
      provider_id: "minimax",
      model_id: "MiniMax-M3.1-Flash",
      variant: "thinking",
      thinking: { effort: "low" },
      context_limit: 1000000,
    });
  });

  it("leaves effort and context out when the picker sent none", () => {
    expect(minimaxModelRoute({ instanceId, model: "glm-5.3@custom_provider:nas" })).toEqual({
      provider_id: "custom_provider:nas",
      model_id: "glm-5.3",
    });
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

describe("channel rows", () => {
  const instanceId = "minimaxCode" as never;
  const channelEntry = (
    modelId: string,
    thinkingLevels?: ChannelModelEntry["thinkingLevels"],
  ): ChannelModelEntry => ({
    channelId: ChannelId.make("nas33"),
    modelId,
    slug: `${modelId}@nas33`,
    ...(thinkingLevels === undefined ? {} : { thinkingLevels }),
  });

  it("lists a channel model once, as the channel row, not as the app-server's own row", () => {
    const models = minimaxModels(
      settings,
      [
        model({
          provider_id: "custom_provider:t3-nas33",
          model_id: "glm-5.3",
          provider_name: "nas33",
        }),
        model({
          provider_id: "custom_provider:nas",
          model_id: "glm-5.3",
          provider_name: "nas",
        }),
      ],
      [channelEntry("glm-5.3", ["none", "low", "high"])],
    );

    expect(models.map((entry) => entry.slug)).toEqual([
      "default",
      "glm-5.3@custom_provider:nas",
      "glm-5.3@nas33",
    ]);
    const row = models.at(-1);
    expect(row?.channelId).toBe("nas33");
    // `none` is not an app-server effort, so the row never offers it.
    expect(
      row?.capabilities?.optionDescriptors?.[0]?.type === "select"
        ? row.capabilities.optionDescriptors[0].options.map((option) => option.id)
        : [],
    ).toEqual(["low", "high"]);
  });

  it("routes a channel row to the provider T3 injected", () => {
    expect(
      minimaxModelRoute(
        {
          instanceId,
          model: "glm-5.3@nas33",
          options: [{ id: "effort", value: "high" }],
        },
        [channelEntry("glm-5.3")],
      ),
    ).toEqual({
      provider_id: "custom_provider:t3-nas33",
      model_id: "glm-5.3",
      thinking: { effort: "high" },
    });
  });

  it("keeps MiniMax's own slug grammar for a model no channel bound", () => {
    expect(
      minimaxModelRoute({ instanceId, model: "glm-5.3@minimax" }, [channelEntry("glm-5.3")]),
    ).toEqual({ provider_id: "minimax", model_id: "glm-5.3" });
  });
});
