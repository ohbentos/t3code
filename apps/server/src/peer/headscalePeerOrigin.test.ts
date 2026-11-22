import { PeerLinkError } from "@t3tools/contracts/peerLink";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { makeHeadscalePeerOrigin } from "./headscalePeerOrigin.ts";

const encoder = new TextEncoder();
const ip = "100.64.0.3";
const status = (BackendState: string, TUN: boolean, InNetworkMap: boolean) =>
  JSON.stringify({
    BackendState,
    TUN,
    Self: { TailscaleIPs: ["100.64.0.1"] },
    Peer: { there: { InNetworkMap, TailscaleIPs: [ip], AllowedIPs: ["100.64.0.4/32"] } },
  });

const tailscaleSpawner = (readStdout: () => string) =>
  Layer.merge(
    Layer.succeed(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make(() =>
        Effect.succeed(
          ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(1),
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
            exitStatus: Effect.succeed({
              _tag: "Exited",
              code: ChildProcessSpawner.ExitCode(0),
            }),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            unref: Effect.succeed(Effect.void),
            stdin: Sink.drain,
            stdout: Stream.make(encoder.encode(readStdout())),
            stderr: Stream.empty,
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          }),
        ),
      ),
    ),
    Layer.succeed(HostProcess.Platform, "linux"),
  );

it.effect(
  "accepts a shared IPv4 address only of a current peer on a running Tailscale tunnel",
  () => {
    let currentStatus = status("Running", true, true);
    return Effect.gen(function* () {
      const origin = yield* makeHeadscalePeerOrigin;
      const refusal = () => new PeerLinkError({ reason: "unreachable", message: "plain http" });
      const refused = (url: string) =>
        origin(new URL(url), refusal).pipe(
          Effect.flip,
          Effect.map((error) => error.message),
        );

      expect(yield* origin(new URL("http://box.internal:3773/x"), refusal)).toBe(
        "http://box.internal:3773",
      );
      expect(yield* origin(new URL(`http://${ip}:3773/x`), refusal)).toBe(`http://${ip}:3773`);
      for (const notPeer of ["http://100.64.0.1:3773", "http://100.64.0.4:3773"]) {
        expect(yield* refused(notPeer)).toContain("could not verify the IP as a peer");
      }
      expect(yield* refused("http://192.168.1.20:3773")).toBe("plain http");

      for (const unavailable of [
        status("Stopped", true, true),
        status("Running", false, true),
        status("Running", true, false),
      ]) {
        currentStatus = unavailable;
        expect(yield* refused(`http://${ip}:3773`)).toContain("could not verify the IP as a peer");
      }
    }).pipe(Effect.scoped, Effect.provide(tailscaleSpawner(() => currentStatus)));
  },
);
