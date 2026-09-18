#!/usr/bin/env node
// oxlint-disable-next-line effecttsgo/node-builtin-import -- NodeHttpServer.layer takes a node:http server factory.
import * as NodeHttp from "node:http";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { updateFeedFileName } from "@t3tools/shared/cliRelease";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { fromYaml } from "@t3tools/shared/schemaYaml";
import { compareSemverVersions } from "@t3tools/shared/semver";
import { readTailscaleStatus } from "@t3tools/tailscale";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Hex from "effect/encoding/Hex";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpStaticServer from "effect/http/HttpStaticServer";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import desktop from "../apps/desktop/package.json" with { type: "json" };

const PORT = 3779;
const HOST = "nix.internal";
const FEED = `http://${HOST}:${PORT}/`;
const MANIFEST = updateFeedFileName("latest", "darwin", "arm64");
const APP = `${desktop.productName}.app`;
const archiveName = (version: string) => `T3-Code-${version}-arm64.zip`;
const encodeUpdaterConfig = Schema.encodeEffect(fromYaml(Schema.Unknown));
const encodePackage = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const readManifest = Schema.decodeEffect(
  fromYaml(
    Schema.Struct({
      version: Schema.String.check(Schema.isPattern(/^\d+\.\d+\.\d+$/)),
      files: Schema.Tuple([
        Schema.Struct({
          url: Schema.String,
          size: Schema.Int,
          sha512: Schema.Uint8ArrayFromBase64,
        }),
      ]),
    }),
  ),
);

class DeploymentError extends Schema.TaggedError<DeploymentError>()("DeploymentError", {
  message: Schema.String,
}) {}

const run = Effect.fn("deployDesktop.run")(function* (
  cwd: string,
  command: string,
  args: string[],
  env: Record<string, string>,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const code = yield* spawner.exitCode(
    ChildProcess.make(command, args, {
      cwd,
      env,
      extendEnv: true,
      stdout: "inherit",
      stderr: "inherit",
    }),
  );
  if (code !== 0)
    return yield* new DeploymentError({ message: `${command} exited with code ${code}.` });
});

// T3 compares only the three numeric version components on the stable track.
function buildVersion(now: DateTime.Utc) {
  const { year, month, day, hour, minute, second } = DateTime.toPartsUtc(now);
  return `${year}.${month * 100 + day}.${hour * 10000 + minute * 100 + second}`;
}

const readRelease = Effect.fn("deployDesktop.readRelease")(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const manifest = yield* fs.readFileString(path.join(directory, MANIFEST));
  const {
    version,
    files: [zip],
  } = yield* readManifest(manifest);
  const archive = archiveName(version);
  const file = yield* fs.lstat(path.join(directory, archive));
  const map = yield* fs.lstat(path.join(directory, `${archive}.blockmap`));
  if (
    zip.url !== archive ||
    zip.sha512.length !== 64 ||
    file.type !== "File" ||
    Number(file.size) !== zip.size ||
    map.type !== "File" ||
    map.size === 0n
  ) {
    return yield* new DeploymentError({
      message: `Incomplete update for ${version}. Rebuild before serving.`,
    });
  }
  return { archive, manifest, version, sha512: Hex.encode(zip.sha512) };
});

const build = Effect.fn("deployDesktop.build")(function* (root: string, output: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const stage = yield* fs.makeTempDirectoryScoped({ directory: output, prefix: ".build-" });
  const version = buildVersion(yield* DateTime.now);
  const publish = { provider: "generic", url: FEED, useMultipleRangeRequest: false };
  yield* Console.log(`Building ${version} for ${FEED}`);
  yield* fs.writeFileString(
    path.join(stage, "app-update.yml"),
    yield* encodeUpdaterConfig({
      ...publish,
      updaterCacheDirName: "t3code-fork-updater",
    }),
  );
  yield* run(root, "./build.sh", [], {
    T3CODE_FORK_UPDATE_DIR: stage,
    T3CODE_DESKTOP_VERSION: version,
    T3CODE_DESKTOP_SIGNED: "false",
    T3CODE_DESKTOP_SKIP_BUILD: "false",
  });
  const archive = archiveName(version);
  yield* fs.writeFileString(
    path.join(stage, "package.json"),
    yield* encodePackage({
      name: "t3code",
      description: "T3 Code",
      author: "T3 Tools",
      productName: desktop.productName,
      version,
      build: { electronVersion: desktop.dependencies.electron, artifactName: archive, publish },
    }),
  );
  yield* run(
    root,
    path.join(root, "node_modules/.bin/vp"),
    [
      "exec",
      "--filter",
      "@t3tools/desktop",
      "--",
      "electron-builder",
      "--projectDir",
      stage,
      "--prepackaged",
      path.join(stage, "mac-arm64", APP),
      "--mac",
      "zip",
      "--arm64",
      "--publish",
      "never",
    ],
    { TZ: "UTC" },
  );

  const dist = path.join(stage, "dist");
  const release = yield* readRelease(dist);
  const current = path.join(output, MANIFEST);
  const previous = (yield* fs.exists(current))
    ? yield* readManifest(yield* fs.readFileString(current))
    : undefined;
  if (
    release.version !== version ||
    (previous && compareSemverVersions(version, previous.version) <= 0)
  ) {
    return yield* new DeploymentError({
      message: "Expected a newer build. Check the clock on this Mac.",
    });
  }
  // Publish the manifest last so an interrupted build never offers a partial archive.
  for (const name of [archive, `${archive}.blockmap`, MANIFEST]) {
    yield* fs.rename(path.join(dist, name), path.join(output, name));
  }
  for (const { name, type } of yield* fs.readDirectoryEntries(output)) {
    if (
      type === "File" &&
      /^T3-Code-\d+\.\d+\.\d+-arm64\.zip(?:\.blockmap)?$/.test(name) &&
      name !== archive &&
      name !== `${archive}.blockmap`
    ) {
      yield* fs.remove(path.join(output, name));
    }
  }
  return release;
}, Effect.scoped);

