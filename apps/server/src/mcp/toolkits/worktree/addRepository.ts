import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { TaskFolderRepository } from "@t3tools/contracts/workspaceFolders";
import { WorktreeMcpFailure } from "@t3tools/contracts/worktreeMcp";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as TaskFolders from "../../../workspace/TaskFolders.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";

const WorktreeAddRepositoryInput = Schema.Struct({
  repositoryPath: TrimmedNonEmptyString.annotate({
    description: "Absolute path of the repository's own checkout.",
  }),
});

export const WorktreeAddRepositoryTool = Tool.make("t3_worktree_add_repository", {
  description:
    "Add a worktree of a Git repository to THIS multi-folder worktree thread, on the thread's branch, inside its thread folder. The project need not track the repository, but it must lie inside the folders the thread was laid out for; otherwise start a new worktree thread. Returns every repository worktree of the thread; run the new repository's commands in its `worktreePath`.",
  parameters: WorktreeAddRepositoryInput,
  success: Schema.Struct({ repositories: Schema.Array(TaskFolderRepository) }),
  failure: Schema.Union([WorktreeMcpFailure, OrchestratorMcpFailure]),
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    TaskFolders.TaskFolders,
  ],
})
  .annotate(Tool.Title, "Add a repository to the thread's worktree")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const addRepository = McpToolAccess.actsAsCaller(
  ({ repositoryPath }: typeof WorktreeAddRepositoryInput.Type) =>
    Effect.gen(function* () {
      const context = yield* McpInvocationContext.McpInvocationContext;
      if (!context.capabilities.has("worktree"))
        return yield* new WorktreeMcpFailure({
          code: "capability_denied",
          message: "This MCP credential does not grant worktree capabilities.",
        });
      const scope = yield* McpInvocationContext.requireThreadScope(
        context,
        "Adding a repository to the thread's worktree",
      );
      const taskFolders = yield* TaskFolders.TaskFolders;
      const taskFolder = yield* taskFolders
        .addRepository({
          threadId: scope.thread.threadId,
          repositoryPath,
          allowUntracked: true,
          requestedBy: "agent",
        })
        .pipe(
          Effect.mapError(
            (error) =>
              new WorktreeMcpFailure({
                code: error.cause === undefined ? "invalid_request" : "operation_failed",
                message: error.message,
              }),
          ),
        );
      return { repositories: taskFolder.repositories };
    }),
);
