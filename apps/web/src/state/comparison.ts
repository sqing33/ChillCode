import { requestGuarded } from "@t3tools/client-runtime/rpc";
import { createEnvironmentQueryAtomFamily } from "@t3tools/client-runtime/state/runtime";
import {
  presentThreadShell,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import {
  EnvironmentId,
  ThreadId,
  WS_METHODS,
  type ComparisonGetGroupInput,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { environmentThreadShells } from "./threads";

/**
 * The comparison group a thread belongs to. The read answers with member shells only, so the
 * panel never subscribes to a member's transcript.
 *
 * The method is a guarded read, so it goes through `requestGuarded` rather than the plain
 * request the query family uses.
 */
export const comparisonGroup = createEnvironmentQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:comparison:get-group",
  execute: (input: ComparisonGetGroupInput) => requestGuarded(WS_METHODS.comparisonGetGroup, input),
  staleTimeMs: 5_000,
  idleTtlMs: 60_000,
});

const EMPTY_MEMBER_SHELLS: ReadonlyMap<ThreadId, EnvironmentThreadShell> = new Map();

const decodeMemberShellKey = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Tuple([EnvironmentId, Schema.Array(ThreadId)])),
);

/**
 * The member shells of a comparison group, read from the environment's thread snapshot in one
 * pass. Only shells are read, never a member's transcript, so a group of any size costs one
 * subscription.
 */
export const comparisonMemberShells = Atom.family((key: string) => {
  const decoded = decodeMemberShellKey(key);
  if (Option.isNone(decoded)) {
    return Atom.make<ReadonlyMap<ThreadId, EnvironmentThreadShell>>(() => EMPTY_MEMBER_SHELLS).pipe(
      Atom.withLabel(`web-comparison-member-shells:${key}`),
    );
  }
  const [environmentId, threadIds] = decoded.value;
  return Atom.make((get): ReadonlyMap<ThreadId, EnvironmentThreadShell> => {
    if (threadIds.length === 0) return EMPTY_MEMBER_SHELLS;
    const wanted = new Set(threadIds);
    const shells = new Map<ThreadId, EnvironmentThreadShell>();
    const threads = get(environmentThreadShells.environmentThreadsAtom(environmentId));
    for (const thread of threads) {
      if (!wanted.has(thread.id)) continue;
      shells.set(thread.id, presentThreadShell(environmentId, thread));
    }
    return shells;
  }).pipe(Atom.withLabel(`web-comparison-member-shells:${key}`));
});