type Release = Effect.Success<ReturnType<typeof readRelease>>;

const snapshot = Effect.fn("deployDesktop.snapshot")(function* (
  output: string,
  { archive, manifest }: Release,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // Pin the offered build for the whole rollout, even if a new build finishes meanwhile.
  const root = yield* fs.makeTempDirectoryScoped({ directory: output, prefix: ".serve-" });
  yield* fs.writeFileString(path.join(root, MANIFEST), manifest);
  for (const name of [archive, `${archive}.blockmap`]) {
    yield* fs.link(path.join(output, name), path.join(root, name));
  }
  return root;
});

const publish = Effect.fn("deployDesktop.publish")(function* (
  root: string,
  { archive, version, sha512 }: Release,
  identity: string,
) {
  // Squirrel checks the downloaded app against the installed app's designated requirement.
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const requirements = yield* spawner.string(
    ChildProcess.make("/usr/bin/codesign", ["-d", "-r-", `/Applications/${APP}`]),
  );
  const designated = /^designated => (.+)$/m.exec(requirements)?.[1];
  if (!designated) {
    return yield* new DeploymentError({
      message: `Cannot verify the signer of /Applications/${APP}.`,
    });
  }
  yield* run(root, "/usr/bin/ditto", ["-xk", archive, "unpacked"], {});
  const verified = yield* spawner.exitCode(
    ChildProcess.make(
      "/usr/bin/codesign",
      [
        "--verify",
        "--deep",
        "--strict",
        "--all-architectures",
        `-R=${designated}`,
        `unpacked/${APP}`,
      ],
      { cwd: root, stderr: "inherit" },
    ),
  );
  if (verified !== 0) {
    return yield* new DeploymentError({
      message:
        "The installed app would reject this update. Check the signature. When changing signers, install the new app on each Mac before publishing.",
    });
  }

  // Each Mac has its own clock and local history. Commit only a newer, complete release under the host's lock.
  const install = `sh -eu -c '
    umask 077
    cd "$HOME/.local/share/t3code-updates"
    test -d public
    stage=$(mktemp -d .upload.XXXXXXXX)
    trap "rm -rf -- $stage" EXIT
    tar -xf - -C "$stage" ${archive} ${archive}.blockmap ${MANIFEST}
    (cd "$stage" && echo "${sha512}  ${archive}" | sha512sum -c -)
    exec 9>publish.lock
    flock 9
    if test -f public/${MANIFEST} && ! cmp -s "$stage/${MANIFEST}" public/${MANIFEST}; then
      previous=$(sed -n "s/^version: //p" public/${MANIFEST})
      if test -z "$previous" || ! printf "%s\\n" "$previous" "${version}" | sort -VCu; then
        echo "Refusing to replace $previous with ${version}. Check this Mac’s clock or rebuild." >&2
        exit 1
      fi
    fi
    mv "$stage/${archive}" "$stage/${archive}.blockmap" public/
    mv "$stage/${MANIFEST}" public/
    find public -maxdepth 1 -type f -regextype posix-extended \\
      -regex "public/T3-Code-[0-9]+[.][0-9]+[.][0-9]+-arm64[.]zip([.]blockmap)?" \\
      ! -name "${archive}" ! -name "${archive}.blockmap" -delete
  '`;
  const tar = ChildProcess.make(
    "/usr/bin/tar",
    ["-cf", "-", "--format", "ustar", archive, `${archive}.blockmap`, MANIFEST],
    {
      cwd: root,
      env: { COPYFILE_DISABLE: "1" },
      extendEnv: true,
      stderr: "inherit",
    },
  );
  const ssh = ChildProcess.make(
    "/usr/bin/ssh",
    [
      "-T",
      "-S",
      "none",
      "-oRemoteCommand=none",
      "-oBatchMode=yes",
      "-oStrictHostKeyChecking=yes",
      "-oConnectTimeout=10",
      "-oIdentityAgent=none",
      "-oIdentitiesOnly=yes",
      "-i",
      identity,
      HOST,
      install,
    ],
    { stdout: "inherit", stderr: "inherit" },
  );
  yield* Console.log(`Uploading ${archive} to ${HOST}…`);
  if ((yield* spawner.exitCode(tar.pipe(ChildProcess.pipeTo(ssh)))) !== 0) {
    return yield* new DeploymentError({
      message: `Upload to ${HOST} failed. Retry with ./scripts/deploy-desktop.ts publish.`,
    });
  }
  yield* Console.log(
    `Published ${version} at ${FEED}. Check for updates on Stable and confirm Update all in T3 Code.`,
  );
});

