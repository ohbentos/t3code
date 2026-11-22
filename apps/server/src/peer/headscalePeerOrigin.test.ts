import * as NodeServices from "@effect/platform-node/NodeServices";
import { PeerLinkError } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { vi } from "vite-plus/test";

import { makeHeadscalePeerOrigin } from "./headscalePeerOrigin.ts";

const { statusJson } = vi.hoisted(() => ({ statusJson: vi.fn<() => string>() }));
vi.mock(import("@t3tools/tailscale"), async (original) => ({
  ...(await original()),
  readTailscaleStatusJson: Effect.sync(statusJson),
}));

const ip = "100.64.0.3";
const status = (BackendState: string, TUN: boolean, InNetworkMap: boolean) =>
  JSON.stringify({
    BackendState,
    TUN,
    Self: { TailscaleIPs: ["100.64.0.1"] },
    Peer: { there: { InNetworkMap, TailscaleIPs: [ip], AllowedIPs: ["100.64.0.4/32"] } },
  });

it.effect(
  "accepts a shared IPv4 address only of a current peer on a running Tailscale tunnel",
  () =>
    Effect.gen(function* () {
      const origin = yield* makeHeadscalePeerOrigin;
      const refusal = () => new PeerLinkError({ reason: "unreachable", message: "plain http" });
      const refused = (url: string) =>
        origin(new URL(url), refusal).pipe(
          Effect.flip,
          Effect.map((error) => error.message),
        );

      statusJson.mockReturnValue(status("Running", true, true));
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
        statusJson.mockReturnValue(unavailable);
        expect(yield* refused(`http://${ip}:3773`)).toContain("could not verify the IP as a peer");
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
