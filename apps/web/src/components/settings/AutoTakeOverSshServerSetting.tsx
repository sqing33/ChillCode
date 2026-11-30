import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { m } from "~/i18n/messages";
import { useGT } from "gt-react";
import { useState } from "react";

import { Switch } from "../ui/switch";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

// Read once at startup, so this applies on the next launch without a relaunch.
export function AutoTakeOverSshServerSetting() {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const bridge = window.desktopBridge;
  const getEnabled = bridge?.getAutoTakeOverSshServer;
  const setEnabled = bridge?.setAutoTakeOverSshServer;
  const [enabled, setEnabledState] = useState(() => getEnabled?.() !== false);
  const [isUpdating, setIsUpdating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!getEnabled || !setEnabled) return null;

  const applyChange = (next: boolean) => {
    setIsUpdating(true);
    setError(null);
    void setEnabled(next)
      .then(() => {
        setEnabledState(next);
        setIsUpdating(false);
      })
      .catch((cause: unknown) => {
        setError(
          cause instanceof Error
            ? (thrownErrorMessage(cause, m) ?? cause.message)
            : gt("Couldn't change this setting."),
        );
        setIsUpdating(false);
      });
  };

  return (
    <SettingsRow
      {...searchableSetting("auto-take-over-ssh-server")}
      description={
        <>
          {gt(
            "When a remote device started a service for this T3 home, stop it and start T3 Code here instead of reporting a conflict.",
          )}
          {error ? <span className="text-destructive"> {error}</span> : null}
        </>
      }
      control={
        <Switch
          checked={enabled}
          disabled={isUpdating}
          onCheckedChange={(next) => applyChange(next)}
          aria-label={gt("Take over remote services automatically")}
        />
      }
    />
  );
}
