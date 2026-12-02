import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as Scope from "effect/Scope";

import * as ServerConfig from "../config.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as TaskFolders from "./TaskFolders.ts";
import * as TaskFolderStore from "./TaskFolderStore.ts";
import {
  layerTaskFoldersWithGit,
  taskFoldersTestProjectId as projectId,
  type TaskFoldersTestState,
} from "./TaskFolders.testkit.ts";

const threadId = ThreadId.make("thread:task-folders-untracked");

const layerFor = (state: TaskFoldersTestState) =>
  layerTaskFoldersWithGit(state).pipe(
    Layer.provideMerge(
      GitVcsDriver.layer.pipe(
        Layer.provideMerge(
          ServerConfig.layerTest(process.cwd(), { prefix: "t3-task-folders-untracked-" }),
        ),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  );

const withState = <A, E>(
  test: (
    state: TaskFoldersTestState,
  ) => Effect.Effect<A, E, Layer.Success<ReturnType<typeof layerFor>> | Scope.Scope>,
) => {
  const state: TaskFoldersTestState = { workspaceRoot: "/unset", trackedFolders: [], thread: null };
  return test(state).pipe(Effect.provide(layerFor(state)), Effect.scoped);
};

const fixture = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const temporary = Effect.flatMap(
    fileSystem.makeTempDirectoryScoped({ prefix: "t3-task-folders-untracked-" }),
    fileSystem.realPath,
  );
  const run = (cwd: string, ...args: ReadonlyArray<string>) =>
    git
      .execute({ operation: "task-folders-untracked-test", cwd, args })
      .pipe(Effect.map((result) => result.stdout.trim()));
  const repository = Effect.fnUntraced(function* (folder: string) {
    yield* fileSystem.makeDirectory(folder, { recursive: true });
    yield* run(folder, "init", "-b", "main");
    yield* run(folder, "config", "user.email", "task-folders@example.test");
    yield* run(folder, "config", "user.name", "Task folders");
    yield* fileSystem.writeFileString(path.join(folder, "README.md"), "readme\n");
    yield* run(folder, "add", ".");
    yield* run(folder, "commit", "-m", "initial");
    return folder;
  });
  return { fileSystem, path, temporary, run, repository };
});

/**
 * A plain project folder `shop` with a tracked repository beside it, so the thread's folder
 * covers their shared parent, and a thread on `feature` that checked out only that repository.
 */
const threadWithOneRepository = Effect.fnUntraced(function* (
  state: TaskFoldersTestState,
  modes?: Pick<OrchestrationV2ThreadShell, "runtimeMode" | "interactionMode">,
) {
  const { fileSystem, path, temporary, run, repository } = yield* fixture;
  const tmp = yield* temporary;
  const shop = path.join(tmp, "shop");
  yield* fileSystem.makeDirectory(shop, { recursive: true });
  const api = yield* repository(path.join(tmp, "repos", "api"));
  state.workspaceRoot = shop;
  state.trackedFolders = [{ path: api, name: "api" }];
  const taskFolders = yield* TaskFolders.TaskFolders;
  const plan = yield* taskFolders.plan({ projectId, repositories: [{ path: api }] });
  const { taskFolder } = yield* taskFolders.create({
    plan: plan!,
    branch: "feature",
    projectStart: { refName: "main", baseRefName: "main" },
    startFromOrigin: false,
    projectCommands: "permitted",
  });
  state.thread = { ...modes, worktreePath: taskFolder.projectPath, branch: "feature" };
  return { tmp, taskFolder, taskFolders, path, temporary, run, repository, fileSystem };
});

it.live(
  "addRepository with an untracked repository and allowUntracked checks it out on the thread's branch",
  () =>
    withState((state) =>
      Effect.gen(function* () {
        const { tmp, taskFolder, taskFolders, path, run, repository } =
          yield* threadWithOneRepository(state);
        const dotfiles = yield* repository(path.join(tmp, "repos", "dotfiles"));

        const refused = yield* taskFolders
          .addRepository({ threadId, repositoryPath: dotfiles })
          .pipe(Effect.flip);
        assert.include(refused.detail, "is not a tracked folder of the project");

        const updated = yield* taskFolders.addRepository({
          threadId,
          repositoryPath: dotfiles,
          allowUntracked: true,
        });
        const worktreePath = path.join(taskFolder.root, "repos", "dotfiles");
        assert.deepInclude(updated.repositories, {
          repositoryPath: dotfiles,
          worktreePath,
          name: "dotfiles",
        });
        assert.equal(yield* run(worktreePath, "symbolic-ref", "--short", "HEAD"), "feature");
        assert.deepEqual(
          (yield* taskFolders.find(taskFolder.root))?.repositories.map(
            (entry) => entry.repositoryPath,
          ),
          [path.join(tmp, "repos", "api"), dotfiles],
        );
      }),
    ),
);

