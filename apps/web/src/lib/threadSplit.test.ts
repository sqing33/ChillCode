import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { beforeEach, expect, it } from "vite-plus/test";

import {
  hostRightPanel,
  rightPanelHostRef,
  selectThreadRightPanelState,
  useRightPanelStore,
} from "../rightPanelStore";
import { canSplitThreadBeside, openThreadBeside, threadSplitSide } from "./threadSplit";

const environmentId = EnvironmentId.make("environment:test");
const otherEnvironmentId = EnvironmentId.make("environment:other");
const openRef = scopeThreadRef(environmentId, ThreadId.make("open"));
const besideRef = scopeThreadRef(environmentId, ThreadId.make("beside"));
const elsewhereRef = scopeThreadRef(otherEnvironmentId, ThreadId.make("beside"));

const surfacesOf = (ref: typeof openRef) =>
  selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, ref).surfaces.map(
    (surface) => surface.id,
  );

beforeEach(() => {
  useRightPanelStore.setState(useRightPanelStore.getInitialState());
});

it("opens a thread beside the open one, on the side asked for", () => {
  const navigated: unknown[] = [];
  const open = (side: "left" | "right") =>
    openThreadBeside({
      routeRef: openRef,
      threadRef: besideRef,
      side,
      navigate: (ref) => void navigated.push(ref),
    });

  expect(threadSplitSide(openRef, besideRef)).toBeNull();
  open("right");
  expect(surfacesOf(openRef)).toEqual(["thread:beside"]);
  expect(surfacesOf(besideRef)).toEqual([]);
  expect(navigated).toEqual([]);
  expect(threadSplitSide(openRef, besideRef)).toBe("right");

  open("left");
  expect(surfacesOf(openRef)).toEqual([]);
  expect(surfacesOf(besideRef)).toEqual(["thread:open"]);
  expect(navigated).toEqual([besideRef]);
  expect(threadSplitSide(openRef, besideRef)).toBe("left");

  open("right");
  expect(surfacesOf(openRef)).toEqual(["thread:beside"]);
  expect(surfacesOf(besideRef)).toEqual([]);
  expect(navigated).toEqual([besideRef]);
  expect(threadSplitSide(openRef, besideRef)).toBe("right");
});

it("keeps other tabs of the panel a swap moves the thread out of", () => {
  const store = useRightPanelStore.getState();
  store.open(openRef, "diff");
  store.openThread(openRef, besideRef.threadId);
  openThreadBeside({
    routeRef: openRef,
    threadRef: besideRef,
    side: "left",
    navigate: () => {},
  });
  expect(surfacesOf(openRef)).toEqual(["diff"]);
  expect(surfacesOf(besideRef)).toEqual(["thread:open"]);
});

it("never splits the open thread with itself or with another environment's", () => {
  expect(canSplitThreadBeside(null, besideRef)).toBe(false);
  expect(canSplitThreadBeside(openRef, openRef)).toBe(false);
  expect(canSplitThreadBeside(openRef, elsewhereRef)).toBe(false);
  expect(canSplitThreadBeside(openRef, besideRef)).toBe(true);

  const navigated: unknown[] = [];
  const open = (routeRef: typeof openRef | null, threadRef: typeof besideRef) =>
    openThreadBeside({
      routeRef,
      threadRef,
      side: "right",
      navigate: (ref) => void navigated.push(ref),
    });
  open(null, besideRef);
  open(openRef, openRef);
  open(openRef, elsewhereRef);
  expect(navigated).toEqual([]);
  expect(surfacesOf(openRef)).toEqual([]);
  expect(surfacesOf(elsewhereRef)).toEqual([]);
});

it("stops a thread shown beside its host from routing panel actions there once it opens", () => {
  using _hosted = { [Symbol.dispose]: hostRightPanel(besideRef, openRef) };
  useRightPanelStore.getState().openThread(openRef, besideRef.threadId);
  expect(rightPanelHostRef(besideRef)).toEqual(openRef);

  openThreadBeside({
    routeRef: openRef,
    threadRef: besideRef,
    side: "left",
    navigate: () => {},
  });
  expect(rightPanelHostRef(besideRef)).toEqual(besideRef);
  // A guest's actions would otherwise land in the panel it left, not its own.
  useRightPanelStore.getState().open(besideRef, "diff");
  expect(surfacesOf(openRef)).toEqual([]);
  expect(surfacesOf(besideRef)).toEqual(["thread:open", "diff"]);
});
