import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Planetscale from "@alchemy.run/planetscale";
import * as Alchemy from "alchemy";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import { Stage } from "alchemy/Stage";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

export default Alchemy.Stack(
  "ScwrapDatabase",
  {
    providers: Layer.mergeAll(
      Cloudflare.providers(),
      // @effect-diagnostics-next-line layerMergeAllWithDependencies:off -- Planetscale.providers() brings its own HTTP client for its API; the Cloudflare providers keep taking HttpClient from the Alchemy CLI.
      Planetscale.providers()
    ),
    state: Cloudflare.state(),
  },
  Effect.gen(function* stack() {
    const stage = yield* Stage;

    const planetscale = yield* Planetscale.PostgresDatabase("Planetscale", {
      clusterSize: "PS_5",
      name: `scwrap-${stage}`,
      region: { slug: "eu-central" },
      replicas: 0,
    }).pipe(RemovalPolicy.retain());

    const bidCbfOwner = yield* Planetscale.PostgresRole("BidCbfOwner", {
      database: planetscale,
      inheritedRoles: ["postgres"],
      name: "bid_cbf_owner",
    }).pipe(RemovalPolicy.retain());

    const scwrapRole = yield* Planetscale.PostgresRole("ScwrapRole", {
      database: planetscale,
      inheritedRoles: [],
      name: "scwrap",
      successor: bidCbfOwner,
    }).pipe(RemovalPolicy.retain());

    const planetscaleHyperdrive = yield* Cloudflare.Hyperdrive.Connection(
      "PlanetscaleDatabase",
      {
        caching: { disabled: true },
        mtls: { sslmode: "require" },
        name: `scwrap-${stage}-planetscale`,
        origin: scwrapRole.origin,
        originConnectionLimit: 10,
      }
    );

    return {
      bidCbfOwner: bidCbfOwner.username,
      hyperdriveId: planetscaleHyperdrive.hyperdriveId,
      planetscaleDatabase: scwrapRole.databaseName,
      planetscaleHost: scwrapRole.host,
      scwrapUser: scwrapRole.username,
    };
  })
);