const serve = Effect.fn("deployDesktop.serve")(function* (
  root: string,
  { archive }: Release,
  url: string,
) {
  const app = yield* HttpStaticServer.make({ root, index: undefined, cacheControl: "no-store" });
  yield* HttpServer.serveEffect(Effect.interruptible(app));
  yield* Console.log(
    [
      `For the first install on each Mac, download ${url}${archive} and unzip it in Downloads.`,
      "Check the signature against the installed app before replacing it.",
      `  /usr/bin/codesign --verify --deep --strict -v -R="$(/usr/bin/codesign -d -r- '/Applications/${APP}' 2>&1 | sed -n 's/^designated => //p')" "$HOME/Downloads/${APP}"`,
      "Once verified, quit T3 Code, replace the app in Applications and reopen it.",
      "For later releases, check for updates on Stable and confirm Update all in T3 Code.",
      "Keep this running outside T3 until the apps reopen. Press Ctrl-C to stop.",
    ].join("\n"),
  );
  return yield* Effect.never;
});

type Mode = "deploy" | "build" | "publish" | "serve";

const destination = Effect.fn("deployDesktop.destination")(function* (mode: Mode) {
  if (mode === "build") return { mode } as const;
  const status = yield* readTailscaleStatus;
  const host = status.tailnetIpv4Addresses[0];
  if (!status.running || host === undefined) {
    return yield* new DeploymentError({ message: "Connect to Tailscale to share this build." });
  }
  if (mode === "serve") return { mode, host } as const;
  const name = status.magicDnsName?.split(".")[0];
  if (name !== "art" && name !== "mob") {
    return yield* new DeploymentError({
      message: "Run ./build --all on art or mob. This Mac can install updates in T3 Code.",
    });
  }
  const path = yield* Path.Path;
  return { mode, identity: path.join(yield* HostProcess.HomeDirectory, ".ssh", name) } as const;
});

export const deployDesktop = Effect.fn("deployDesktop")(function* (options: {
  readonly mode: Mode;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = path.resolve(import.meta.dirname, "..");
  if ((yield* HostProcess.Platform) !== "darwin" || (yield* HostProcess.Architecture) !== "arm64") {
    return yield* new DeploymentError({ message: "Run this on an Apple Silicon Mac." });
  }
  const target = yield* destination(options.mode);
  const output = path.join(root, "release", "updates", HOST);
  const reuse = target.mode === "serve" || target.mode === "publish";
  if (reuse && !(yield* fs.exists(path.join(output, MANIFEST)))) {
    return yield* new DeploymentError({
      message: `No build for ${FEED} here. Run ./scripts/deploy-desktop.ts build first.`,
    });
  }
  yield* fs.makeDirectory(output, { recursive: true });
  const release = reuse ? yield* readRelease(output) : yield* build(root, output);
  yield* Console.log(`Signed desktop build saved to ${path.join(output, release.archive)}`);
  if (target.mode === "build") return;
  const files = yield* snapshot(output, release);
  if (target.mode !== "serve") return yield* publish(files, release, target.identity);
  const { host } = target;
  return yield* serve(files, release, `http://${host}:${PORT}/`).pipe(
    Effect.provide(NodeHttpServer.layer(NodeHttp.createServer, { host, port: PORT })),
  );
}, Effect.scoped);

const command = Command.make(
  "deploy-desktop",
  {
    mode: Argument.Literals("mode", ["deploy", "build", "publish", "serve"]).pipe(
      Argument.withDefault("deploy" as const),
      Argument.withDescription(
        "deploy builds and publishes, build keeps the ZIP local, publish retries the upload, serve shares the last build from this Mac for older installs.",
      ),
    ),
  },
  deployDesktop,
).pipe(Command.withDescription(`Publish a signed Apple Silicon update to ${HOST} over Tailscale.`));

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
