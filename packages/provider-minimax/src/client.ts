import { ProviderDriverKind } from "@t3tools/contracts";
import { defineProviderClient } from "@t3tools/provider-core/client";

import { MiniMaxSettings } from "./settings.ts";

export const minimaxClient = defineProviderClient({
  driverKind: ProviderDriverKind.make("minimaxCode"),
  label: "MiniMax Code",
  featured: false,
  modelFamilies: ["MiniMax"],
  acpRegistryAgentIds: ["minimax-code"],
  settingsSchema: MiniMaxSettings,
  iconUrl:
    "https://cdn.hailuoai.com/mavis-chat/download-preview/brand/dac3aa5b02ae/preview-agent-logo.png",
  icon: {
    viewBox: "0 0 24 24",
    fill: { light: "#2563EB", dark: "#60A5FA" },
    paths: [
      {
        d: "M3 20V4h3.4l3.1 8.2L12.6 4H16v16h-2.6V9.6L11 20H8.9L6.5 9.6V20H3Z",
      },
    ],
  },
});
