import { Effect, Schema, SchemaTransformation } from "effect";
import { Hex } from "effect/encoding";
import {
  HttpApi,
  HttpApiEndpoint,
  HttpApiGroup,
  HttpApiSchema,
} from "effect/http-api";

import { Deployer } from "./deployer.js";

export { errorStatus } from "@scwrap/client/protocol";

export { Deployer } from "./deployer.js";

export const sdkVersion = "0.5.0";

const previousSdkVersion = "0.4.0";

export const effectVersion = "4.2.0";

export const sharedModule = "scwrap-sdk.mjs";

export const defaultRunDurationMillis = 10 * 60 * 1000;

export const maxRunDurationMillis = 14 * 60 * 1000;

const Digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));

const Id = Schema.NonEmptyString.check(
  Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/u)
);

export const UserName = Schema.String.check(
  Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,38}$/u)
);

export const ScraperId = Schema.String.check(
  Schema.isPattern(
    /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}(?:\/[a-zA-Z0-9][a-zA-Z0-9_-]{0,127})*$/u
  )
);

export const Artifact = Schema.Struct({
  code: Schema.NonEmptyString,
  digest: Digest,
  effectVersion: Schema.Literal(effectVersion),
  id: Id,
  revision: Schema.NonEmptyString,
  sdkVersion: Schema.Literals([sdkVersion, previousSdkVersion]),
});

const isSegment = Schema.is(Id);

const BundlePath = Schema.String.check(
  Schema.makeFilter((path) =>
    path.includes("/") && path.split("/").every(isSegment)
      ? undefined
      : "A bundle path names a Collection and a scraper, separated by /"
  )
);

export const BundlePackage = Schema.Struct({
  bundles: Schema.Array(
    Schema.Struct({ artifact: Artifact, path: BundlePath })
  ),
  collections: Schema.Array(Id),
  version: Schema.Literal(1),
});

export const SourceMaps = Schema.Struct({
  releases: Schema.Array(
    Schema.Struct({
      artifactDigest: Digest,
      map: Schema.NonEmptyString,
      mapDigest: Digest,
      path: BundlePath,
    })
  ),
  version: Schema.Literal(1),
});

const localPackage = {
  package: BundlePackage,
  sourceMaps: Schema.optionalKey(SourceMaps),
};

export const ReleaseIdentity = Schema.Struct({
  digest: Digest,
  id: ScraperId,
  isolation: Schema.optionalKey(Schema.Literals(["dynamic-worker", "shared"])),
  revision: Schema.NonEmptyString,
});

const commandFields = {
  deploymentId: Id,
  expectedGeneration: Schema.NullOr(Digest),
  force: Schema.optionalKey(Schema.Literal(true)),
};

export const DeploymentCommand = Schema.Struct({
  ...commandFields,
  artifact: Artifact,
});

export const BatchCommand = Schema.Struct({
  ...commandFields,
  artifacts: Schema.NonEmptyArray(Schema.Struct({ artifact: Artifact })),
});

const installationFields = {
  deploymentId: Id,
  expectedGeneration: Schema.NullOr(Digest),
  installation: Id,
};

export const InstallCommand = Schema.Struct({
  ...installationFields,
  ...localPackage,
  source: Schema.optionalKey(
    Schema.Struct({
      commit: Schema.NonEmptyString,
      repository: Schema.NonEmptyString,
    })
  ),
});

export const InstallationRollbackCommand = Schema.Struct({
  ...installationFields,
  rollbackInstallation: Schema.Literal(true),
});

export const RemovalCommand = Schema.Struct({
  ...commandFields,
  remove: ScraperId,
});

export const RollbackCommand = Schema.Struct({
  ...commandFields,
  revision: Schema.optionalKey(Schema.NonEmptyString),
  rollback: ScraperId,
});

export const PlatformRollbackCommand = Schema.Struct({
  ...commandFields,
  rollbackPlatform: Schema.NullOr(Digest),
});

export const PlatformRelease = Schema.Struct({
  metadata: Schema.Record(Schema.String, Schema.Json),
  modules: Schema.Array(
    Schema.Struct({ content: Schema.String, name: Schema.String })
  ),
});

export const PlatformCommand = Schema.Struct({
  deploymentId: Schema.String,
  expectedGeneration: Schema.NullOr(Schema.String),
  platform: PlatformRelease,
});