it.live.each([
  { requestedBy: "agent", runtimeMode: "auto", runsHook: false },
  { requestedBy: "agent", runtimeMode: "full-access", runsHook: true },
  { requestedBy: "user", runtimeMode: "auto", runsHook: true },
] as const)(
  "addRepository with $runtimeMode access for the $requestedBy checks out the branch (post-checkout: $runsHook)",
  ({ requestedBy, runtimeMode, runsHook }) =>
    withState((state) =>
      Effect.gen(function* () {
        const { tmp, taskFolder, taskFolders, path, run, repository, fileSystem } =
          yield* threadWithOneRepository(state, { runtimeMode, interactionMode: "default" });
        const web = yield* repository(path.join(tmp, "repos", "web"));
        yield* fileSystem.writeFileString(
          path.join(web, ".git", "hooks", "post-checkout"),
          "#!/bin/sh\ntouch hook-ran\n",
          { mode: 0o755 },
        );

        yield* taskFolders.addRepository({
          threadId,
          repositoryPath: web,
          allowUntracked: true,
          requestedBy,
        });

        const checkout = path.join(taskFolder.root, "repos", "web");
        assert.equal(yield* run(checkout, "branch", "--show-current"), "feature");
        assert.equal(yield* fileSystem.exists(path.join(checkout, "hook-ran")), runsHook);
      }),
    ),
);

it.live(
  "addRepository with allowUntracked and a repository outside the thread's folders refuses it",
  () =>
    withState((state) =>
      Effect.gen(function* () {
        const { taskFolders, path, temporary, repository } = yield* threadWithOneRepository(state);
        const elsewhere = yield* repository(path.join(yield* temporary, "elsewhere"));

        const refused = yield* taskFolders
          .addRepository({ threadId, repositoryPath: elsewhere, allowUntracked: true })
          .pipe(Effect.flip);

        assert.include(
          refused.detail,
          "lies outside the folders this thread's worktree was laid out for",
        );
      }),
    ),
);

it.live("createPullRequestWorktree with a busy branch removes only the failed task folder", () =>
  withState((state) =>
    Effect.gen(function* () {
      const { path, temporary, repository, run, fileSystem } = yield* fixture;
      const api = yield* repository(path.join(yield* temporary, "work", "api"));
      state.workspaceRoot = api;
      yield* run(api, "branch", "feature");
      const folders = yield* TaskFolders.TaskFolders;
      const input = { cwd: api, refName: "feature", path: null };
      const first = yield* folders.createPullRequestWorktree(input, {}, "main");
      yield* folders.createPullRequestWorktree(input, {}, "main").pipe(Effect.flip);
      const root = path.dirname(first.worktree.path);
      const store = yield* TaskFolderStore.TaskFolderStore;
      assert.deepEqual(
        (yield* store.list).map((folder) => folder.root),
        [root],
      );
      assert.deepEqual(yield* fileSystem.readDirectory(path.dirname(root)), [path.basename(root)]);
      assert.equal(yield* run(first.worktree.path, "branch", "--show-current"), "feature");
    }),
  ),
);

it.live(
  "addRepository with a repository project that tracks no folders attaches a sibling repository",
  () =>
    withState((state) =>
      Effect.gen(function* () {
        const { fileSystem, path, temporary, run, repository } = yield* fixture;
        const tmp = yield* temporary;
        const api = yield* repository(path.join(tmp, "work", "api"));
        const web = yield* repository(path.join(tmp, "work", "web"));
        state.workspaceRoot = api;
        const taskFolders = yield* TaskFolders.TaskFolders;
        const plan = yield* taskFolders.plan({ projectId });
        assert.isNotNull(plan);
        const { taskFolder } = yield* taskFolders.create({
          plan: plan!,
          branch: "feature",
          projectStart: { refName: "main", baseRefName: "main" },
          startFromOrigin: false,
          projectCommands: "permitted",
        });
        state.thread = { worktreePath: taskFolder.projectPath, branch: "feature" };

        const updated = yield* taskFolders.addRepository({
          threadId,
          repositoryPath: web,
          allowUntracked: true,
        });

        assert.equal(taskFolder.projectPath, path.join(taskFolder.root, "api"));
        const worktreePath = path.join(taskFolder.root, "web");
        assert.deepInclude(updated.repositories, {
          repositoryPath: web,
          worktreePath,
          name: "web",
        });
        assert.equal(yield* run(worktreePath, "symbolic-ref", "--short", "HEAD"), "feature");

        const removal = yield* taskFolders.remove({
          root: taskFolder.root,
          force: false,
          forget: true,
          projectCommands: "permitted",
        });
        assert.deepEqual(removal.kept, []);
        assert.isFalse(yield* fileSystem.exists(taskFolder.root));
        assert.isNull(yield* taskFolders.find(taskFolder.root));
        for (const original of [api, web]) {
          assert.equal(
            yield* run(original, "worktree", "list", "--porcelain").pipe(
              Effect.map(
                (list) => list.split("\n").filter((line) => line.startsWith("worktree ")).length,
              ),
            ),
            1,
          );
        }
      }),
    ),
);
