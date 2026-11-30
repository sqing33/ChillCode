import { ProviderDriverKind } from "@t3tools/contracts";
import { defineProviderClient } from "@t3tools/provider-core/client";

import { ZCodeSettings } from "./settings.ts";

export const zcodeClient = defineProviderClient({
  driverKind: ProviderDriverKind.make("zcode"),
  label: "ZCode",
  featured: false,
  modelFamilies: ["GLM ", "glm-"],
  settingsSchema: ZCodeSettings,
  icon: {
    viewBox: "0 0 24 24",
    fill: { light: "#0F0F0F", dark: "#F5F5F5" },
    paths: [
      {
        d: "M4 4h16v3.1L9.7 17.9H20V21H4v-3.1L14.3 7.1H4V4Z",
      },
    ],
  },
});
