import { Effect, Schema } from "effect";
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

export const instanceOwner = "scwrap";

export const UserName = Schema.String.check(
  Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,38}$/u)
);

export const ScraperId = Schema.String.check(
  Schema.isPattern(
    /^(?:[a-z0-9][a-z0-9-]{0,38}\/)?[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/u
  )
);

export const Sharing = Schema.Literals(["private", "run", "edit"]);

export const ownerOf = (id: string) =>
  id.includes("/") ? id.slice(0, id.indexOf("/")) : instanceOwner;

export const qualifiedId = (id: string) =>
  id.includes("/") ? id : `${instanceOwner}/${id}`;

export const Artifact = Schema.Struct({
  code: Schema.NonEmptyString,
  digest: Digest,
  effectVersion: Schema.Literal(effectVersion),
  id: Id,
  revision: Schema.NonEmptyString,
  sdkVersion: Schema.Literals([sdkVersion, previousSdkVersion]),
});

export const ReleaseIdentity = Schema.Struct({
  digest: Digest,
  id: ScraperId,
  isolation: Schema.optionalKey(Schema.Literals(["dynamic-worker", "shared"])),
  revision: Schema.NonEmptyString,
  sharing: Schema.optionalKey(Sharing),
});

export const ForkOrigin = Schema.Struct({
  digest: Digest,
  id: ScraperId,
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
  owner: Schema.optionalKey(UserName),
});

export const BatchCommand = Schema.Struct({
  ...commandFields,
  artifacts: Schema.NonEmptyArray(
    Schema.Struct({ artifact: Artifact, owner: UserName })
  ),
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

export const ClearAliasesCommand = Schema.Struct({
  ...commandFields,
  clearAliases: Schema.Literal(true),
});

export const ShareCommand = Schema.Struct({
  ...commandFields,
  share: ScraperId,
  sharing: Sharing,
});

export const ForkCommand = Schema.Struct({
  ...commandFields,
  fork: ScraperId,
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

    if (Object.hasOwn(users, instanceOwner)) {
      return `${instanceOwner} names the instance's own Scrapers and cannot be a user`;
    }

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
  "workers-ai",
]);

export const ConnectionName = Schema.String.check(
  Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,63}$/u)
);

const Setting = Schema.NonEmptyString;

const optionalSetting = Schema.optionalKey(Setting);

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
  shared: Schema.Boolean,
});

export const ConnectionList = Schema.Struct({
  connections: Schema.Array(ConnectionEntry),
  token: Schema.String,
  user: UserName,
});

