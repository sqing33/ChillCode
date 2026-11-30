import type { ReasoningTranslationDisplay } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { useState, type ReactNode } from "react";

import { InlineButton } from "../components/ui/button";
import type { ReasoningTranslationStatus } from "./useReasoningTranslation";

interface ReasoningTranslationViewProps {
  readonly original: string;
  readonly translated: string;
  readonly status: ReasoningTranslationStatus;
  readonly display: ReasoningTranslationDisplay;
  readonly onToggleOriginal?: ((showOriginal: boolean) => void) | undefined;
  /** Renders one side's markdown with the block's own ChatMarkdown settings. */
  readonly render: (text: string) => ReactNode;
}

/** Falls back to the original until a translation exists, so a block is never blank. */
export function ReasoningTranslationView({
  original,
  translated,
  status,
  display,
  onToggleOriginal,
  render,
}: ReasoningTranslationViewProps) {
  const gt = useGT();
  const [showOriginal, setShowOriginal] = useState(false);
  const hasTranslation = translated.trim().length > 0;

  if (!hasTranslation) {
    return (
      <div>
        {render(original)}
        {status === "failed" ? (
          <p className="mt-1 text-xs text-secondary-label">
            <T>Translation failed. Showing the original.</T>
          </p>
        ) : null}
      </div>
    );
  }

  if (display === "replace") {
    return <div>{render(translated)}</div>;
  }

  if (display === "below") {
    return (
      <div className="flex flex-col gap-2">
        <div>{render(translated)}</div>
        <div className="text-secondary-label">{render(original)}</div>
      </div>
    );
  }

  if (display === "sideBySide") {
    return (
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
        <div className="min-w-0">{render(translated)}</div>
        <div className="min-w-0 text-secondary-label">{render(original)}</div>
      </div>
    );
  }

  const toggle = () => {
    const next = !showOriginal;
    setShowOriginal(next);
    onToggleOriginal?.(next);
  };

  return (
    <div>
      <div>{showOriginal ? render(original) : render(translated)}</div>
      <div className="mt-1 text-xs">
        <InlineButton
          tone="muted"
          onClick={toggle}
          aria-label={showOriginal ? gt("Show translation") : gt("Show original")}
        >
          {showOriginal ? <T>Show translation</T> : <T>Show original</T>}
        </InlineButton>
      </div>
    </div>
  );
}
