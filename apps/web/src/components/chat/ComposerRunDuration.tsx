import { toServerClock } from "@t3tools/client-runtime/clock";
import type { EnvironmentId } from "@t3tools/contracts";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { useMessages } from "gt-react";
import { memo } from "react";

import { tickTextContent } from "~/lib/tickTextContent";

import type { ComposerRunTiming } from "./composerRunDuration.logic";

/**
 * The latest run's time, in the composer footer where it stays in view however long the thread
 * gets. It ticks through the DOM, so a running turn never re-renders the composer around it.
 */
export const ComposerRunDuration = memo(function ComposerRunDuration(props: {
  environmentId: EnvironmentId;
  timing: ComposerRunTiming;
}) {
  const m = useMessages();
  const { startMs, endMs } = props.timing;
  return (
    <span
      ref={tickTextContent(
        (nowMs) =>
          formatDuration(
            Math.max(0, (endMs ?? toServerClock(props.environmentId, nowMs)) - startMs),
            m,
          ),
        endMs === null,
      )}
      className="shrink-0 truncate text-xs whitespace-nowrap text-muted-foreground/70 tabular-nums"
    />
  );
});