export const TokenName = Schema.String.check(
  Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,63}$/u)
);

export const Users = Schema.Record(
  UserName,
  Schema.Struct({
    admin: Schema.optionalKey(Schema.Boolean),
    tokens: Schema.Record(TokenName, Digest),
  })
).check(
  Schema.makeFilter((users) => {
    const digests = Object.values(users).flatMap(({ tokens }) =>
      Object.values(tokens)
    );

    return new Set(digests).size === digests.length
      ? undefined
      : "Each token has a digest of its own";
  })
);

export const UsersCommand = Schema.Struct({
  ...commandFields,
  users: Users,
});

export const UserEntry = Schema.Struct({
  admin: Schema.Boolean,
  name: UserName,
  tokens: Schema.Array(TokenName),
});

export const UserList = Schema.Struct({
  token: Schema.String,
  user: UserName,
  users: Schema.Array(UserEntry),
});

export const TokenLink = Schema.Struct({
  expiresAt: Schema.Finite,
  token: Schema.String,
  url: Schema.String,
});

const NewUser = Schema.Struct({
  admin: Schema.optionalKey(Schema.Boolean),
  name: Schema.String,
});

const NewToken = Schema.Struct({
  name: Schema.String,
  user: Schema.optionalKey(Schema.String),
});

const plainJson = HttpApiSchema.asJson({ contentType: "text/plain" });

export const ConnectionProvider = Schema.Literals([
  "apify-proxy",
  "browser-run",
  "browser-use",
  "firecrawl",
  "oxylabs-browser",
  "oxylabs-residential",
  "oxylabs-scraper",
  "oxylabs-web",
  "scraperapi",
  "surfsky",
  "workers-ai",
]);

export const ConnectionName = Schema.String.check(
  Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,63}$/u)
);

const Setting = Schema.NonEmptyString;

const optionalSetting = Schema.optionalKey(Setting);

