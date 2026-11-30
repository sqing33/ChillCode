import { ProviderDriverKind } from "@t3tools/contracts";
import { defineProviderClient } from "@t3tools/provider-core/client";

import { DshSettings } from "./settings.ts";

export const dshClient = defineProviderClient({
  driverKind: ProviderDriverKind.make("dsh"),
  label: "DSH",
  featured: false,
  modelFamilies: ["DeepSeek"],
  acpRegistryAgentIds: ["deepseek-harness"],
  settingsSchema: DshSettings,
  icon: {
    viewBox: "0 0 24 24",
    fill: { light: "#0050FF", dark: "#4D8CFF" },
    paths: [
      {
        d: "M12 1.8 2.6 12 12 22.2 21.4 12 12 1.8Zm0 3.3 6.6 6.9-6.6 6.9-6.6-6.9L12 5.1Z",
      },
      { d: "M12 8.4 8.6 12 12 15.6 15.4 12 12 8.4Z" },
    ],
  },
});
