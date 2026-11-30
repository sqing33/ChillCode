import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // The prompt is what a later member is prefilled with, so it outlives the fan-out that wrote it.
  yield* sql`
    CREATE TABLE IF NOT EXISTS comparison_groups (
      id TEXT PRIMARY KEY,
      lead_thread_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      prompt TEXT NOT NULL,
      base_ref TEXT NOT NULL,
      created_at TEXT NOT NULL
    )
  `;
  // A lead and its members resolve to the group by either id.
  yield* sql`
    CREATE INDEX IF NOT EXISTS comparison_groups_lead_thread
    ON comparison_groups (lead_thread_id)
  `;
});
