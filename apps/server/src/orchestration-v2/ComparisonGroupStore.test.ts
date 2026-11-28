import { ComparisonGroupId, ProjectId, ThreadId } from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ComparisonGroupStore from "./ComparisonGroupStore.ts";

const projectId = ProjectId.make("project-comparison");
const leadThreadId = ThreadId.make("thread-lead");
const groupId = ComparisonGroupId.make("comparison:one");

const group = {
  id: groupId,
  leadThreadId,
  projectId,
  prompt: "Add a login form",
  baseRef: "main",
  createdAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
} as const;

const layerDatabase = SqlitePersistence.layerMemory;
const layerStore = ComparisonGroupStore.layer.pipe(Layer.provide(layerDatabase));

const insertMember = (threadId: ThreadId, parentThreadId: ThreadId) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const at = "2026-01-01T00:00:00.000Z";
    yield* sql`
      INSERT INTO orchestration_v2_projection_threads (
        thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
        created_at, updated_at, payload_json
      ) VALUES (
        ${threadId}, ${projectId}, 'Member', 'codex', 'full-access', 'default',
        ${at}, ${at},
        ${JSON.stringify({
          id: threadId,
          lineage: {
            parentThreadId,
            relationshipToParent: "comparison",
            rootThreadId: leadThreadId,
          },
        })}
      )
    `;
  });

it.layer(Layer.mergeAll(NodeServices.layer, layerStore, layerDatabase))(
  "ComparisonGroupStore",
  (it) => {
    it.effect("round-trips a group and resolves it by its lead", () =>
      Effect.gen(function* () {
        const store = yield* ComparisonGroupStore.ComparisonGroupStore;
        yield* store.put(group);
        const byId = yield* store.get(groupId);
        assert.strictEqual(byId?.prompt, "Add a login form");
        assert.strictEqual(byId?.baseRef, "main");
        assert.strictEqual(byId?.leadThreadId, leadThreadId);
        const byLead = yield* store.findByThread(leadThreadId);
        assert.strictEqual(byLead?.id, groupId);
      }),
    );

    it.effect("resolves the group from a member through its lineage", () =>
      Effect.gen(function* () {
        const store = yield* ComparisonGroupStore.ComparisonGroupStore;
        yield* store.put(group);
        yield* insertMember(ThreadId.make("thread-member-a"), leadThreadId);
        const found = yield* store.findByThread(ThreadId.make("thread-member-a"));
        assert.strictEqual(found?.id, groupId);
      }),
    );

    it.effect("does not resolve a thread whose lineage names another parent", () =>
      Effect.gen(function* () {
        const store = yield* ComparisonGroupStore.ComparisonGroupStore;
        yield* store.put(group);
        yield* insertMember(ThreadId.make("thread-member-b"), ThreadId.make("thread-other-lead"));
        assert.strictEqual(yield* store.findByThread(ThreadId.make("thread-member-b")), null);
      }),
    );

    it.effect("answers with no group for a thread in none", () =>
      Effect.gen(function* () {
        const store = yield* ComparisonGroupStore.ComparisonGroupStore;
        yield* store.put(group);
        assert.strictEqual(yield* store.findByThread(ThreadId.make("thread-unrelated")), null);
        assert.strictEqual(yield* store.get(ComparisonGroupId.make("comparison:absent")), null);
      }),
    );

    it.effect("removes a group", () =>
      Effect.gen(function* () {
        const store = yield* ComparisonGroupStore.ComparisonGroupStore;
        yield* store.put(group);
        yield* store.remove(groupId);
        assert.strictEqual(yield* store.get(groupId), null);
      }),
    );

    it.effect("keeps the recorded prompt when a group is written twice", () =>
      Effect.gen(function* () {
        const store = yield* ComparisonGroupStore.ComparisonGroupStore;
        yield* store.put(group);
        yield* store.put({ ...group, prompt: "Add a signup form" });
        const read = yield* store.get(groupId);
        assert.strictEqual(read?.prompt, "Add a signup form");
        assert.strictEqual(read?.leadThreadId, leadThreadId);
      }),
    );
  },
);
