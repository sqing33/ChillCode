import type { SVGProps } from "react";

// Placeholder Chill Code mark: two rounded "C" strokes.
export function T3Wordmark(props: SVGProps<SVGSVGElement>) {
  return (
    <svg
      {...props}
      viewBox="0 32 128 64"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      stroke="currentColor"
      strokeWidth={13.5}
      strokeLinecap="round"
    >
      <path d="M49.851 78.142A22 22 0 1 1 49.851 49.858" />
      <path d="M111.851 78.142A22 22 0 1 1 111.851 49.858" />
    </svg>
  );
}
