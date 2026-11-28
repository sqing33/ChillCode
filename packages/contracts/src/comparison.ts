import * as Schema from "effect/Schema";

import { GitRefName, NonNegativeInt, ProjectId, ThreadId } from "./baseSchemas.ts";

/** A comparison group: one empty lead thread and the member threads that ran the same prompt. */
export const ComparisonGroupId = ThreadId.pipe(Schema.brand("ComparisonGroupId"));
export type ComparisonGroupId = typeof ComparisonGroupId.Type;

export const ComparisonGroup = Schema.Struct({
  id: ComparisonGroupId,
  /** The thread the sidebar shows; the members run beside it. */
  leadThreadId: ThreadId,
  projectId: ProjectId,
  /** The prompt the fan-out ran, so a later member can be prefilled with it. */
  prompt: Schema.String,
  /** The ref every worktree of the group was cut from. */
  baseRef: GitRefName,
  createdAt: Schema.DateTimeUtc,
});
export type ComparisonGroup = typeof ComparisonGroup.Type;

/** What the panel shows of one member; read from the shell, never from a transcript. */
export const ComparisonGroupMember = Schema.Struct({
  threadId: ThreadId,
  title: Schema.String,
  status: Schema.String,
  model: Schema.String,
  providerInstanceId: Schema.String,
  worktreePath: Schema.NullOr(Schema.String),
  branch: Schema.NullOr(Schema.String),
  changedFileCount: Schema.optional(NonNegativeInt),
});
export type ComparisonGroupMember = typeof ComparisonGroupMember.Type;

export const ComparisonGetGroupInput = Schema.Struct({
  threadId: ThreadId,
});
export type ComparisonGetGroupInput = typeof ComparisonGetGroupInput.Type;

export const ComparisonGetGroupResult = Schema.Struct({
  group: Schema.NullOr(ComparisonGroup),
  members: Schema.Array(ComparisonGroupMember),
});
export type ComparisonGetGroupResult = typeof ComparisonGetGroupResult.Type;

export class ComparisonGetGroupError extends Schema.TaggedError<ComparisonGetGroupError>()(
  "ComparisonGetGroupError",
  {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export class ComparisonGroupError extends Schema.TaggedError<ComparisonGroupError>()(
  "ComparisonGroupError",
  {
    operation: Schema.Literals(["read", "write", "start", "add-member", "merge"]),
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.detail;
  }
}
