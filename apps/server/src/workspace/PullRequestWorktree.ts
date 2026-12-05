import { GitCommandError } from "@t3tools/contracts/git";
import type { TaskFolder, TaskFolderError } from "@t3tools/contracts/workspaceFolders";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as TaskFolderStore from "./TaskFolderStore.ts";
import type { TaskFolderPlan, TaskFolders } from "./TaskFolders.ts";

export const make = Effect.fn("TaskFolders.makePullRequestWorktree")(function* (
  plan: TaskFolders["Service"]["plan"],
  allocateFolder: (
    plan: TaskFolderPlan,
    branch: string,
    baseBranch: string,
  ) => Effect.Effect<TaskFolder, TaskFolderError>,
  rollback: (folder: TaskFolder) => Effect.Effect<void>,
) {
  const projects = yield* ProjectStore.ProjectStoreV2;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const store = yield* TaskFolderStore.TaskFolderStore;

  const checkout: TaskFolders["Service"]["createPullRequestWorktree"] = Effect.fn(
    "TaskFolders.createPullRequestWorktree",
  )(function* (input, options, baseBranch) {
    const failure = (cause: unknown) =>
      new GitCommandError({
        operation: "TaskFolders.createPullRequestWorktree",
        command: "git worktree add",
        cwd: input.cwd,
        detail: "Could not prepare the pull request's task folder.",
        cause,
      });
    const project = yield* projects
      .findActiveByWorkspaceRoot(input.cwd)
      .pipe(Effect.mapError(failure));
    if (Option.isNone(project)) return yield* git.createWorktree(input, options);
    // GitManager already owns the PR branch and refreshes it before submodule checkout.
    const layout = yield* plan({ projectId: project.value.projectId, repositories: [] }).pipe(
      Effect.mapError(failure),
    );
    if (!layout?.projectIsRepository || layout.laysOutFolder) {
      return yield* git.createWorktree(input, options);
    }
    const folder = yield* allocateFolder(layout, input.refName, baseBranch).pipe(
      Effect.mapError(failure),
    );
    return yield* store.put(folder).pipe(
      Effect.mapError(failure),
      Effect.andThen(git.createWorktree({ ...input, path: folder.projectPath }, options)),
      Effect.onError(() => rollback(folder)),
    );
  });
  return checkout;
});
