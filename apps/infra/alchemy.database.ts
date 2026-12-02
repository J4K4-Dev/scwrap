import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Planetscale from "@alchemy.run/planetscale";
import * as Railway from "@alchemy.run/railway";
import * as Alchemy from "alchemy";
import * as AdoptPolicy from "alchemy/AdoptPolicy";
import * as Output from "alchemy/Output";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import { Stage } from "alchemy/Stage";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";

const railwayWorkspaceId = "d6ba0208-951a-447b-b826-e89210281979";

const productionEnvironment = {
  environmentId: "5beef804-5cc7-470a-be15-bdebb0590980",
};

const zone = "j4k4.dev";

const cloudflaredImage =
  "cloudflare/cloudflared:2026.10.2@sha256:0e56c13c7058fcef9c4f0e7d83372f82330548dbf8f8b366f3d8b506526d93b2";

const databaseHost = (stage: string) =>
  stage === "dev" ? `scwrap-db.${zone}` : `scwrap-db-${stage}.${zone}`;

export default Alchemy.Stack(
  "ScwrapDatabase",
  {
    providers: Layer.mergeAll(
      Cloudflare.providers(),
      Railway.providers(),
      // @effect-diagnostics-next-line layerMergeAllWithDependencies:off -- Railway.providers() and Planetscale.providers() bring their own HTTP clients for their APIs; the Cloudflare providers keep taking HttpClient from the Alchemy CLI.
      Planetscale.providers()
    ),
    state: Cloudflare.state(),
  },
  Effect.gen(function* stack() {
    const stage = yield* Stage;
    const accountId = yield* Config.String("CLOUDFLARE_ACCOUNT_ID");
    const password = yield* Config.Redacted("SCWRAP_DATABASE_PASSWORD");
    const host = databaseHost(stage);

    const project = yield* Railway.Project("BidCbf", {
      name: "bid-cbf",
      workspaceId: railwayWorkspaceId,
    }).pipe(AdoptPolicy.adopt(), RemovalPolicy.retain());

    const tunnel = yield* Cloudflare.Tunnel.Tunnel("DatabaseTunnel", {
      ingress: [
        { hostname: host, service: "tcp://postgres.railway.internal:5432" },
        { service: "http_status:404" },
      ],
      name: `scwrap-${stage}-database`,
    });

    const zoneId = yield* Cloudflare.Zone.resolveZoneId({
      accountId,
      hostname: host,
      zone,
    }).pipe(Effect.orDie);

    yield* Cloudflare.DNS.Record("DatabaseTunnelRecord", {
      content: Output.interpolate`${tunnel.tunnelId}.cfargotunnel.com`,
      name: host,
      proxied: true,
      type: "CNAME",
      zoneId,
    });

    yield* Railway.Service("Cloudflared", {
      env: { TUNNEL_TOKEN: tunnel.token },
      environment: productionEnvironment,
      image: cloudflaredImage,
      name: "cloudflared",
      project,
      publicDomain: false,
      startCommand: "cloudflared tunnel --no-autoupdate run",
    });

    const hyperdriveToken = yield* Cloudflare.Access.ServiceToken(
      "HyperdriveToken",
      { name: `scwrap-${stage}-hyperdrive` }
    );

    yield* Cloudflare.Access.Application("DatabaseAccess", {
      appLauncherVisible: false,
      domain: host,
      policies: [
        {
          decision: "non_identity",
          include: [
            { serviceToken: { tokenId: hyperdriveToken.serviceTokenId } },
          ],
          name: "Hyperdrive",
        },
      ],
      type: "self_hosted",
    });

    const hyperdrive = yield* Cloudflare.Hyperdrive.Connection("Database", {
      caching: { disabled: true },
      name: `scwrap-${stage}-database`,
      origin: {
        accessClientId: hyperdriveToken.clientId.pipe(
          Output.map((clientId) => Redacted.make(clientId))
        ),
        accessClientSecret: hyperdriveToken.clientSecret.pipe(
          Output.mapEffect((secret) =>
            Effect.orDie(Effect.fromNullishOr(secret))
          )
        ),
        database: "railway",
        host,
        password,
        scheme: "postgres",
        user: "scwrap",
      },
      originConnectionLimit: 10,
    });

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
      databaseHost: host,
      hyperdriveId: planetscaleHyperdrive.hyperdriveId,
      planetscaleDatabase: scwrapRole.databaseName,
      planetscaleHost: scwrapRole.host,
      railwayHyperdriveId: hyperdrive.hyperdriveId,
      scwrapUser: scwrapRole.username,
      tunnelId: tunnel.tunnelId,
    };
  })
);
