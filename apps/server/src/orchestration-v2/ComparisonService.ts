import {
  type ComparisonGroup,
  ComparisonGroupError,
  ComparisonGroupId,
  type ComparisonGroupMember,
  type GitRefName,
  type ModelSelection,
  type OrchestratorMcpFailure,
  type ProjectId,
  type ProviderInteractionMode,
  type RuntimeMode,
  type ThreadId,
  CommandId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ServerConfig from "../config.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ThreadMessageIntake from "./ThreadMessageIntake.ts";
import * as ComparisonGroupStore from "./ComparisonGroupStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ThreadLaunch from "./ThreadLaunchService.ts";

/** One member a caller wants started: its model, and the title to show for it. */
export interface ComparisonMemberRequest {
  readonly modelSelection: ModelSelection;
  readonly title?: string | undefined;
}

export interface StartComparisonInput {
  readonly projectId: ProjectId;
  readonly prompt: string;
  readonly members: ReadonlyArray<ComparisonMemberRequest>;
  readonly baseRef: typeof GitRefName.Type;
  readonly title?: string | undefined;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  readonly createdBy: "user" | "agent";
  readonly creationSource: "web" | "mcp";
  /** Retries reuse it, so a repeated start records nothing new. */
  readonly clientRequestId?: string | undefined;
}

export interface StartComparisonResult {
  readonly groupId: ComparisonGroupId;
  readonly leadThreadId: ThreadId;
  readonly members: ReadonlyArray<{
    readonly threadId: ThreadId;
    readonly title: string;
    readonly model: string;
  }>;
}

export interface AddComparisonMemberInput {
  readonly groupId?: ComparisonGroupId | undefined;
  readonly threadId?: ThreadId | undefined;
  readonly modelSelection: ModelSelection;
  readonly title?: string | undefined;
  readonly runtimeMode?: RuntimeMode | undefined;
  readonly interactionMode?: ProviderInteractionMode | undefined;
  readonly createdBy: "user" | "agent";
  readonly creationSource: "web" | "mcp";
  readonly clientRequestId?: string | undefined;
}

export interface AddComparisonMemberResult {
  readonly groupId: ComparisonGroupId;
  readonly threadId: ThreadId;
  readonly title: string;
  readonly model: string;
}

export interface ComparisonGroupKey {
  readonly groupId?: ComparisonGroupId | undefined;
  readonly threadId?: ThreadId | undefined;
}

export interface ComparisonGroupView {
  readonly group: ComparisonGroup | null;
  readonly members: ReadonlyArray<ComparisonGroupMember>;
}

/**
 * Comparison groups: one empty lead thread that owns the merge, and member threads that each run
 * the same prompt in their own worktree. Members are ordinary threads whose lineage names the
 * lead, never subagents: a fan-out starts from a draft with no run to hang a task on.
 */
export class ComparisonService extends Context.Service<
  ComparisonService,
  {
    readonly startComparison: (
      input: StartComparisonInput,
    ) => Effect.Effect<StartComparisonResult, ComparisonGroupError | OrchestratorMcpFailure>;
    readonly addComparisonMember: (
      input: AddComparisonMemberInput,
    ) => Effect.Effect<AddComparisonMemberResult, ComparisonGroupError | OrchestratorMcpFailure>;
    readonly getComparisonGroup: (
      key: ComparisonGroupKey,
    ) => Effect.Effect<ComparisonGroupView, ComparisonGroupError>;
  }
>()("t3/orchestration-v2/ComparisonService") {}

const DEFAULT_LEAD_TITLE = "Comparison";

const failed = (
  operation: typeof ComparisonGroupError.Type.operation,
  detail: string,
  cause?: unknown,
) => new ComparisonGroupError({ operation, detail, cause });

const make = Effect.gen(function* () {
  const groups = yield* ComparisonGroupStore.ComparisonGroupStore;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const random = yield* SecureRandom.SecureRandom;
  const uuidV4 = () => random.uuidV4().pipe(Effect.orDie);

  // launchThread needs these; take them from the layer context so the service stays self-contained.
  const launchContext = yield* Effect.context<
    | DocumentText.DocumentText
    | FileSystem.FileSystem
    | ServerConfig.ServerConfig
    | ThreadLaunch.ThreadLaunchService
  >();
  const launchThread = Effect.fn("ComparisonService.launchThread")(
    (input: ThreadLaunch.ThreadLaunchInput) =>
      ThreadMessageIntake.launchThread(input).pipe(Effect.provideContext(launchContext)),
  );

  const resolveGroup = Effect.fn("ComparisonService.resolveGroup")(function* (
    key: ComparisonGroupKey,
  ) {
    if (key.groupId !== undefined) return yield* groups.get(key.groupId);
    if (key.threadId !== undefined) return yield* groups.findByThread(key.threadId);
    return null;
  });

  /** Members are the lead's comparison children, read from shells so no transcript loads. */
  const membersOf = Effect.fn("ComparisonService.membersOf")(function* (group: ComparisonGroup) {
    const snapshot = yield* projections
      .getShellSnapshot({ familyOf: group.leadThreadId })
      .pipe(
        Effect.mapError((cause) => failed("read", "Could not read the group's threads.", cause)),
      );
    return snapshot.threads
      .filter(
        (thread) =>
          thread.lineage.relationshipToParent === "comparison" &&
          thread.lineage.parentThreadId === group.leadThreadId &&
          thread.deletedAt === null,
      )
      .map((thread): ComparisonGroupMember => ({
        threadId: thread.id,
        title: thread.title,
        status: thread.status,
        model: thread.modelSelection.model,
        providerInstanceId: thread.providerInstanceId,
        worktreePath: thread.worktreePath,
        branch: thread.branch,
      }));
  });

  const memberTitle = (leadTitle: string, model: string) => `${leadTitle} · ${model}`;

  const startComparison: ComparisonService["Service"]["startComparison"] = Effect.fn(
    "ComparisonService.startComparison",
  )(function* (input) {
    if (input.members.length === 0) {
      return yield* failed("start", "A comparison group needs at least one member.");
    }
    const project = yield* projects
      .get(input.projectId)
      .pipe(Effect.mapError((cause) => failed("start", "Could not read the project.", cause)));
    if (Option.isNone(project)) {
      return yield* failed("start", "Project not found.");
    }

    const groupId = ComparisonGroupId.make(
      `comparison:${input.clientRequestId ?? (yield* uuidV4())}`,
    );
    const leadTitle = input.title ?? DEFAULT_LEAD_TITLE;

    // The lead is an ordinary thread with no initial message: it never starts a run, and its
    // own worktree is where a later merge lands.
    const lead = yield* launchThread({
      commandId: CommandId.make(`${groupId}:lead`),
      projectId: input.projectId,
      title: leadTitle,
      titleRenamed: true,
      modelSelection: input.members[0]!.modelSelection,
      runtimeMode: input.runtimeMode,
      interactionMode: input.interactionMode,
      workspaceStrategy: { type: "worktree", baseRef: input.baseRef },
      createdBy: input.createdBy,
      creationSource: input.creationSource,
    }).pipe(
      Effect.mapError((cause) =>
        failed("start", `Could not create the lead thread: ${cause.message}`, cause),
      ),
    );

    yield* groups
      .put({
        id: groupId,
        leadThreadId: lead.threadId,
        projectId: input.projectId,
        prompt: input.prompt,
        baseRef: input.baseRef,
        createdAt: yield* DateTime.now,
      })
      .pipe(Effect.mapError((cause) => failed("start", "Could not record the group.", cause)));

    const members = yield* Effect.forEach(
      input.members,
      (member, index) =>
        Effect.gen(function* () {
          const launched = yield* launchThread({
            commandId: CommandId.make(`${groupId}:member:${index}`),
            projectId: input.projectId,
            title: member.title ?? memberTitle(leadTitle, member.modelSelection.model),
            titleRenamed: true,
            modelSelection: member.modelSelection,
            runtimeMode: input.runtimeMode,
            interactionMode: input.interactionMode,
            workspaceStrategy: { type: "worktree", baseRef: input.baseRef },
            comparisonGroupId: groupId,
            initialMessage: {
              text: input.prompt,
              attachments: [],
            },
            createdBy: input.createdBy,
            creationSource: input.creationSource,
          }).pipe(
            Effect.mapError((cause) =>
              failed("start", `Could not start a member thread: ${cause.message}`, cause),
            ),
          );
          return {
            threadId: launched.threadId,
            title: member.title ?? memberTitle(leadTitle, member.modelSelection.model),
            model: member.modelSelection.model,
          };
        }),
      { concurrency: 1 },
    );

    return { groupId, leadThreadId: lead.threadId, members };
  });

  const addComparisonMember: ComparisonService["Service"]["addComparisonMember"] = Effect.fn(
    "ComparisonService.addComparisonMember",
  )(function* (input) {
    const group = yield* resolveGroup(input);
    if (group === null) {
      return yield* failed(
        "add-member",
        "No comparison group matches. Pass its groupId, or a member or lead threadId.",
      );
    }
    const launched = yield* launchThread({
      commandId: CommandId.make(`${group.id}:member:${input.clientRequestId ?? (yield* uuidV4())}`),
      projectId: group.projectId,
      title: input.title ?? `${group.baseRef} · ${input.modelSelection.model}`,
      titleRenamed: true,
      modelSelection: input.modelSelection,
      runtimeMode: input.runtimeMode ?? "full-access",
      interactionMode: input.interactionMode ?? "default",
      workspaceStrategy: { type: "worktree", baseRef: group.baseRef },
      comparisonGroupId: group.id,
      initialMessage: { text: group.prompt, attachments: [] },
      createdBy: input.createdBy,
      creationSource: input.creationSource,
    }).pipe(
      Effect.mapError((cause) =>
        failed("add-member", `Could not start the member thread: ${cause.message}`, cause),
      ),
    );
    return {
      groupId: group.id,
      threadId: launched.threadId,
      title: input.title ?? `${group.baseRef} · ${input.modelSelection.model}`,
      model: input.modelSelection.model,
    };
  });

  const getComparisonGroup: ComparisonService["Service"]["getComparisonGroup"] = Effect.fn(
    "ComparisonService.getComparisonGroup",
  )(function* (key) {
    const group = yield* resolveGroup(key);
    return group === null
      ? { group: null, members: [] }
      : { group, members: yield* membersOf(group) };
  });

  return ComparisonService.of({ startComparison, addComparisonMember, getComparisonGroup });
});

export const layer = Layer.effect(ComparisonService, make);
