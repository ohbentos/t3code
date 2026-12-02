import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  type TaskFolder,
  TaskFolderError,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ProjectService from "../../../project/ProjectService.ts";
import * as TaskFolders from "../../../workspace/TaskFolders.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as WorktreeMcpService from "../../WorktreeMcpService.ts";
import * as WorktreeHandlers from "./handlers.ts";
import { WorktreeToolkit } from "./tools.ts";

const threadId = ThreadId.make("thread:add-repository");

const taskFolder: TaskFolder = {
  root: "/worktrees/home/feature-0123456789abcdef",
  projectId: ProjectId.make("project:add-repository"),
  projectRoot: "/home/work",
  anchor: "/home",
  projectPath: "/worktrees/home/feature-0123456789abcdef/work",
  projectIsWorktree: false,
  repositories: [
    {
      repositoryPath: "/home/work/api",
      worktreePath: "/worktrees/home/feature-0123456789abcdef/work/api",
      name: "api",
    },
  ],
};

const callTool = (
  addRepository: TaskFolders.TaskFolders["Service"]["addRepository"],
  capabilities: ReadonlyArray<McpInvocationContext.McpCapability> = ["orchestration", "worktree"],
) =>
  Effect.gen(function* () {
    const toolkit = yield* WorktreeToolkit.pipe(
      Effect.provide(McpToolAccess.HandlersLayer.layer(WorktreeHandlers.layer)),
    );
    const results = yield* toolkit
      .handle("t3_worktree_add_repository", { repositoryPath: "/home/.dotfiles" })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.orDie);
    return results.at(-1)!;
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.succeed(McpInvocationContext.McpInvocationContext, {
          environmentId: EnvironmentId.make("environment:add-repository"),
          requestNamespace: "provider-session:add-repository",
          thread: {
            threadId,
            providerSessionId: "provider-session:add-repository",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          client: undefined,
          capabilities: new Set(capabilities),
          issuedAt: 0,
        }),
        McpToolAccessTestkit.liveThreadsLayer,
        Layer.mock(TaskFolders.TaskFolders)({ addRepository }),
        Layer.mock(WorktreeMcpService.WorktreeMcpService)({}),
        Layer.mock(ProjectService.ProjectService)({}),
      ),
    ),
  );

it.effect(
  "t3_worktree_add_repository with a repository adds it to the calling thread, tracked or not, and returns its worktrees",
  () =>
    Effect.gen(function* () {
      const requests: Array<{
        threadId: ThreadId;
        repositoryPath: string;
        allowUntracked: boolean | undefined;
      }> = [];
      const dotfiles = {
        repositoryPath: "/home/.dotfiles",
        worktreePath: "/worktrees/home/feature-0123456789abcdef/.dotfiles",
        name: ".dotfiles",
      };

      const result = yield* callTool((input) =>
        Effect.sync(() => {
          requests.push({
            threadId: input.threadId,
            repositoryPath: input.repositoryPath,
            allowUntracked: input.allowUntracked,
          });
          return { ...taskFolder, repositories: [...taskFolder.repositories, dotfiles] };
        }),
      );

      assert.isFalse(result.isFailure);
      assert.deepEqual(requests, [
        { threadId, repositoryPath: "/home/.dotfiles", allowUntracked: true },
      ]);
      assert.deepEqual(result.result, {
        repositories: [...taskFolder.repositories, dotfiles],
      });
    }),
);

it.effect("t3_worktree_add_repository with a refused repository returns the refusal", () =>
  Effect.gen(function* () {
    const detail =
      ".dotfiles lies outside the folders this thread's worktree was laid out for. Start a new worktree thread to include it.";

    const result = yield* callTool(() =>
      Effect.fail(new TaskFolderError({ operation: "add-repository", detail })),
    );

    assert.isTrue(result.isFailure);
    assert.deepInclude(result.result, { code: "invalid_request", message: detail });
  }),
);

it.effect(
  "t3_worktree_add_repository with a credential lacking the worktree capability adds nothing",
  () =>
    Effect.gen(function* () {
      let calls = 0;

      const result = yield* callTool(
        () =>
          Effect.sync(() => {
            calls += 1;
            return taskFolder;
          }),
        ["orchestration"],
      );

      assert.isTrue(result.isFailure);
      assert.deepInclude(result.result, { code: "capability_denied" });
      assert.strictEqual(calls, 0);
    }),
);
