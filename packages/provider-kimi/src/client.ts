import { ProviderDriverKind } from "@t3tools/contracts";
import { defineProviderClient } from "@t3tools/provider-core/client";

import { KimiSettings } from "./settings.ts";

export const kimiClient = defineProviderClient({
  driverKind: ProviderDriverKind.make("kimiCode"),
  label: "Kimi Code",
  featured: false,
  modelFamilies: ["Kimi ", "kimi-"],
  acpRegistryAgentIds: ["kimi-code"],
  settingsSchema: KimiSettings,
  icon: {
    viewBox: "0 0 24 24",
    fill: { light: "#0018FF", dark: "#5B7BFF" },
    paths: [
      {
        d: "M12 2.2 3.2 7.3v9.4L12 21.8l8.8-5.1V7.3L12 2.2Zm0 2.5 6.4 3.7v7.2L12 19.3l-6.4-3.7V8.4L12 4.7Z",
      },
      { d: "M12 8.1 8.4 10.2v4.2L12 16.5l3.6-2.1v-4.2L12 8.1Z" },
    ],
  },
});
