import { ChannelId, EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import "~/index.css";

import { render } from "../../../test/render";

const updateSettings = vi.hoisted(() => vi.fn());
const listChannelModels = vi.hoisted(() => vi.fn());

vi.mock(import("../../hooks/useSettings"), async (original) => ({
  ...(await original()),
  useUpdateEnvironmentSettings: (() => updateSettings) as never,
}));
vi.mock(import("../../state/use-atom-command"), async (original) => {
  // A vi.mock factory cannot close over top-level imports, so the atom is read here.
  const { serverEnvironment } = await import("../../state/server");
  const byAtom = new Map<unknown, unknown>([
    [serverEnvironment.listChannelModels, listChannelModels],
  ]);
  return {
    ...(await original()),
    useAtomCommand: ((atom: unknown) => byAtom.get(atom)) as never,
  };
});

import { ChannelsSettingsSection } from "./ChannelsSettingsSection";
import { ChannelModelRow } from "./ChannelModelRow";
import { FetchChannelModelsDialog } from "./FetchChannelModelsDialog";

const environmentId = EnvironmentId.make("local");
const instanceId = ProviderInstanceId.make("codex");
const channelId = ChannelId.make("nas");
const channel = {
  id: channelId,
  displayName: "NAS",
  accentColor: "#4f7cff",
  protocol: "anthropic",
  baseUrl: "https://nas.home:8787/anthropic",
  apiKey: "••••••",
  apiKeyField: "ANTHROPIC_AUTH_TOKEN",
  enabled: true,
} as const;

function setup() {
  updateSettings.mockReset();
  listChannelModels.mockReset().mockResolvedValue({
    _tag: "Success",
    value: {
      channelId,
      models: [
        { id: "glm-5.3", contextWindow: 200000 },
        { id: "already-there", contextWindow: 128000 },
      ],
      fetchedAt: "2026-12-01T00:00:00.000Z",
    },
  });
}

describe("channels", () => {
  it("creates a channel under a unique slug derived from its name", async () => {
    setup();
    await using screen = await render(
      <ChannelsSettingsSection
        environmentId={environmentId}
        channels={{
          [channelId]: channel,
          [ChannelId.make("nas-2")]: { ...channel, id: ChannelId.make("nas-2") },
        }}
        channelModels={{}}
        readOnly={false}
      />,
    );

    await userEvent.click(screen.getByRole("button", { name: "New channel" }));
    await userEvent.type(page.getByLabelText("Display name"), "NAS");
    await userEvent.type(page.getByLabelText("Base URL"), "https://nas.home:8787/v1");
    await userEvent.click(page.getByRole("button", { name: "Create channel" }));

    expect(updateSettings).toHaveBeenCalledWith({
      channels: {
        "nas-3": expect.objectContaining({
          displayName: "NAS",
          baseUrl: "https://nas.home:8787/v1",
          protocol: "anthropic",
          enabled: true,
        }),
      },
    });
  });

  it("keeps the stored key when the redacted API key field is left untouched", async () => {
    setup();
    await using screen = await render(
      <ChannelsSettingsSection
        environmentId={environmentId}
        channels={{ [channelId]: channel }}
        channelModels={{}}
        readOnly={false}
      />,
    );

    await userEvent.click(screen.getByRole("button", { name: "Edit NAS" }));
    await userEvent.click(page.getByRole("button", { name: "Save changes" }));

    expect(updateSettings).toHaveBeenCalledWith({
      channels: { [channelId]: expect.objectContaining({ apiKey: "••••••" }) },
    });
  });

  it("removes a channel through the settings patch", async () => {
    setup();
    await using screen = await render(
      <ChannelsSettingsSection
        environmentId={environmentId}
        channels={{ [channelId]: channel }}
        channelModels={{}}
        readOnly={false}
      />,
    );

    await userEvent.click(screen.getByRole("button", { name: "Remove NAS" }));
    await userEvent.click(page.getByRole("button", { name: "Remove", exact: true }));

    expect(updateSettings).toHaveBeenCalledWith({ channels: { [channelId]: null } });
  });

  it("adds only the picked models, bound to the channel they came from", async () => {
    setup();
    await using screen = await render(
      <FetchChannelModelsDialog
        open
        onOpenChange={() => {}}
        environmentId={environmentId}
        instanceId={instanceId}
        instanceLabel="Codex"
        channels={{ [channelId]: channel }}
        channelModels={[
          {
            channelId,
            modelId: "already-there",
            slug: "already-there@nas",
          },
        ]}
      />,
    );

    await userEvent.click(screen.getByRole("button", { name: "Fetch models" }));
    const alreadyThere = page.getByRole("checkbox", { name: /already-there/ });
    await expect.element(alreadyThere).toBeDisabled();

    await userEvent.click(page.getByRole("checkbox", { name: /glm-5\.3/ }));
    await userEvent.click(page.getByRole("button", { name: "Add 1 model" }));

    expect(updateSettings).toHaveBeenCalledWith({
      channelModels: {
        [instanceId]: [
          { channelId, modelId: "already-there", slug: "already-there@nas" },
          {
            channelId,
            modelId: "glm-5.3",
            slug: "glm-5.3@nas",
            contextWindow: 200000,
            maxOutputTokens: 128000,
            thinkingLevels: ["none", "low", "medium", "high", "xhigh", "max"],
          },
        ],
      },
    });
  });

  it("edits a channel model's limits, thinking levels and picker visibility", async () => {
    setup();
    const onChange = vi.fn();
    const onHiddenChange = vi.fn();
    const onRemove = vi.fn();
    await using screen = await render(
      <ChannelModelRow
        entry={{
          channelId,
          modelId: "glm-5.3",
          slug: "glm-5.3@nas",
          contextWindow: 200000,
          thinkingLevels: ["medium"],
        }}
        channel={channel}
        hidden={false}
        canWrite
        onChange={onChange}
        onHiddenChange={onHiddenChange}
        onRemove={onRemove}
      />,
    );

    const maxInput = screen.getByLabelText("Max input tokens for glm-5.3");
    await userEvent.fill(maxInput, "128000");
    await userEvent.tab();
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({ slug: "glm-5.3@nas", contextWindow: 128000 }),
    );

    await userEvent.click(screen.getByRole("button", { name: "high thinking for glm-5.3" }));
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({ thinkingLevels: ["medium", "high"] }),
    );

    await userEvent.click(screen.getByRole("button", { name: "xhigh thinking for glm-5.3" }));
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({ thinkingLevels: ["medium", "xhigh"] }),
    );

    await userEvent.click(screen.getByRole("switch", { name: "Show glm-5.3 in the model picker" }));
    expect(onHiddenChange).toHaveBeenCalledWith(true);

    await userEvent.click(screen.getByRole("button", { name: "Remove glm-5.3@nas" }));
    expect(onRemove).toHaveBeenCalledOnce();
  });
});