export const connectionsDeclaration = ({
  connections,
  user,
}: typeof ConnectionList.Type) => {
  const reachable = connections.filter(
    (connection) => connection.owner === user || connection.shared
  );

  const lines = ConnectionProvider.literals.map((provider) => {
    const names = [
      ...new Set(
        reachable
          .filter((connection) => connection.provider === provider)
          .map((connection) => JSON.stringify(connection.name))
      ),
    ].toSorted();

    return `    ${JSON.stringify(provider)}: ${names.length === 0 ? "never" : names.join(" | ")};`;
  });

  return [
    `// Generated by scwrap for ${user}: the connections their private Releases can use. Shared Releases use only the shared ones.`,
    "// scwrap connections pull rewrites it; the instance's build writes its own.",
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

export const maxBuildSourceBytes = 1024 * 1024;

export const buildSdks = [
  "ai-cloudflare",
  "browser",
  "captcha-templates",
  "client",
  "deploy",
  "domain",
  "firecrawl",
  "platform-apify",
] as const;

export const curatedBuildPackages = { cheerio: "1.2.0" } as const;

export const allowedBuildImport = new RegExp(
  `^(?:effect|@scwrap/(?:${buildSdks.join("|")})|${Object.keys(curatedBuildPackages).join("|")})(?:/.+)?$`,
  "u"
);

const SourcePath = Schema.String.check(
  Schema.isPattern(/^(?:[\w-][\w.-]*\/)*[\w-][\w.-]*\.ts$/u),
  Schema.isMaxLength(200)
);

export const BuildRequest = Schema.Struct({
  deploy: Schema.optionalKey(Schema.Boolean),
  entry: Schema.optionalKey(SourcePath),
  files: Schema.Record(SourcePath, Schema.String).check(
    Schema.makeFilter((files) => {
      const count = Object.keys(files).length;

      return count > 0 && count <= 100
        ? undefined
        : "A build takes 1 to 100 .ts files";
    })
  ),
  force: Schema.optionalKey(Schema.Literal(true)),
  owner: Schema.optionalKey(UserName),
}).check(
  Schema.makeFilter(({ deploy, entry, files }) => {
    if (entry !== undefined) {
      return Object.hasOwn(files, entry)
        ? undefined
        : "entry names one of the files";
    }

    return deploy === true && Object.keys(files).length > 1
      ? "A deploying build of several files names its entry"
      : undefined;
  })
);

export const KeptSource = Schema.Struct({
  buildId: Schema.String,
  deployedBy: Schema.NullOr(Schema.String),
  digest: Digest,
  entry: SourcePath,
  files: Schema.Record(SourcePath, Schema.String),
  forkedFrom: Schema.optionalKey(ForkOrigin),
  id: ScraperId,
  revision: Schema.NonEmptyString,
  storedAt: Schema.Finite,
});

export const ScraperSource = Schema.Struct({
  ...KeptSource.fields,
  installed: Schema.Boolean,
  releases: Schema.Array(
    Schema.Struct({
      digest: Digest,
      installed: Schema.Boolean,
      revision: Schema.NonEmptyString,
      storedAt: Schema.Finite,
    })
  ),
});

export const DeploymentStatus = Schema.Struct({
  deploymentId: Id,
  generation: Schema.NullOr(Digest),
  status: Schema.Literals(["pending", "active"]),
  versionId: Schema.optionalKey(Schema.NonEmptyString),
});

export const BuildDeployment = Schema.Struct({
  deploymentId: Schema.optionalKey(Id),
  generation: Schema.NullOr(Digest),
  status: Schema.Literals(["pending", "active"]),
});

export const BuildBatch = Schema.Struct({
  batchId: Id,
  buildIds: Schema.NonEmptyArray(
    Schema.String.check(Schema.isPattern(/^[\w-]{1,128}$/u))
  ),
  force: Schema.optionalKey(Schema.Literal(true)),
  owner: Schema.optionalKey(UserName),
});

export const BuildStatus = Schema.Struct({
  buildId: Schema.String,
  deployment: Schema.optionalKey(BuildDeployment),
  diagnostics: Schema.String,
  scraper: Schema.optionalKey(
    Schema.Struct({ id: ScraperId, revision: Schema.NonEmptyString })
  ),
  status: Schema.Literals(["running", "passed", "failed"]),
});

const BuildState = Schema.Literals([
  "running",
  "passed",
  "failed",
  "unavailable",
]);

export const BuildSummary = Schema.Struct({
  buildId: Schema.String,
  deploy: Schema.Boolean,
  entry: Schema.NullOr(Schema.String),
  files: Schema.Array(Schema.String),
  scraper: BuildStatus.fields.scraper,
  status: BuildState,
  submittedAt: Schema.Number,
  token: Schema.String,
  updatedAt: Schema.Number,
});

export const BuildList = Schema.Struct({
  builds: Schema.Array(BuildSummary),
});

export const BuildLog = Schema.Struct({
  buildId: Schema.String,
  diagnostics: Schema.String,
  log: Schema.String,
  status: BuildState,
});

const ActiveRuns = Schema.Array(
  Schema.Struct({ count: Schema.Int, scraper: ScraperId })
);

export const DeploymentState = Schema.Struct({
  activeRuns: Schema.optionalKey(Schema.NullOr(ActiveRuns)),
  aliases: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  generation: Schema.NullOr(Digest),
  pendingDeploymentId: Schema.optionalKey(Schema.NullOr(Id)),
  platformDigest: Schema.optionalKey(Schema.NullOr(Digest)),
  releases: Schema.Array(
    Schema.Struct({
      ...ReleaseIdentity.fields,
      deployedAt: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
      deployedBy: Schema.optionalKey(Schema.NullOr(Schema.String)),
      deploymentId: Schema.optionalKey(Schema.NullOr(Schema.String)),
      forkedFrom: Schema.optionalKey(Schema.NullOr(ForkOrigin)),
    })
  ),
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
  shared: Schema.Boolean,
  status: Schema.Literals(["pending", "connected", "expired"]),
  url: Schema.NullOr(Schema.String),
});

export const ControllerApi = HttpApi.make("controller")
  .add(
    HttpApiGroup.make("deployments")
      .add(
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
          payload: Schema.Union([
            RemovalCommand,
            RollbackCommand,
            ShareCommand,
            ForkCommand,
            DeploymentCommand,
            BatchCommand,
          ]),
          success: DeploymentStatus,
        }),
        HttpApiEndpoint.post("deployPlatform", "/platform-deployments", {
          payload: Schema.Union([
            PlatformCommand,
            PlatformRollbackCommand,
            UsersCommand,
            ClearAliasesCommand,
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
          query: { owner: Schema.optionalKey(Schema.String) },
          success: ConnectionEntry,
        })
      )
      .middleware(Deployer)
  );

const buildStatus = [BuildStatus, BuildStatus.pipe(HttpApiSchema.status(202))];

export const BuildsApi = HttpApi.make("builds").add(
  HttpApiGroup.make("builds")
    .add(
      HttpApiEndpoint.get("list", "/builds", {
        query: { limit: Schema.optionalKey(Schema.Int) },
        success: BuildList,
      }),
      HttpApiEndpoint.post("submit", "/builds", {
        payload: BuildRequest,
        success: buildStatus,
      }),
      HttpApiEndpoint.post("batch", "/builds/batch", {
        payload: BuildBatch,
        success: [
          BuildDeployment,
          BuildDeployment.pipe(HttpApiSchema.status(202)),
        ],
      }),
      HttpApiEndpoint.get("get", "/builds/:buildId", {
        params: { buildId: Schema.String },
        success: buildStatus,
      }),
      HttpApiEndpoint.get("log", "/builds/:buildId/log", {
        params: { buildId: Schema.String },
        success: BuildLog,
      }),
      HttpApiEndpoint.post("deploy", "/builds/:buildId/deploy", {
        params: { buildId: Schema.String },
        payload: Schema.Struct({
          force: Schema.optionalKey(Schema.Boolean),
          owner: Schema.optionalKey(UserName),
        }),
        success: buildStatus,
      })
    )
    .middleware(Deployer)
);
