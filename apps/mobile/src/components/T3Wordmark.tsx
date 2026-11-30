import type { ColorValue } from "react-native";
import Svg, { Path } from "react-native-svg";
import { withUniwind } from "uniwind";

const ThemedPath = withUniwind(Path);

// Placeholder Chill Code mark: two rounded "C" strokes.
export function T3Wordmark(props: {
  readonly height: number;
  readonly color?: ColorValue;
  readonly colorClassName?: string;
}) {
  const aspectRatio = 128 / 67;
  return (
    <Svg
      accessibilityLabel="Chill Code"
      height={props.height}
      width={props.height * aspectRatio}
      viewBox="0 5 128 67"
      fill="none"
    >
      <ThemedPath
        d="M49.851 52.642A22 22 0 1 1 49.851 24.358"
        color={props.color}
        colorClassName={props.colorClassName}
        stroke="currentColor"
        strokeWidth={13.5}
        strokeLinecap="round"
        fill="none"
      />
      <ThemedPath
        d="M111.851 52.642A22 22 0 1 1 111.851 24.358"
        color={props.color}
        colorClassName={props.colorClassName}
        stroke="currentColor"
        strokeWidth={13.5}
        strokeLinecap="round"
        fill="none"
      />
    </Svg>
  );
}
