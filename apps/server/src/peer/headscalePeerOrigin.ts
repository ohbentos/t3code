import { PeerLinkError } from "@t3tools/contracts/peerLink";
import { isSharedAddressSpaceHost } from "@t3tools/shared/hostClassification";
import { readTailscaleStatusJson } from "@t3tools/tailscale";
import * as Effect from "effect/Effect";
import * as RcRef from "effect/RcRef";
import * as Schema from "effect/Schema";

const peerStatus = Schema.Struct({
  InNetworkMap: Schema.Boolean,
  TailscaleIPs: Schema.NullOr(Schema.Array(Schema.String)),
});

const decodeStatus = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      BackendState: Schema.String,
      TUN: Schema.Boolean,
      Peer: Schema.NullOr(Schema.Record(Schema.String, peerStatus)),
    }),
  ),
);

const readPeerAddresses = readTailscaleStatusJson.pipe(
  Effect.flatMap(decodeStatus),
  Effect.map((status) => {
    const addresses = new Set<string>();
    // A stopped or userspace-only daemon can know a peer without routing ordinary HTTP to it.
    if (status.BackendState !== "Running" || !status.TUN) return addresses;
    for (const peer of Object.values(status.Peer ?? {})) {
      if (!peer.InNetworkMap) continue;
      for (const ip of peer.TailscaleIPs ?? []) addresses.add(ip);
    }
    return addresses;
  }),
  Effect.orElseSucceed(() => new Set<string>()),
);

export const makeHeadscalePeerOrigin = Effect.gen(function* () {
  const peers = yield* RcRef.make({ acquire: readPeerAddresses });
  return Effect.fn("PeerLinks.headscaleOrigin")(function* (url: URL, refusal: () => PeerLinkError) {
    // This fork's Headscale tailnet serves its machines under .internal through MagicDNS.
    if (url.hostname.endsWith(".internal")) return url.origin;
    if (!isSharedAddressSpaceHost(url.hostname)) return yield* refusal();
    const addresses = yield* RcRef.get(peers).pipe(Effect.scoped);
    if (addresses.has(url.hostname)) return url.origin;
    return yield* new PeerLinkError({
      reason: "unreachable",
      message: `${url.origin} uses plain http and this machine's Tailscale could not verify the IP as a peer. Use its https address or tailnet name.`,
    });
  });
});