export const SurfskyOrigin = Setting.pipe(
  Schema.decodeTo(
    Setting.check(
      Schema.isMaxLength(261),
      Schema.isPattern(
        /^https:\/\/(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+surfsky\.io$/u
      )
    ),
    SchemaTransformation.transform({
      decode: (url) => url.replace(/\/$/u, ""),
      encode: (url) => url,
    })
  )
);

export const ConnectionSecret = {
  "apify-proxy": Schema.Struct({
    groups: Schema.optionalKey(
      Setting.check(Schema.isPattern(/^[A-Z0-9_]+(?:\+[A-Z0-9_]+)*$/u))
    ),
    hostname: optionalSetting,
    key: Setting,
    port: Schema.optionalKey(Setting.check(Schema.isPattern(/^\d{1,5}$/u))),
  }),
  "browser-run": Schema.Struct({}),
  "browser-use": Schema.Struct({ key: Setting }),
  firecrawl: Schema.Struct({
    key: optionalSetting,
    url: Schema.optionalKey(Setting.check(Schema.isPattern(/^https?:\/\//u))),
  }).check(
    Schema.makeFilter(({ key, url }) =>
      key === undefined && url === undefined
        ? "A firecrawl connection has a key, a url for a self-hosted Firecrawl, or both"
        : undefined
    )
  ),
  "oxylabs-browser": Schema.Struct({
    key: Setting,
    username: Setting.check(Schema.isPattern(/^[^:\s]+$/u)),
  }),
  "oxylabs-residential": Schema.Struct({
    key: Setting,
    username: Setting.check(Schema.isPattern(/^[a-zA-Z0-9_]+$/u)),
  }),
  "oxylabs-scraper": Schema.Struct({
    key: Setting,
    username: Setting.check(Schema.isPattern(/^[^:\s]+$/u)),
  }),
  "oxylabs-web": Schema.Struct({ key: Setting }),
  scraperapi: Schema.Struct({ key: Setting }),
  surfsky: Schema.Struct({ key: Setting, url: SurfskyOrigin }),
  "workers-ai": Schema.Struct({ account: Setting, key: Setting }),
} as const;

export const connectionKey: Readonly<
  Record<typeof ConnectionProvider.Type, string | null>
> = {
  "apify-proxy": "the Apify Proxy password",
  "browser-run": null,
  "browser-use": "the Browser Use API key",
  firecrawl:
    "the Firecrawl API key (empty for a self-hosted Firecrawl without one)",
  "oxylabs-browser": "the Oxylabs Agent Browser password",
  "oxylabs-residential": "the Oxylabs Residential proxy password",
  "oxylabs-scraper": "the Oxylabs Web Scraper API (Classic) password",
  "oxylabs-web": "the Oxylabs Web API key without the Bearer prefix",
  scraperapi: "the ScraperAPI key",
  surfsky: "the Surfsky API token for both scrape and browser sessions",
  "workers-ai": "a Cloudflare API token that may run Workers AI",
};

export const connectionKeyCheck = (
  provider: typeof ConnectionProvider.Type,
  secret: Readonly<Record<string, string>>
): {
  readonly headers: Readonly<Record<string, string>>;
  readonly url: string;
} | null => {
  const { account, key, url } = secret;

  if (key === undefined || key === "") {
    return null;
  }

  if (provider === "browser-use") {
    return {
      headers: { "X-Browser-Use-API-Key": key },
      url: "https://api.browser-use.com/api/v4/browsers?pageSize=1",
    };
  }

  const bearer = { authorization: `Bearer ${key}` };

  if (provider === "workers-ai" && account !== undefined) {
    return {
      headers: bearer,
      url: `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(account)}/ai/models/search?per_page=1`,
    };
  }

  if (provider === "firecrawl" && url === undefined) {
    return {
      headers: bearer,
      url: "https://api.firecrawl.dev/v2/team/credit-usage",
    };
  }

  return null;
};

export const ConnectionRequest = Schema.Struct({
  name: Schema.optionalKey(ConnectionName),
  provider: ConnectionProvider,
  secret: Schema.Record(Schema.String, Schema.String),
  shared: Schema.optionalKey(Schema.Boolean),
});

export const ConnectionLinkRequest = Schema.Struct({
  name: Schema.optionalKey(ConnectionName),
  provider: ConnectionProvider,
  settings: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  shared: Schema.optionalKey(Schema.Boolean),
});

export const ConnectionEntry = Schema.Struct({
  keySet: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
  keySetAt: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
  name: ConnectionName,
  owner: TokenName,
  provider: ConnectionProvider,
  shared: Schema.optionalKey(Schema.Boolean),
});

export const ConnectionList = Schema.Struct({
  connections: Schema.Array(ConnectionEntry),
  token: Schema.String,
  user: UserName,
});

export const connectionsDeclaration = ({
  connections,
}: typeof ConnectionList.Type) => {
  const lines = ConnectionProvider.literals.map((provider) => {
    const names = [
      ...new Set(
        connections
          .filter((connection) => connection.provider === provider)
          .map((connection) => JSON.stringify(connection.name))
      ),
    ].toSorted();

    return `    ${JSON.stringify(provider)}: ${names.length === 0 ? "never" : names.join(" | ")};`;
  });

  return [
    "// Generated by scwrap: the instance's connections, which every Release can use.",
    "// Run scwrap connections pull to refresh this file.",
    "export {};",
    "",
    'declare module "@scwrap/domain" {',
    "  interface Connections {",
    ...lines,
    "  }",
    "}",
    "",
  ].join("\n");
};

export const connectionsFile = "scwrap-connections.d.ts";

export const Incompatibility = Schema.Struct({
  digest: Digest,
  id: ScraperId,
  missing: Schema.Array(Schema.String),
  revision: Schema.NonEmptyString,
});

const quotedSharedModule = String.raw`["']scwrap-sdk\.mjs["']`;

const clauseNames = (clause: string, side: "imported" | "exported") =>
  clause
    .split(",")
    .map((specifier) => specifier.trim())
    .filter((specifier) => specifier !== "")
    .map((specifier) => {
      const [imported = specifier, exported = imported] =
        specifier.split(/\s+as\s+/u);

      return (side === "imported" ? imported : exported).replaceAll(
        /^["']|["']$/gu,
        ""
      );
    });

export const sharedImportsOf = (code: string) =>
  new Set(
    [
      ...code.matchAll(
        new RegExp(
          String.raw`\b(?:import\s*(?:[\w$]+\s*,\s*)?|export\s*)\{(?<names>[^}]*)\}\s*from\s*${quotedSharedModule}`,
          "gu"
        )
      ),
    ].flatMap((match) => clauseNames(match.groups?.names ?? "", "imported"))
  );

export const sharedExportsOf = (code: string) => {
  if (/\bexport\s*\*/u.test(code)) {
    return null;
  }

  return new Set([
    ...[...code.matchAll(/\bexport\s*\{(?<names>[^}]*)\}/gu)].flatMap((match) =>
      clauseNames(match.groups?.names ?? "", "exported")
    ),
    ...[
      ...code.matchAll(
        /\bexport\s+(?:const|let|var|function\*?|async\s+function\*?|class)\s+(?<name>[\w$]+)(?![\w${])/gu
      ),
    ].map((match) => match.groups?.name ?? ""),
    ...(/\bexport\s+default\b/u.test(code) ? ["default"] : []),
  ]);
};

export const missingSharedImports = (
  code: string,
  exports: ReadonlySet<string>
) => [...sharedImportsOf(code)].filter((name) => !exports.has(name)).toSorted();

export const DeploymentStatus = Schema.Struct({
  deploymentId: Id,
  generation: Schema.NullOr(Digest),
  status: Schema.Literals(["pending", "active"]),
  versionId: Schema.optionalKey(Schema.NonEmptyString),
});

const ActiveRuns = Schema.Array(
  Schema.Struct({ count: Schema.Int, scraper: ScraperId })
);

export const DeploymentState = Schema.Struct({
  activeRuns: Schema.optionalKey(Schema.NullOr(ActiveRuns)),
  generation: Schema.NullOr(Digest),
  pendingDeploymentId: Schema.optionalKey(Schema.NullOr(Id)),
  platformDigest: Schema.optionalKey(Schema.NullOr(Digest)),
  releases: Schema.Array(
    Schema.Struct({
      ...ReleaseIdentity.fields,
      deployedAt: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
      deployedBy: Schema.optionalKey(Schema.NullOr(Schema.String)),
      deploymentId: Schema.optionalKey(Schema.NullOr(Schema.String)),
    })
  ),
  sourceMapsDigests: Schema.optionalKey(Schema.Record(Id, Digest)),
});

export const DeploymentHistory = Schema.Struct({
  platforms: Schema.Array(Schema.String),
  releases: Schema.Record(
    Schema.String,
    Schema.Array(
      Schema.Struct({
        deployedAt: Schema.NullOr(Schema.Finite),
        deployedBy: Schema.NullOr(Schema.String),
        deploymentId: Schema.NullOr(Schema.String),
        digest: Schema.String,
        id: Schema.String,
        revision: Schema.String,
      })
    )
  ),
});

export class DeploymentFailure extends Schema.TaggedError<DeploymentFailure>()(
  "DeploymentFailure",
  { reason: Schema.String }
) {
  override get message() {
    return this.reason;
  }
}

export const digest = Effect.fn("Deployment.digest")(function* digest(
  text: string
) {
  const bytes = yield* Effect.tryPromise({
    catch: (cause) => new DeploymentFailure({ reason: String(cause) }),
    try: globalThis.crypto.subtle.digest.bind(
      globalThis.crypto.subtle,
      "SHA-256",
      new TextEncoder().encode(text)
    ),
  });

  return Hex.encode(new Uint8Array(bytes));
});

export const isProjectSource = (path: string) =>
  /^(?:[\w-][\w.-]*\/)*[\w-][\w.-]*\.[cm]?[jt]sx?$/u.test(path) &&
  !path.split("/").includes("node_modules");

const sourceMap = Schema.fromJsonString(
  Schema.Struct({
    mappings: Schema.NonEmptyString.check(
      Schema.isPattern(/^[a-zA-Z0-9+/;,]+$/u)
    ),
    names: Schema.Tuple([]),
    sources: Schema.Array(Schema.String),
    sourcesContent: Schema.Array(Schema.NullOr(Schema.String)),
    version: Schema.Literal(3),
  }).check(
    Schema.makeFilter(({ sources, sourcesContent }) =>
      sources.length === sourcesContent.length &&
      new Set(sources).size === sources.length &&
      sourcesContent.some((content) => content !== null) &&
      !sourcesContent.some(
        (text) => text !== null && /sourceMappingURL\s*=\s*data:/iu.test(text)
      ) &&
      sources.every((path, index) =>
        sourcesContent[index] === null
          ? path === `excluded/${index}`
          : isProjectSource(path)
      )
        ? undefined
        : "Invalid project sources"
    )
  )
);

export const validateSourceMaps = Effect.fn("Deployment.validateSourceMaps")(
  function* validateSourceMaps(
    pkg: typeof BundlePackage.Type,
    maps: typeof SourceMaps.Type
  ): Effect.fn.Return<void, DeploymentFailure> {
    const remaining = new Map(
      pkg.bundles.map(({ path, artifact }) => [path, artifact.digest])
    );

    const invalid = new DeploymentFailure({
      reason: "Invalid source maps for this bundle",
    });

    if (
      maps.releases.length !== remaining.size ||
      new TextEncoder().encode(JSON.stringify(maps)).length > 16 * 1024 * 1024
    ) {
      return yield* invalid;
    }

    for (const { path, artifactDigest, map, mapDigest } of maps.releases) {
      if (
        remaining.get(path) !== artifactDigest ||
        (yield* digest(map)) !== mapDigest
      ) {
        return yield* invalid;
      }

      remaining.delete(path);
      yield* Schema.decodeEffect(sourceMap)(map, {
        onExcessProperty: "error",
      }).pipe(Effect.mapError(() => invalid));
    }

    return undefined;
  }
);

export const validateBundle = Effect.fn("Deployment.validateBundle")(
  function* validateBundle(
    pkg: typeof BundlePackage.Type
  ): Effect.fn.Return<void, DeploymentFailure> {
    if (!Schema.is(BundlePackage)(pkg)) {
      return yield* new DeploymentFailure({ reason: "Invalid bundle package" });
    }

    const collections = new Set(pkg.collections);

    if (collections.size !== pkg.collections.length) {
      return yield* new DeploymentFailure({
        reason: "Duplicate Collection name",
      });
    }

    const leaves = new Set(pkg.bundles.map(({ path }) => path));

    if (leaves.size !== pkg.bundles.length) {
      return yield* new DeploymentFailure({ reason: "Duplicate bundle path" });
    }

    for (const { path, artifact } of pkg.bundles) {
      const collection = path.slice(0, path.indexOf("/"));

      if (!collections.has(collection) || !path.endsWith(`/${artifact.id}`)) {
        return yield* new DeploymentFailure({
          reason: `Invalid bundle path: ${path}`,
        });
      }

      let parent = path.slice(0, path.lastIndexOf("/"));

      while (parent !== collection) {
        if (leaves.has(parent)) {
          return yield* new DeploymentFailure({
            reason: `Scraper used as folder: ${parent}`,
          });
        }

        parent = parent.slice(0, parent.lastIndexOf("/"));
      }

      if ((yield* digest(artifact.code)) !== artifact.digest) {
        return yield* new DeploymentFailure({
          reason: `Digest mismatch: ${path}`,
        });
      }
    }

    return undefined;
  }
);

const SecretVersion = Schema.Struct({
  generation: Schema.NullOr(Schema.String),
  name: Schema.String,
  versionId: Schema.String,
});

export const ConnectionLink = Schema.Struct({
  connection: Schema.NullOr(ConnectionEntry),
  expiresAt: Schema.Finite,
  name: Schema.NullOr(ConnectionName),
  owner: Schema.String,
  provider: ConnectionProvider,
  requestId: Schema.String,
  settings: Schema.Record(Schema.String, Schema.String),
  shared: Schema.optionalKey(Schema.Boolean),
  status: Schema.Literals(["pending", "connected", "expired"]),
  url: Schema.NullOr(Schema.String),
});

export const GitHubSource = Schema.Struct({
  connection: Schema.optionalKey(Schema.String),
  name: ConnectionName,
  repository: Schema.NonEmptyString,
});

export const InstallationRequest = Schema.Union([
  Schema.Struct({ ...installationFields, ...localPackage }),
  Schema.Struct({
    ...installationFields,
    commit: Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/u)),
    installation: ConnectionName,
  }),
  InstallationRollbackCommand,
]);

export const ControllerApi = HttpApi.make("controller")
  .add(
    HttpApiGroup.make("deployments")
      .add(
        HttpApiEndpoint.post("addSource", "/sources", {
          payload: GitHubSource,
          success: Schema.Struct({
            deployToken: Schema.String,
            expiresAt: Schema.optionalKey(Schema.Number),
            link: Schema.optionalKey(Schema.String),
            name: ConnectionName,
            repository: Schema.String,
          }),
        }),
        HttpApiEndpoint.post("reconnectSource", "/sources/:name/reconnect", {
          params: { name: ConnectionName },
          success: Schema.Struct({
            expiresAt: Schema.Number,
            link: Schema.String,
          }),
        }),
        HttpApiEndpoint.post("setUpdateToken", "/sources/update-token", {
          payload: Schema.Struct({ token: Schema.NullOr(Schema.String) }),
          success: Schema.Struct({ configured: Schema.Boolean }),
        }),
        HttpApiEndpoint.post("install", "/installations", {
          payload: InstallationRequest,
          success: DeploymentStatus,
        }),
        HttpApiEndpoint.get("checkUpdate", "/sources/:name/update", {
          params: { name: ConnectionName },
          success: Schema.Struct({
            changed: Schema.Array(Schema.String),
            current: Schema.String,
            latest: Schema.NullOr(Schema.String),
          }),
        }),
        HttpApiEndpoint.get("list", "/deployments", {
          query: { include: Schema.optionalKey(Schema.String) },
          success: DeploymentState,
        }),
        HttpApiEndpoint.get("history", "/deployments/history", {
          success: DeploymentHistory,
        }),
        HttpApiEndpoint.get("get", "/deployments/:deploymentId", {
          params: { deploymentId: Schema.String },
          success: DeploymentStatus,
        }),
        HttpApiEndpoint.post("deploy", "/deployments", {
          payload: Schema.Union([RemovalCommand, RollbackCommand]),
          success: DeploymentStatus,
        }),
        HttpApiEndpoint.post("deployPlatform", "/platform-deployments", {
          payload: Schema.Union([
            PlatformCommand,
            PlatformRollbackCommand,
            UsersCommand,
          ]),
          success: DeploymentStatus,
        }),
        HttpApiEndpoint.post("checkPlatform", "/platform-deployments/check", {
          payload: Schema.String.pipe(
            HttpApiSchema.asText({ contentType: "text/javascript" })
          ),
          success: Schema.Struct({
            incompatible: Schema.Array(Incompatibility),
          }),
        }),
        HttpApiEndpoint.get("access", "/platform-deployments/access", {
          success: Users,
        })
      )
      .middleware(Deployer)
  )
  .add(
    HttpApiGroup.make("accounts")
      .add(
        HttpApiEndpoint.get("listUsers", "/users", { success: UserList }),
        HttpApiEndpoint.post("addUser", "/users", {
          payload: [NewUser, plainJson(NewUser)],
          success: TokenLink,
        }),
        HttpApiEndpoint.post("createToken", "/tokens", {
          payload: [NewToken, plainJson(NewToken)],
          success: TokenLink,
        }),
        HttpApiEndpoint.delete("revokeToken", "/tokens/:user/:name", {
          params: { name: Schema.String, user: Schema.String },
          success: Schema.Struct({ revoked: Schema.String }),
        }),
        HttpApiEndpoint.put("rotateSecret", "/secrets/:name", {
          params: { name: Schema.String },
          payload: Schema.String.pipe(
            HttpApiSchema.asText({ contentType: "text/plain" })
          ),
          success: SecretVersion,
        }),
        HttpApiEndpoint.delete("deleteSecret", "/secrets/:name", {
          params: { name: Schema.String },
          success: SecretVersion,
        })
      )
      .middleware(Deployer)
  )
  .add(
    HttpApiGroup.make("connections")
      .add(
        HttpApiEndpoint.get("list", "/connections", {
          success: ConnectionList,
        }),
        HttpApiEndpoint.post("connect", "/connections", {
          payload: ConnectionRequest,
          success: ConnectionEntry,
        }),
        HttpApiEndpoint.post("request", "/connections/requests", {
          payload: ConnectionLinkRequest,
          success: ConnectionLink,
        }),
        HttpApiEndpoint.get("getRequest", "/connections/requests/:requestId", {
          params: { requestId: Schema.String },
          success: ConnectionLink,
        }),
        HttpApiEndpoint.delete("disconnect", "/connections/:provider/:name", {
          params: { name: Schema.String, provider: Schema.String },
          success: ConnectionEntry,
        })
      )
      .middleware(Deployer)
  );
