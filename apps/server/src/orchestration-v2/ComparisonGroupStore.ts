import {
  type ComparisonGroup,
  ComparisonGroupId,
  ComparisonGroupError,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";

/**
 * Comparison groups, read apart from orchestration so the panel that shows one needs no Git.
 * Members are found through their own lineage, so a group record holds only what a member
 * cannot: the prompt the fan-out ran.
 */
export class ComparisonGroupStore extends Context.Service<
  ComparisonGroupStore,
  {
    readonly get: (
      id: ComparisonGroupId,
    ) => Effect.Effect<ComparisonGroup | null, ComparisonGroupError>;
    /** The group this thread leads, or is a member of. */
    readonly findByThread: (
      threadId: ThreadId,
    ) => Effect.Effect<ComparisonGroup | null, ComparisonGroupError>;
    readonly put: (group: ComparisonGroup) => Effect.Effect<void, ComparisonGroupError>;
    readonly remove: (id: ComparisonGroupId) => Effect.Effect<void, ComparisonGroupError>;
  }
>()("t3/orchestration-v2/ComparisonGroupStore") {}

const ComparisonGroupRow = Schema.Struct({
  id: ComparisonGroupId,
  leadThreadId: Schema.String,
  projectId: Schema.String,
  prompt: Schema.String,
  baseRef: Schema.String,
  createdAt: Schema.String,
});

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const failed = (cause: unknown) =>
    new ComparisonGroupError({
      operation: "read",
      detail: "Could not read comparison groups.",
      cause,
    });

  const selectColumns = sql`
    id,
    lead_thread_id AS "leadThreadId",
    project_id AS "projectId",
    prompt,
    base_ref AS "baseRef",
    created_at AS "createdAt"
  `;

  const findRow = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: ComparisonGroupRow,
    execute: (id) => sql`SELECT ${selectColumns} FROM comparison_groups WHERE id = ${id}`,
  });

  const findByLeadRow = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: ComparisonGroupRow,
    execute: (leadThreadId) =>
      sql`SELECT ${selectColumns} FROM comparison_groups WHERE lead_thread_id = ${leadThreadId}`,
  });

  const toGroup = (row: typeof ComparisonGroupRow.Type): ComparisonGroup => ({
    id: row.id,
    leadThreadId: row.leadThreadId as ThreadId,
    projectId: row.projectId as ProjectId,
    prompt: row.prompt,
    baseRef: row.baseRef as ComparisonGroup["baseRef"],
    createdAt: DateTime.makeUnsafe(row.createdAt),
  });

  const get: ComparisonGroupStore["Service"]["get"] = Effect.fn("ComparisonGroupStore.get")(
    function* (id) {
      const row = yield* findRow(id).pipe(Effect.mapError(failed));
      return Option.isNone(row) ? null : toGroup(row.value);
    },
  );

  const findByThread: ComparisonGroupStore["Service"]["findByThread"] = Effect.fn(
    "ComparisonGroupStore.findByThread",
  )(function* (threadId) {
    // A member resolves through its lead, so one lookup by lead covers both roles.
    const row = yield* findByLeadRow(threadId).pipe(Effect.mapError(failed));
    if (!Option.isNone(row)) return toGroup(row.value);
    const members = yield* sql<{ readonly id: string }>`
      SELECT g.id
      FROM comparison_groups g
      JOIN orchestration_v2_projection_threads t
        ON json_extract(t.payload_json, '$.lineage.parentThreadId') = g.lead_thread_id
      WHERE t.thread_id = ${threadId}
        AND json_extract(t.payload_json, '$.lineage.relationshipToParent') = 'comparison'
      LIMIT 1
    `.pipe(Effect.mapError(failed));
    const id = members[0]?.id;
    return id === undefined ? null : yield* get(ComparisonGroupId.make(id));
  });

  const put: ComparisonGroupStore["Service"]["put"] = Effect.fn("ComparisonGroupStore.put")(
    function* (group) {
      yield* sql`
        INSERT INTO comparison_groups (
          id, lead_thread_id, project_id, prompt, base_ref, created_at
        ) VALUES (
          ${group.id}, ${group.leadThreadId}, ${group.projectId},
          ${group.prompt}, ${group.baseRef}, ${DateTime.formatIso(group.createdAt)}
        )
        ON CONFLICT (id) DO UPDATE SET
          lead_thread_id = excluded.lead_thread_id,
          project_id = excluded.project_id,
          prompt = excluded.prompt,
          base_ref = excluded.base_ref
      `;
    },
    Effect.mapError(failed),
  );

  return ComparisonGroupStore.of({
    get,
    findByThread,
    put,
    remove: Effect.fn("ComparisonGroupStore.remove")(function* (id) {
      yield* sql`DELETE FROM comparison_groups WHERE id = ${id}`.pipe(Effect.mapError(failed));
    }),
  });
});

export const layer = Layer.effect(ComparisonGroupStore, make);
