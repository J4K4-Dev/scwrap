import type { ResultRecord } from "@scwrap/client/protocol";
import type { DeploymentHistory, Users } from "@scwrap/deploy/protocol";
import {
  BatchCommand,
  ConnectionEntry,
  ConnectionLinkRequest,
  ConnectionName,
  ConnectionProvider,
  ConnectionRequest,
  ConnectionSecret,
  connectionKey,
  DeploymentCommand as ScraperDeploymentCommand,
  InstallCommand,
  InstallationRollbackCommand,
  PlatformCommand,
  PlatformRelease,
  PlatformRollbackCommand,
  RemovalCommand,
  ReleaseIdentity,
  RollbackCommand,
  digest,
  missingSharedImports,
  sharedExportsOf,
  sharedModule,
  SourceMaps,
  TokenName,
  UserName,
  UsersCommand,
  validateBundle,
  validateSourceMaps,
} from "@scwrap/deploy/protocol";
import {
  Clock,
  Effect,
  Option,
  Schedule,
  Schema,
  Semaphore,
  Struct,
} from "effect";
import { SecureRandom } from "effect/crypto";
import { Base64Url } from "effect/encoding";

import { bootstrapAdmin, usersOf } from "./bearer.js";
import { connectionBinding } from "./connection-binding.js";
import { DeploymentError } from "./deployment-error.js";
import { githubSources } from "./github-sources.js";

export interface Caller {
  readonly admin: boolean;
  readonly githubSource?: string;
  readonly name: string;
  readonly user: string;
}

type Module = (typeof PlatformRelease.Type.modules)[number];

const MigrationStep = Schema.Struct({
  new_sqlite_classes: Schema.NonEmptyArray(Schema.NonEmptyString),
  tag: Schema.NonEmptyString,
});

const Migration = Schema.Struct({
  new_tag: Schema.NonEmptyString,
  old_tag: Schema.NonEmptyString,
  steps: Schema.Array(
    Schema.Struct({
      new_sqlite_classes: Schema.NonEmptyArray(Schema.NonEmptyString),
    })
  ),
});

const bootstrapMigrationTag = "v1";

export { DeploymentError } from "./deployment-error.js";

export interface DeploymentStore<R = never> {
  readonly get: (
    key: string
  ) => Effect.Effect<string | undefined, DeploymentError, R>;
  readonly put: (
    key: string,
    value: string
  ) => Effect.Effect<void, DeploymentError, R>;
}

export interface DeploymentStateStore<R = never> extends DeploymentStore<R> {
  readonly commit: (
    entries: Readonly<Record<string, string>>
  ) => Effect.Effect<void, DeploymentError, R>;
  readonly list: (
    prefix: string
  ) => Effect.Effect<Readonly<Record<string, string>>, DeploymentError, R>;
}

export interface DeploymentCloud<R = never> {
  readonly current: Effect.Effect<string | null, DeploymentError, R>;
  readonly find: (
    tag: string
  ) => Effect.Effect<string | null, DeploymentError, R>;
  readonly upload: (
    platform: typeof PlatformRelease.Type,
    modules: readonly Module[],
    tag: string
  ) => Effect.Effect<string, DeploymentError, R>;
  readonly migrate: (
    platform: typeof PlatformRelease.Type,
    modules: readonly Module[],
    tag: string,
    migration: typeof Migration.Type
  ) => Effect.Effect<void, DeploymentError, R>;
  readonly activate: (
    versionId: string,
    codeUpdate: "deferred" | "immediate"
  ) => Effect.Effect<void, DeploymentError, R>;
  readonly uploadSecret: (
    platform: typeof PlatformRelease.Type,
    modules: readonly Module[],
    tag: string,
    name: string,
    value: string | null
  ) => Effect.Effect<string, DeploymentError, R>;
}

export interface ReleaseRuns<R = never> {
  readonly active: Effect.Effect<
    readonly { readonly scraper: string }[],
    DeploymentError,
    R
  >;
  readonly stop: (reason: string) => Effect.Effect<void, DeploymentError, R>;
  readonly heldKeys?: (
    bindings: readonly string[]
  ) => Effect.Effect<readonly boolean[], DeploymentError, R>;
}

const rotatableSecrets = ["SCRAPER_SETTINGS"] as const;

const retiredSecrets = [
  "BROWSER_ENDPOINT",
  "BROWSER_HEADERS",
  "BROWSER_USE_API_KEY",
  "INSTANCE_TOKEN",
  "RELEASE_ENV",
  "RUNNER_ENV",
  "RUNNER_TOKEN",
] as const;

const ConnectionEntries = Schema.Array(
  Schema.Struct({ ...ConnectionEntry.fields, binding: Schema.String })
);

const Rotation = Schema.Struct({
  connections: Schema.optionalKey(ConnectionEntries),
  link: Schema.optionalKey(
    Schema.Struct({ connection: ConnectionEntry, hash: Schema.String })
  ),
  previous: Schema.String,
  tag: Schema.String,
  versionId: Schema.optionalKey(Schema.String),
});

type RotationCommit = Record<"active" | "rotating", string> &
  Partial<Record<"connections" | "connection-links", string>>;

const linkLifetimeMillis = 30 * 60_000;

const linkRetentionMillis = 24 * 60 * 60_000;

const StoredLink = Schema.Struct({
  admin: Schema.Boolean,
  connection: Schema.optionalKey(ConnectionEntry),
  createdAt: Schema.Number,
  expiresAt: Schema.Number,
  hash: Schema.String,
  name: Schema.optional(ConnectionName),
  owner: Schema.String,
  provider: ConnectionProvider,
  settings: Schema.Record(Schema.String, Schema.String),
  shared: Schema.Boolean,
});

const linkStatus = (link: typeof StoredLink.Type, now: number) => {
  if (link.connection !== undefined) {
    return "connected" as const;
  }

  return now > link.expiresAt ? ("expired" as const) : ("pending" as const);
};

const connectBody = (link: typeof StoredLink.Type, key?: string) =>
  JSON.stringify({
    name: link.name,
    provider: link.provider,
    secret: { ...link.settings, key },
  });

const DeploymentCommand = Schema.Union([
  BatchCommand,
  InstallCommand,
  InstallationRollbackCommand,
  ScraperDeploymentCommand,
  PlatformCommand,
  RemovalCommand,
  RollbackCommand,
  PlatformRollbackCommand,
  UsersCommand,
]);

const InstalledIdentity = Schema.Struct({
  ...ReleaseIdentity.fields,
  deployedAt: Schema.optionalKey(Schema.Finite),
  deployedBy: Schema.optionalKey(Schema.NullOr(Schema.String)),
  deploymentId: Schema.optionalKey(Schema.String),
  forkedFrom: Schema.optionalKey(Schema.Json),
  id: Schema.String,
  installation: Schema.optionalKey(Schema.String),
  sharing: Schema.optionalKey(Schema.String),
});

interface DeploymentStamp {
  readonly deployedAt: number;
  readonly deployedBy: string | null;
  readonly deploymentId: string;
}

const stamped = (
  identity: typeof ReleaseIdentity.Type,
  stamp: DeploymentStamp
): typeof InstalledIdentity.Type => ({
  ...Struct.pick(identity, ["digest", "id", "isolation", "revision"]),
  ...stamp,
});

const deployedFields = (release: typeof InstalledIdentity.Type) => ({
  deployedAt: release.deployedAt ?? null,
  deployedBy: release.deployedBy ?? null,
  deploymentId: release.deploymentId ?? null,
});

const Snapshot = Schema.Struct({
  package: InstallCommand.fields.package,
  source: InstallCommand.fields.source,
  sourceMapsDigest: Schema.optionalKey(Schema.String),
});

const Installation = Schema.Struct({
  collections: Schema.Array(Schema.String),
  digest: Schema.String,
  name: Schema.String,
  previous: Schema.optionalKey(Schema.String),
  source: InstallCommand.fields.source,
  sourceMapsDigest: Snapshot.fields.sourceMapsDigest,
});

const Manifest = Schema.Struct({
  access: Schema.optionalKey(Schema.String),
  generation: Schema.NullOr(Schema.String),
  installations: Schema.optionalKey(Schema.Array(Installation)),
  migrationTag: Schema.optionalKey(Schema.NonEmptyString),
  platformKey: Schema.String,
  releases: Schema.Array(InstalledIdentity),
  versionId: Schema.NullOr(Schema.String),
});

const Intent = Schema.Struct({
  deploymentId: Schema.String,
  fingerprint: Schema.String,
  force: Schema.optionalKey(Schema.Literal(true)),
  manifest: Manifest,
  migration: Schema.optionalKey(Migration),
  phase: Schema.Literals([
    "prepared",
    "uploading",
    "uploaded",
    "activating",
    "active",
    "rejected",
  ]),
});

const forceOf = (command: typeof DeploymentCommand.Type) =>
  "force" in command ? { force: true as const } : {};

const invalid = (message: string, status = 400) =>
  new DeploymentError({ message, status });

export const deploymentDigest = (text: string) =>
  digest(text).pipe(Effect.mapError(() => invalid("Digest failed", 503)));

const decode = <S extends Schema.Top & { readonly DecodingServices: never }>(
  schema: S,
  text: string
) =>
  Schema.decodeEffect(Schema.fromJsonString(schema))(text, {
    onExcessProperty: "error",
  }).pipe(Effect.mapError(() => invalid("Invalid deployment data")));

export const normalizePlatform = Effect.fn("normalizePlatform")(
  function* normalizePlatform(submitted: typeof PlatformRelease.Type) {
    const platform = yield* Schema.decodeUnknownEffect(PlatformRelease)(
      submitted,
      { onExcessProperty: "error" }
    ).pipe(Effect.mapError(() => invalid("Invalid platform release")));

    const names = platform.modules.map((module) => module.name);

    if (
      !names.includes("main.mjs") ||
      !names.includes("scwrap-sdk.mjs") ||
      new Set(names).size !== names.length ||
      names.some(
        (name) =>
          !/^[a-zA-Z0-9_-]+\.mjs$/u.test(name) ||
          name === "installed-releases.mjs"
      )
    ) {
      return yield* invalid("Invalid platform modules");
    }

    const bindings = yield* Schema.decodeUnknownEffect(
      Schema.Array(Schema.Struct({ type: Schema.String }))
    )(platform.metadata.bindings ?? []).pipe(
      Effect.mapError(() => invalid("Invalid platform bindings"))
    );

    if (bindings.some((binding) => binding.type === "secret_text")) {
      return yield* invalid(
        "Secret bindings cannot be retained in a platform release"
      );
    }

    const migrations = yield* Schema.decodeUnknownEffect(
      Schema.Array(MigrationStep)
    )(platform.metadata.migrations ?? []).pipe(
      Effect.mapError(() => invalid("Invalid platform migrations"))
    );

    const tags = [bootstrapMigrationTag, ...migrations.map(({ tag }) => tag)];

    if (new Set(tags).size !== tags.length) {
      return yield* invalid(
        `Platform migration tags must be unique and not ${bootstrapMigrationTag}`
      );
    }

    const metadata = { ...platform.metadata, keep_bindings: ["secret_text"] };

    Reflect.deleteProperty(metadata, "migrations");

    return {
      ...platform,
      metadata:
        migrations.length === 0
          ? metadata
          : {
              ...metadata,
              migrations: migrations.map((step) => ({
                new_sqlite_classes: [...step.new_sqlite_classes],
                tag: step.tag,
              })),
            },
    };
  }
);

const retainPlatform = Effect.fn("retainPlatform")(function* retainPlatform<R>(
  submitted: typeof PlatformRelease.Type,
  artifacts: DeploymentStore<R>
) {
  const platform = yield* normalizePlatform(submitted);

  const key = `platform/${yield* deploymentDigest(JSON.stringify(platform))}.json`;

  yield* artifacts.put(key, JSON.stringify(platform));

  return key;
});

const retainRelease = Effect.fn("retainRelease")(function* retainRelease<R>(
  artifact: typeof ScraperDeploymentCommand.Type.artifact,
  id: string,
  artifacts: DeploymentStore<R>
) {
  if ((yield* deploymentDigest(artifact.code)) !== artifact.digest) {
    return yield* invalid("Invalid release digest");
  }

  const identity: typeof ReleaseIdentity.Type = {
    digest: artifact.digest,
    id,
    isolation: "dynamic-worker",
    revision: artifact.revision,
  };

  yield* artifacts.put(`releases/${artifact.digest}.mjs`, artifact.code);

  return identity;
});

const verifiedArtifact = Effect.fn("verifiedArtifact")(
  function* verifiedArtifact<R>(
    artifacts: DeploymentStore<R>,
    key: string,
    expected: string,
    missing: string
  ) {
    const text = yield* artifacts.get(key);

    if (text === undefined) {
      return yield* invalid(missing, 503);
    }

    if ((yield* deploymentDigest(text)) !== expected) {
      return yield* invalid(`Artifact ${key} does not match its digest`, 503);
    }

    return text;
  }
);

const AccessBinding = Schema.Struct({
  name: Schema.Literals(["ADMIN_TOKEN_SHA256", "RUN_TOKEN_SHA256"]),
});

const accessBindings = Effect.fnUntraced(function* accessBindings(
  platform: typeof PlatformRelease.Type
) {
  const bindings = yield* Schema.decodeUnknownEffect(
    Schema.Array(Schema.Record(Schema.String, Schema.Json))
  )(platform.metadata.bindings ?? []).pipe(
    Effect.mapError(() => invalid("Invalid platform bindings"))
  );

  const isAccess = Schema.is(AccessBinding);

  return {
    access: bindings.filter(isAccess),
    other: bindings.filter((binding) => !isAccess(binding)),
  };
});

const platformDigestOf = (platformKey: string) =>
  platformKey.slice("platform/".length, -".json".length);

const historyLimit = 20;

const releaseHistoryKey = (id: string) => `history/releases/${id}`;

const RecordedIdentity = Schema.Struct({
  ...InstalledIdentity.fields,
  nodeDigest: Schema.optionalKey(Schema.String),
});

const revisionsOf = (entries: readonly (typeof RecordedIdentity.Type)[]) =>
  [...new Set(entries.map((entry) => entry.revision))].join(", ");

const platformHistoryKey = "history/platform";

const sameIdentity = (
  a: typeof ReleaseIdentity.Type,
  b: typeof ReleaseIdentity.Type | undefined
) =>
  b !== undefined &&
  a.id === b.id &&
  a.digest === b.digest &&
  a.revision === b.revision;

const appendHistory = <A>(
  entries: readonly A[],
  entry: A,
  same: (a: A, b: A) => boolean
) =>
  [...entries.filter((candidate) => !same(candidate, entry)), entry].slice(
    -historyLimit
  );

const incompatibilities = Effect.fn("incompatibilities")(
  function* incompatibilities<R>(
    artifacts: DeploymentStore<R>,
    sdk: string,
    releases: readonly (typeof ReleaseIdentity.Type)[]
  ) {
    const exports = sharedExportsOf(sdk);

    if (exports === null) {
      return [];
    }

    const broken = [];

    for (const release of releases) {
      const missing = missingSharedImports(
        yield* verifiedArtifact(
          artifacts,
          `releases/${release.digest}.mjs`,
          release.digest,
          "Release artifact missing"
        ),
        exports
      );

      if (missing.length > 0) {
        broken.push({
          digest: release.digest,
          id: release.id,
          missing,
          revision: release.revision,
        });
      }
    }

    return broken;
  }
);

const platformOf = Effect.fn("platformOf")(function* platformOf<R>(
  artifacts: DeploymentStore<R>,
  platformKey: string
) {
  return yield* decode(
    PlatformRelease,
    yield* verifiedArtifact(
      artifacts,
      platformKey,
      platformDigestOf(platformKey),
      "Platform artifact missing"
    )
  );
});

const sdkOf = (platform: typeof PlatformRelease.Type) =>
  platform.modules.find((module) => module.name === sharedModule)?.content ??
  "";

const pendingMigration = (
  platform: typeof PlatformRelease.Type,
  applied: string
) => {
  const steps = Schema.decodeUnknownOption(Schema.Array(MigrationStep))(
    platform.metadata.migrations ?? []
  ).pipe(Option.getOrElse(() => []));

  const tags = [bootstrapMigrationTag, ...steps.map(({ tag }) => tag)];
  const index = tags.indexOf(applied);
  const target = tags.at(-1) ?? bootstrapMigrationTag;

  if (index === -1) {
    return invalid(
      `The platform does not declare Durable Object migration ${applied}, which the release Worker has applied; Cloudflare cannot roll a Worker back across a Durable Object class change`,
      409
    );
  }

  return Effect.succeed({
    migration:
      index === tags.length - 1
        ? undefined
        : {
            new_tag: target,
            old_tag: applied,
            steps: steps.slice(index).map((step) => ({
              new_sqlite_classes: step.new_sqlite_classes,
            })),
          },
    migrationTag: target,
  });
};

export const describeIncompatibilities = (
  broken: readonly {
    readonly id: string;
    readonly revision: string;
    readonly digest: string;
    readonly missing: readonly string[];
  }[]
) =>
  broken
    .map(
      (release) =>
        `${release.id} ${release.revision} (${release.digest.slice(0, 12)}) imports ${release.missing.join(", ")}`
    )
    .join("; ");

const AccessTableBinding = Schema.Struct({ name: Schema.Literal("ACCESS") });

const assembleDeployment = Effect.fn("assembleDeployment")(
  function* assembleDeployment<R>(
    manifest: typeof Manifest.Type,
    artifacts: DeploymentStore<R>
  ) {
    const platformText = yield* verifiedArtifact(
      artifacts,
      manifest.platformKey,
      platformDigestOf(manifest.platformKey),
      "Platform artifact missing"
    );

    const platform = yield* decode(PlatformRelease, platformText);

    const entries = manifest.releases.map((release) =>
      Effect.as(
        verifiedArtifact(
          artifacts,
          `releases/${release.digest}.mjs`,
          release.digest,
          "Release artifact missing"
        ),
        `${JSON.stringify(release.id)}:{isolated:true,identity:${JSON.stringify(Struct.pick(release, ["digest", "id", "revision"]))},deployedAt:${JSON.stringify(release.deployedAt ?? null)},deployedBy:${JSON.stringify(release.deployedBy ?? null)},deploymentId:${JSON.stringify(release.deploymentId)}}`
      )
    );

    const installed = yield* Effect.all(entries);

    const bindings = yield* Schema.decodeUnknownEffect(
      Schema.Array(Schema.Json)
    )(platform.metadata.bindings ?? []).pipe(
      Effect.mapError(() => invalid("Invalid platform bindings"))
    );

    return {
      modules: [
        ...platform.modules,
        {
          content: `export const installed={${installed.join(",")}};\nexport const runtimeGeneration=${JSON.stringify(manifest.generation)};`,
          name: "installed-releases.mjs",
        },
      ],
      platform:
        manifest.access === undefined
          ? platform
          : {
              ...platform,
              metadata: {
                ...platform.metadata,
                bindings: [
                  ...bindings.filter(
                    (binding) => !Schema.is(AccessTableBinding)(binding)
                  ),
                  { name: "ACCESS", text: manifest.access, type: "plain_text" },
                ],
              },
            },
    };
  }
);

const usersText = (users: typeof Users.Type) =>
  JSON.stringify(
    Object.fromEntries(
      Object.entries(users).toSorted(([a], [b]) => a.localeCompare(b, "en"))
    )
  );

const plannedAccess = (
  command: typeof DeploymentCommand.Type,
  active: typeof Manifest.Type | undefined
) => ("users" in command ? usersText(command.users) : active?.access);

const bareId = (id: string) => id.slice(id.lastIndexOf("/") + 1);

const rootOf = (id: string) => id.split("/", 1)[0] ?? id;

const flattened = (active: typeof Manifest.Type | undefined) => {
  const releases = active?.releases ?? [];

  const legacy = releases.filter(
    (release) => release.installation === undefined
  );

  const taken = (name: string) =>
    legacy.filter((release) => bareId(release.id) === name).length > 1;

  const idOf = (id: string) => (taken(bareId(id)) ? id : bareId(id));

  return releases.map((release) => ({
    ...Struct.omit(release, ["forkedFrom", "sharing"]),
    id: release.installation === undefined ? idOf(release.id) : release.id,
  }));
};

const refused = (message: string) => invalid(message, 403);

const adminOnlyAllowed = (
  command: typeof DeploymentCommand.Type,
  caller: Caller | null
) =>
  caller === null ||
  caller.admin ||
  ("package" in command &&
    command.source !== undefined &&
    caller.githubSource === command.installation) ||
  !["users", "platform", "rollbackPlatform", "installation"].some((field) =>
    Object.hasOwn(command, field)
  );

const randomSecret = SecureRandom.SecureRandom.use((random) =>
  random.randomBytes(32)
).pipe(
  Effect.map(Base64Url.encode),
  Effect.provide(SecureRandom.layerWebCrypto)
);

const StoredTokenLink = Schema.Struct({
  expiresAt: Schema.Finite,
  hash: Schema.String,
  name: Schema.String,
  token: Schema.String,
});

const plannedManifest = Effect.fnUntraced(function* plannedManifest(
  platformKey: string,
  releases: typeof Manifest.Type.releases,
  text: string | undefined,
  migrationTag: string,
  installations: readonly (typeof Installation.Type)[]
) {
  let manifest: typeof Manifest.Type = {
    generation: yield* deploymentDigest(
      JSON.stringify([
        platformKey,
        releases,
        ...(text === undefined ? [] : [text]),
        ...(installations.length === 0 ? [] : [installations]),
      ])
    ),
    platformKey,
    releases,
    versionId: null,
  };

  if (installations.length > 0) {
    manifest = { ...manifest, installations };
  }

  if (text !== undefined) {
    manifest = { ...manifest, access: text };
  }

  if (migrationTag !== bootstrapMigrationTag) {
    manifest = { ...manifest, migrationTag };
  }

  return manifest;
});

export const deploymentService = Effect.fn("deploymentService")(
  function* deploymentService<R>(
    state: DeploymentStateStore<R>,
    artifacts: DeploymentStore<R>,
    cloud: DeploymentCloud<R>,
    runs?: ReleaseRuns<R>
  ) {
    const lock = yield* Semaphore.make(1);

    const read = <S extends Schema.Top & { readonly DecodingServices: never }>(
      key: string,
      schema: S
    ): Effect.Effect<S["Type"] | undefined, DeploymentError, R> =>
      state
        .get(key)
        .pipe(
          Effect.flatMap(
            (text): Effect.Effect<S["Type"] | undefined, DeploymentError> =>
              text === undefined ? Effect.succeed(text) : decode(schema, text)
          )
        );

    const saveIntent = (intent: typeof Intent.Type) =>
      state.put(`deployments/${intent.deploymentId}`, JSON.stringify(intent));

    const currentUntil = (settled: (version: string | null) => boolean) =>
      cloud.current.pipe(
        Effect.repeat({
          schedule: Schedule.spaced("2 seconds").pipe(
            Schedule.upTo({ duration: "30 seconds" })
          ),
          until: settled,
        })
      );

    const replacedHistory = Effect.fn("Deployment.replacedHistory")(
      function* replacedHistory(
        previous: typeof Manifest.Type | undefined,
        next: typeof Manifest.Type
      ) {
        const entries: Record<string, string> = {};

        if (previous === undefined) {
          return entries;
        }

        for (const release of flattened(previous)) {
          if (
            release.installation !== undefined ||
            next.releases.some((kept) => sameIdentity(kept, release))
          ) {
            continue;
          }

          const key = releaseHistoryKey(release.id);

          entries[key] = JSON.stringify(
            appendHistory(
              (yield* read(key, Schema.Array(RecordedIdentity))) ?? [],
              release,
              sameIdentity
            )
          );
        }

        if (previous.platformKey !== next.platformKey) {
          entries[platformHistoryKey] = JSON.stringify(
            appendHistory(
              (yield* read(platformHistoryKey, Schema.Array(Schema.String))) ??
                [],
              previous.platformKey,
              (a, b) => a === b
            )
          );
        }

        return entries;
      }
    );

    const historyOf = Effect.fnUntraced(function* historyOf(id: string) {
      const stored = yield* state.list("history/releases/");
      const entries = [];

      const current = `history/releases/${id}`;

      for (const [key, text] of Object.entries(stored).toSorted(
        ([a], [b]) =>
          Number(a === current) - Number(b === current) ||
          a.localeCompare(b, "en")
      )) {
        const recorded = key.slice("history/releases/".length);

        if (id.includes("/") ? recorded === id : bareId(recorded) === id) {
          entries.push(
            ...(yield* decode(Schema.Array(RecordedIdentity), text))
          );
        }
      }

      return entries;
    });

    const rolledBackRelease = Effect.fn("Deployment.rolledBackRelease")(
      function* rolledBackRelease(
        id: string,
        revision: string | undefined,
        current: typeof ReleaseIdentity.Type | undefined
      ) {
        const history = (yield* historyOf(id)).map((entry) => ({
          ...entry,
          id,
        }));

        const runnable = history.filter(
          (entry) => entry.nodeDigest === undefined
        );

        const target = runnable
          .toReversed()
          .find(
            (candidate) =>
              !sameIdentity(candidate, current) &&
              (revision === undefined || candidate.revision === revision)
          );

        if (target === undefined) {
          const recorded = revisionsOf(runnable);

          const node = revisionsOf(
            history.filter((entry) => entry.nodeDigest !== undefined)
          );

          return yield* invalid(
            `No earlier ${id}${revision === undefined ? "" : ` revision ${revision}`} that this instance can run is recorded${recorded === "" ? "" : `; recorded revisions: ${recorded}`}${node === "" ? "" : `; skipped Node releases, which an instance no longer runs: ${node}`}`,
            404
          );
        }

        yield* verifiedArtifact(
          artifacts,
          `releases/${target.digest}.mjs`,
          target.digest,
          "Release artifact missing"
        );

        return target;
      }
    );

    const rolledBackPlatform = Effect.fn("Deployment.rolledBackPlatform")(
      function* rolledBackPlatform(
        platformDigest: string | null,
        current: string | undefined
      ) {
        const history =
          (yield* read(platformHistoryKey, Schema.Array(Schema.String))) ?? [];

        const platformKey =
          platformDigest === null
            ? history.toReversed().find((key) => key !== current)
            : `platform/${platformDigest}.json`;

        if (platformKey === undefined) {
          return yield* invalid("No earlier platform is recorded", 404);
        }

        const restored = yield* platformOf(artifacts, platformKey);

        if (current === undefined) {
          return platformKey;
        }

        const { access, other } = yield* accessBindings(restored);

        const kept = (yield* accessBindings(
          yield* platformOf(artifacts, current)
        )).access.map((binding) => ({
          ...binding,
          name: access[0]?.name ?? binding.name,
        }));

        if (JSON.stringify(access) === JSON.stringify(kept)) {
          return platformKey;
        }

        return yield* retainPlatform(
          {
            ...restored,
            metadata: { ...restored.metadata, bindings: [...other, ...kept] },
          },
          artifacts
        );
      }
    );

    const plannedPlatform = Effect.fn("Deployment.plannedPlatform")(
      function* plannedPlatform(
        command: typeof DeploymentCommand.Type,
        current: string | undefined
      ) {
        if ("platform" in command) {
          return yield* retainPlatform(command.platform, artifacts);
        }

        if ("rollbackPlatform" in command) {
          return yield* rolledBackPlatform(command.rollbackPlatform, current);
        }

        return current;
      }
    );

    const connections = read("connections", ConnectionEntries).pipe(
      Effect.map((entries) => entries ?? [])
    );

    const snapshot = Effect.fn("Deployment.snapshot")(function* snapshot(
      hash: string
    ) {
      return yield* decode(
        Snapshot,
        yield* verifiedArtifact(
          artifacts,
          `installations/${hash}.json`,
          hash,
          "Installation package missing"
        )
      );
    });

    const planInstallation = Effect.fn("Deployment.planInstallation")(
      function* planInstallation(
        command:
          | typeof InstallCommand.Type
          | typeof InstallationRollbackCommand.Type,
        installed: readonly (typeof InstalledIdentity.Type)[],
        installations: readonly (typeof Installation.Type)[],
        stamp: DeploymentStamp
      ) {
        const name = command.installation;
        const current = installations.find((entry) => entry.name === name);
        const others = installations.filter((entry) => entry.name !== name);

        const releases = installed.filter(
          (entry) => entry.installation !== name
        );

        let next: typeof Snapshot.Type;

        if ("package" in command) {
          next = Struct.pick(command, ["package", "source"]);
        } else {
          if (current?.previous === undefined) {
            return yield* invalid(
              `No earlier installation ${name} is recorded`,
              404
            );
          }

          next = yield* snapshot(current.previous);
        }

        if (
          current !== undefined &&
          current.source?.repository !== next.source?.repository
        ) {
          return yield* invalid(
            `Installation ${name} belongs to a different source`,
            409
          );
        }

        yield* validateBundle(next.package).pipe(
          Effect.mapError((error) => invalid(error.reason))
        );
        const { bundles, collections } = next.package;

        const occupied = new Set([
          ...others.flatMap((entry) => entry.collections),
          ...releases.map(({ id }) => rootOf(id)),
        ]);

        for (const collection of collections) {
          if (occupied.has(collection)) {
            return yield* invalid(
              `Collection ${collection} is already in use`,
              409
            );
          }
        }

        for (const { artifact, path } of bundles) {
          releases.push({
            ...stamped(yield* retainRelease(artifact, path, artifacts), stamp),
            installation: name,
          });
        }

        if ("sourceMaps" in command && command.sourceMaps !== undefined) {
          yield* validateSourceMaps(next.package, command.sourceMaps).pipe(
            Effect.mapError((error) => invalid(error.reason))
          );
          const maps = JSON.stringify(command.sourceMaps);
          const sourceMapsDigest = yield* deploymentDigest(maps);
          yield* artifacts.put(`source-maps/${sourceMapsDigest}.json`, maps);
          next = { ...next, sourceMapsDigest };
        }

        const text = JSON.stringify(next);
        const hash = yield* deploymentDigest(text);
        yield* artifacts.put(`installations/${hash}.json`, text);

        const previous =
          current?.digest === hash ? current.previous : current?.digest;

        const entry = {
          ...Struct.pick(next, ["source", "sourceMapsDigest"]),
          collections,
          digest: hash,
          name,
        };

        others.push(previous === undefined ? entry : { ...entry, previous });

        return {
          installations: others.toSorted((a, b) =>
            a.name.localeCompare(b.name)
          ),
          releases: releases.toSorted((a, b) => a.id.localeCompare(b.id)),
        };
      }
    );

    const plannedReleases = Effect.fn("Deployment.plannedReleases")(
      function* plannedReleases(
        command: typeof DeploymentCommand.Type,
        active: typeof Manifest.Type | undefined,
        stamp: DeploymentStamp
      ) {
        const installed = flattened(active);
        const installations = active?.installations ?? [];

        if ("installation" in command) {
          return yield* planInstallation(
            command,
            installed,
            installations,
            stamp
          );
        }

        const reserved = new Set(
          installations.flatMap((entry) => entry.collections)
        );

        const checkLegacy = (id: string) =>
          reserved.has(rootOf(id))
            ? invalid(`Update the complete installation for ${id}`, 409)
            : Effect.void;

        const current = (id: string) =>
          installed.find((release) => release.id === id);

        const updated = new Map(
          installed.map((release) => [release.id, release])
        );

        const sorted = () =>
          [...updated.values()].toSorted((a, b) => a.id.localeCompare(b.id));

        if ("artifact" in command || "artifacts" in command) {
          const entries =
            "artifacts" in command ? command.artifacts : [command];

          const seen = new Set<string>();

          for (const entry of entries) {
            const { id } = entry.artifact;
            yield* checkLegacy(id);

            if (seen.has(id)) {
              return yield* invalid(`Duplicate Release ${id}`);
            }

            seen.add(id);

            updated.set(
              id,
              stamped(
                yield* retainRelease(entry.artifact, id, artifacts),
                stamp
              )
            );
          }

          return { installations, releases: sorted() };
        }

        if ("remove" in command) {
          const { remove } = command;
          yield* checkLegacy(remove);

          if (current(remove) === undefined) {
            return yield* invalid(`${remove} is not installed`, 404);
          }

          return {
            installations,
            releases: installed.filter((release) => release.id !== remove),
          };
        }

        if ("rollback" in command) {
          const { rollback } = command;
          yield* checkLegacy(rollback);

          const restored = yield* rolledBackRelease(
            rollback,
            command.revision,
            current(rollback)
          );

          updated.set(restored.id, stamped(restored, stamp));

          return { installations, releases: sorted() };
        }

        return { installations, releases: installed };
      }
    );

    const reconcile = Effect.fn("Deployment.reconcile")(function* reconcile(
      initial: typeof Intent.Type
    ) {
      let intent = initial;

      if (intent.phase === "rejected") {
        return yield* invalid(
          "Cloudflare rejected this deployment; submit the command again to retry it",
          422
        );
      }

      if (intent.phase === "active") {
        return intent;
      }

      if (intent.phase === "uploading") {
        const versionId = yield* cloud.find(intent.fingerprint);

        intent =
          versionId === null
            ? { ...intent, phase: "prepared" }
            : {
                ...intent,
                manifest: { ...intent.manifest, versionId },
                phase: "uploaded",
              };

        if (versionId !== null) {
          yield* saveIntent(intent);
        }
      }

      if (intent.phase === "prepared") {
        const assembled = yield* assembleDeployment(intent.manifest, artifacts);
        intent = { ...intent, phase: "uploading" };
        yield* saveIntent(intent);

        const { fingerprint, migration } = intent;

        const uploaded =
          migration === undefined
            ? cloud.upload(assembled.platform, assembled.modules, fingerprint)
            : cloud
                .migrate(
                  assembled.platform,
                  assembled.modules,
                  fingerprint,
                  migration
                )
                .pipe(
                  Effect.andThen(cloud.find(fingerprint)),
                  Effect.flatMap((found) =>
                    found === null
                      ? invalid("Migrated version not yet visible", 503)
                      : Effect.succeed(found)
                  )
                );

        const versionId = yield* uploaded.pipe(
          Effect.tapError((error) =>
            error.status >= 400 &&
            error.status < 500 &&
            error.status !== 408 &&
            error.status !== 429
              ? state.commit({
                  [`deployments/${intent.deploymentId}`]: JSON.stringify({
                    ...intent,
                    phase: "rejected",
                  }),
                  pending: "null",
                })
              : Effect.void
          )
        );

        intent = {
          ...intent,
          manifest: { ...intent.manifest, versionId },
          phase: "uploaded",
        };
        yield* saveIntent(intent);
      }

      const { versionId } = intent.manifest;

      if (versionId === null) {
        return yield* invalid("Missing uploaded version", 503);
      }

      const previous = yield* read("active", Manifest);

      const current = yield* currentUntil(
        (version) =>
          version === versionId ||
          previous === undefined ||
          version === previous.versionId
      );

      if (current !== versionId) {
        if (previous !== undefined && current !== previous.versionId) {
          return yield* invalid(
            "Worker changed outside the deployment controller",
            409
          );
        }

        intent = { ...intent, phase: "activating" };
        yield* saveIntent(intent);

        if (intent.force === true && runs !== undefined) {
          yield* runs.stop(
            `Run stopped by deploy ${intent.deploymentId} before it ended; the items it produced until then are stored`
          );
        }

        yield* cloud.activate(
          versionId,
          intent.force === true ? "immediate" : "deferred"
        );

        if (
          (yield* currentUntil((version) => version === versionId)) !==
          versionId
        ) {
          return yield* invalid("Activation not yet confirmed", 503);
        }
      }

      intent = { ...intent, phase: "active" };
      yield* state.commit({
        ...(yield* replacedHistory(previous, intent.manifest)),
        active: JSON.stringify(intent.manifest),
        [`deployments/${intent.deploymentId}`]: JSON.stringify(intent),
        pending: "null",
      });

      return intent;
    });

    const links = read("connection-links", Schema.Array(StoredLink)).pipe(
      Effect.map((stored) => stored ?? [])
    );

    const finishRotation = Effect.fn("Deployment.finishRotation")(
      function* finishRotation(
        active: typeof Manifest.Type,
        rotation: typeof Rotation.Type,
        versionId: string
      ) {
        const current = yield* cloud.current;

        if (current !== versionId) {
          if (current !== rotation.previous) {
            return yield* invalid(
              "Worker changed outside the deployment controller",
              409
            );
          }

          yield* cloud.activate(versionId, "deferred");

          if (
            (yield* currentUntil((version) => version === versionId)) !==
            versionId
          ) {
            return yield* invalid("Rotated version not yet visible", 503);
          }
        }

        const { connections: entries, link } = rotation;

        const updates: RotationCommit = {
          active: JSON.stringify({ ...active, versionId }),
          rotating: "null",
        };

        if (entries !== undefined) {
          updates.connections = JSON.stringify(entries);
        }

        if (link !== undefined) {
          updates["connection-links"] = JSON.stringify(
            (yield* links).map((item) =>
              item.hash === link.hash
                ? { ...item, connection: link.connection }
                : item
            )
          );
        }

        return yield* state.commit(updates);
      }
    );

    const recoverRotation = Effect.gen(function* recoverRotation() {
      const rotation = yield* read(
        "rotating",
        Schema.NullOr(Schema.Union([Schema.String, Rotation]))
      );

      if (rotation === undefined || rotation === null) {
        return yield* Effect.void;
      }

      const active = yield* read("active", Manifest);

      const previous = Schema.is(Schema.String)(rotation)
        ? rotation
        : rotation.previous;

      if (active?.versionId !== previous) {
        return yield* invalid(
          "Worker changed outside the deployment controller",
          409
        );
      }

      if (!Schema.is(Schema.String)(rotation)) {
        const versionId =
          rotation.versionId ?? (yield* cloud.find(rotation.tag));

        if (versionId !== null) {
          yield* state.put(
            "rotating",
            JSON.stringify({ ...rotation, versionId })
          );

          return yield* finishRotation(active, rotation, versionId);
        }
      }

      if ((yield* cloud.current) !== previous) {
        return yield* invalid(
          "Worker changed outside the deployment controller",
          409
        );
      }

      return yield* state.put("rotating", "null");
    });

    const deploy = Effect.fn("Deployment.deploy")(function* deploy(
      body: string,
      caller: Caller | null
    ) {
      const command = yield* decode(DeploymentCommand, body);

      if (!adminOnlyAllowed(command, caller)) {
        return yield* refused(
          "Only an admin changes the platform, users or installations"
        );
      }

      if (!/^[a-zA-Z0-9_-]{1,100}$/u.test(command.deploymentId)) {
        return yield* invalid("Invalid deploymentId");
      }

      const fingerprint = yield* deploymentDigest(JSON.stringify(command));

      const existing = yield* read(
        `deployments/${command.deploymentId}`,
        Intent
      );

      if (existing !== undefined && existing.fingerprint !== fingerprint) {
        return yield* invalid(
          "deploymentId already names another command",
          409
        );
      }

      if (existing !== undefined && existing.phase !== "rejected") {
        return yield* reconcile(existing);
      }

      yield* recoverRotation;

      const pending = yield* read("pending", Schema.NullOr(Schema.String));

      if (pending !== undefined && pending !== null) {
        return yield* invalid(
          "Another deployment is pending; reconcile it first",
          409
        );
      }

      const active = yield* read("active", Manifest);

      if (command.expectedGeneration !== (active?.generation ?? null)) {
        return yield* invalid("Stale expectedGeneration", 409);
      }

      const platformKey = yield* plannedPlatform(command, active?.platformKey);

      if (platformKey === undefined) {
        return yield* invalid(
          "Initialize platform before deploying scrapers",
          409
        );
      }

      const { releases, installations } = yield* plannedReleases(
        command,
        active,
        {
          deployedAt: yield* Clock.currentTimeMillis,
          deployedBy: caller?.name ?? null,
          deploymentId: command.deploymentId,
        }
      );

      const target = yield* platformOf(artifacts, platformKey);

      yield* artifacts.put(
        `sdk/${yield* deploymentDigest(sdkOf(target))}.mjs`,
        sdkOf(target)
      );

      const broken = yield* incompatibilities(
        artifacts,
        sdkOf(target),
        releases
      );

      if (broken.length > 0) {
        return yield* invalid(
          `Releases incompatible with platform ${platformDigestOf(platformKey).slice(0, 12)}'s ${sharedModule}, nothing changed: ${describeIncompatibilities(broken)}`,
          409
        );
      }

      const { migration, migrationTag } = yield* pendingMigration(
        target,
        active?.migrationTag ?? bootstrapMigrationTag
      );

      const manifest = yield* plannedManifest(
        platformKey,
        releases,
        plannedAccess(command, active),
        migrationTag,
        installations
      );

      const prepared: typeof Intent.Type = {
        deploymentId: command.deploymentId,
        fingerprint,
        manifest,
        phase: "prepared",
        ...forceOf(command),
      };

      const intent: typeof Intent.Type =
        migration === undefined ? prepared : { ...prepared, migration };

      yield* state.commit({
        [`deployments/${intent.deploymentId}`]: JSON.stringify(intent),
        pending: JSON.stringify(command.deploymentId),
      });

      return yield* reconcile(intent);
    });

    const writeSecret = Effect.fn("Deployment.writeSecret")(
      function* writeSecret(
        name: string,
        value: string | null,
        changes: Pick<typeof Rotation.Type, "connections" | "link"> = {}
      ) {
        const pending = yield* read("pending", Schema.NullOr(Schema.String));

        if (pending !== undefined && pending !== null) {
          return yield* invalid(
            "Another deployment is pending; reconcile it first",
            409
          );
        }

        const active = yield* read("active", Manifest);

        if (active?.versionId === undefined || active.versionId === null) {
          return yield* invalid(
            "Initialize platform before rotating secrets",
            409
          );
        }

        if ((yield* cloud.current) !== active.versionId) {
          return yield* invalid(
            "Worker changed outside the deployment controller",
            409
          );
        }

        const assembled = yield* assembleDeployment(active, artifacts);

        const rotation = {
          ...changes,
          previous: active.versionId,
          tag: `secret-${yield* randomSecret}`,
        };

        yield* state.put("rotating", JSON.stringify(rotation));

        const versionId = yield* cloud.uploadSecret(
          assembled.platform,
          assembled.modules,
          rotation.tag,
          name,
          value
        );

        yield* state.put(
          "rotating",
          JSON.stringify({ ...rotation, versionId })
        );
        yield* finishRotation(active, rotation, versionId);

        return { generation: active.generation, name, versionId };
      }
    );

    const rotate = Effect.fn("Deployment.rotate")(function* rotate(
      name: string,
      value: string | null
    ) {
      if (
        value === null
          ? !retiredSecrets.some((secret) => secret === name)
          : !rotatableSecrets.some((secret) => secret === name)
      ) {
        return yield* invalid(
          value === null
            ? `Only ${retiredSecrets.join(", ")} can be deleted`
            : `Only ${rotatableSecrets.join(", ")} can be rotated`,
          404
        );
      }

      if (value === "") {
        return yield* invalid("A secret value cannot be empty");
      }

      yield* recoverRotation;

      return yield* writeSecret(name, value);
    });

    const connect = Effect.fn("Deployment.connect")(function* connect(
      token: { readonly name: string; readonly admin: boolean },
      body: string,
      linkHash?: string
    ) {
      const request = yield* decode(ConnectionRequest, body);
      const secretSchema = ConnectionSecret[request.provider];

      const secret = yield* Schema.decodeUnknownEffect(secretSchema)(
        request.secret,
        { onExcessProperty: "error" }
      ).pipe(
        Effect.mapError((issue) =>
          invalid(`Invalid ${request.provider} connection: ${issue.message}`)
        )
      );

      yield* recoverRotation;

      const existing = yield* connections;

      const taken = (name: string) =>
        existing.find(
          (entry) => entry.provider === request.provider && entry.name === name
        );

      const name =
        request.name ??
        [
          "default",
          ...Array.from({ length: 98 }, (_, index) => `default-${index + 2}`),
        ].find((candidate) => taken(candidate) === undefined) ??
        (yield* invalid("Name the connection with --name", 409));

      const keySet = Object.hasOwn(secret, "key");

      const entry = {
        binding: yield* connectionBinding(request.provider, name),
        keySet,
        keySetAt: keySet ? yield* Clock.currentTimeMillis : null,
        name,
        owner: token.name,
        provider: request.provider,
        shared: true,
      };

      const connection = Struct.omit(entry, ["binding"]);

      const updated = [
        ...existing.filter(
          (other) => other.binding !== entry.binding && other !== taken(name)
        ),
        entry,
      ];

      yield* writeSecret(
        entry.binding,
        JSON.stringify({ ...connection, secret }),
        linkHash === undefined
          ? { connections: updated }
          : { connections: updated, link: { connection, hash: linkHash } }
      );

      return connection;
    });

    const disconnect = Effect.fn("Deployment.disconnect")(function* disconnect(
      provider: string,
      name: string
    ) {
      yield* recoverRotation;

      const existing = yield* connections;

      const entry = existing.find(
        (other) => other.provider === provider && other.name === name
      );

      if (entry === undefined) {
        return yield* invalid(
          `The instance has no ${provider} connection named ${name}`,
          404
        );
      }

      yield* writeSecret(entry.binding, null, {
        connections: existing.filter((other) => other !== entry),
      });

      return Struct.omit(entry, ["binding"]);
    });

    const saveLinks = Effect.fnUntraced(function* saveLinks(
      kept: readonly (typeof StoredLink.Type)[]
    ) {
      const now = yield* Clock.currentTimeMillis;

      yield* state.put(
        "connection-links",
        JSON.stringify(
          kept.filter((link) => link.createdAt + linkRetentionMillis > now)
        )
      );
    });

    const linkView = Effect.fnUntraced(function* linkView(
      link: typeof StoredLink.Type
    ) {
      const now = yield* Clock.currentTimeMillis;

      return {
        connection: link.connection ?? null,
        expiresAt: link.expiresAt,
        name: link.connection?.name ?? link.name ?? null,
        owner: link.owner,
        provider: link.provider,
        settings: link.settings,
        shared: true,
        status: linkStatus(link, now),
      };
    });

    const findLink = Effect.fnUntraced(function* findLink(requestId: string) {
      yield* recoverRotation;

      const hash = yield* deploymentDigest(requestId);
      const stored = yield* links;
      const link = stored.find((other) => other.hash === hash);

      if (link === undefined) {
        return yield* invalid(
          "No connection request has this ID: it is mistyped or more than a day old",
          404
        );
      }

      return link;
    });

    const requestConnection = Effect.fn("Deployment.requestConnection")(
      function* requestConnection(
        token: { readonly name: string; readonly admin: boolean },
        body: string
      ) {
        const request = yield* decode(ConnectionLinkRequest, body);
        const settings = request.settings ?? {};
        const keyed = connectionKey[request.provider] !== null;

        if (Object.hasOwn(settings, "key")) {
          return yield* invalid(
            "The key is not a setting: the person enters it in the form at the link this answers"
          );
        }

        yield* Schema.decodeUnknownEffect(ConnectionSecret[request.provider])(
          keyed ? { ...settings, key: "entered-in-the-form" } : settings,
          { onExcessProperty: "error" }
        ).pipe(
          Effect.mapError((issue) =>
            invalid(`Invalid ${request.provider} connection: ${issue.message}`)
          )
        );

        const requestId = yield* randomSecret;

        const now = yield* Clock.currentTimeMillis;

        const pending = {
          admin: token.admin,
          createdAt: now,
          expiresAt: now + linkLifetimeMillis,
          hash: yield* deploymentDigest(requestId),
          name: request.name,
          owner: token.name,
          provider: request.provider,
          settings,
          shared: true,
        };

        const link = keyed
          ? pending
          : {
              ...pending,
              connection: yield* connect(token, connectBody(pending)),
            };

        yield* saveLinks([...(yield* links), link]);

        return { requestId, ...(yield* linkView(link)) };
      }
    );

    const completeConnection = Effect.fn("Deployment.completeConnection")(
      function* completeConnection(requestId: string, key: string) {
        const link = yield* findLink(requestId);
        const view = yield* linkView(link);

        if (view.status === "connected") {
          return yield* invalid("This link was already used", 409);
        }

        if (view.status === "expired") {
          return yield* invalid(
            "This link expired: ask for a new one with create_connection",
            410
          );
        }

        const connection = yield* connect(
          { admin: link.admin, name: link.owner },
          connectBody(link, key === "" ? undefined : key),
          link.hash
        );

        const done = { ...link, connection };

        return yield* linkView(done);
      }
    );

    const tokenLinks = read("token-links", Schema.Array(StoredTokenLink)).pipe(
      Effect.map((stored) => stored ?? [])
    );

    const changeUsers = Effect.fn("Deployment.changeUsers")(
      function* changeUsers(
        change: (users: typeof Users.Type) => typeof Users.Type,
        purpose: string
      ) {
        const active = yield* read("active", Manifest);
        const users = change(usersOf(active?.access));
        const deploymentId = `users-${(yield* deploymentDigest(JSON.stringify([purpose, active?.generation ?? null, yield* Clock.currentTimeMillis]))).slice(0, 32)}`;

        yield* deploy(
          JSON.stringify({
            deploymentId,
            expectedGeneration: active?.generation ?? null,
            users,
          }),
          null
        );

        return users;
      }
    );

    const issueToken = Effect.fn("Deployment.issueToken")(function* issueToken(
      caller: Caller,
      user: string,
      label: string,
      options: { readonly create?: boolean; readonly admin?: boolean } = {}
    ) {
      if (!Schema.is(UserName)(user) || !Schema.is(TokenName)(label)) {
        return yield* invalid(
          "A user or token name is lowercase letters, digits and hyphens"
        );
      }

      if (user === bootstrapAdmin) {
        return yield* invalid(`${user} is reserved`);
      }

      if ((options.create === true || user !== caller.user) && !caller.admin) {
        return yield* refused(
          "Only an admin adds users or makes tokens for others"
        );
      }

      const users = usersOf((yield* read("active", Manifest))?.access);
      const existing = users[user];

      if (options.create === true && existing !== undefined) {
        return yield* invalid(`${user} already exists`, 409);
      }

      if (options.create !== true && existing === undefined) {
        return yield* invalid(
          `${user} is not a user; an admin adds them with add_user`,
          404
        );
      }

      if (existing !== undefined && Object.hasOwn(existing.tokens, label)) {
        return yield* invalid(`${user}/${label} exists; revoke it first`, 409);
      }

      const token = `scw_${yield* randomSecret}`;
      const requestId = yield* randomSecret;
      const sha256 = yield* deploymentDigest(token);

      yield* changeUsers(
        (current) => ({
          ...current,
          [user]: {
            admin: options.admin === true || current[user]?.admin === true,
            tokens: { ...current[user]?.tokens, [label]: sha256 },
          },
        }),
        `issue ${user}/${label}`
      );

      const now = yield* Clock.currentTimeMillis;
      const expiresAt = now + linkRetentionMillis;

      yield* state.put(
        "token-links",
        JSON.stringify([
          ...(yield* tokenLinks).filter((link) => link.expiresAt > now),
          {
            expiresAt,
            hash: yield* deploymentDigest(requestId),
            name: `${user}/${label}`,
            token,
          },
        ])
      );

      return { expiresAt, name: `${user}/${label}`, requestId };
    });

    const revealToken = Effect.fn("Deployment.revealToken")(
      function* revealToken(requestId: string) {
        const hash = yield* deploymentDigest(requestId);
        const now = yield* Clock.currentTimeMillis;
        const stored = yield* tokenLinks;

        const link = stored.find(
          (other) => other.hash === hash && other.expiresAt > now
        );

        if (link === undefined) {
          return yield* invalid(
            "This token link was already opened, or it expired; ask for a new token",
            410
          );
        }

        yield* state.put(
          "token-links",
          JSON.stringify(
            stored.filter((other) => other !== link && other.expiresAt > now)
          )
        );

        return { name: link.name, token: link.token };
      }
    );

    const revokeToken = Effect.fn("Deployment.revokeToken")(
      function* revokeToken(caller: Caller, user: string, label: string) {
        if (user !== caller.user && !caller.admin) {
          return yield* refused("Only an admin revokes another user's token");
        }

        const users = usersOf((yield* read("active", Manifest))?.access);
        const existing = users[user];

        if (existing === undefined || !Object.hasOwn(existing.tokens, label)) {
          return yield* invalid(`${user}/${label} is not a token`, 404);
        }

        yield* changeUsers(
          (current) => ({
            ...current,
            [user]: {
              ...current[user],
              tokens: Object.fromEntries(
                Object.entries(current[user]?.tokens ?? {}).filter(
                  ([name]) => name !== label
                )
              ),
            },
          }),
          `revoke ${user}/${label}`
        );

        return { revoked: `${user}/${label}` };
      }
    );

    return {
      access: read("active", Manifest).pipe(
        Effect.map((active) => active?.access ?? null)
      ),
      activeRuns:
        runs === undefined
          ? Effect.succeed(null)
          : runs.active.pipe(
              Effect.map((active) =>
                [...new Set(active.map(({ scraper }) => scraper))].map(
                  (scraper) => ({
                    count: active.filter((run) => run.scraper === scraper)
                      .length,
                    scraper,
                  })
                )
              ),
              Effect.orElseSucceed(() => null)
            ),
      catalog: (
        options: {
          readonly deployed?: boolean;
          readonly isolation?: boolean;
          readonly sourceMaps?: boolean;
        } = {}
      ) =>
        lock.withPermit(
          Effect.gen(function* catalog() {
            const active = yield* read("active", Manifest);

            const pending = yield* read(
              "pending",
              Schema.NullOr(Schema.String)
            );

            const sourceMapsDigests: Record<string, string> = {};

            if (options.sourceMaps === true) {
              for (const entry of active?.installations ?? []) {
                if (entry.sourceMapsDigest !== undefined) {
                  sourceMapsDigests[entry.name] = entry.sourceMapsDigest;
                }
              }
            }

            const listedState = {
              generation: active?.generation ?? null,
              pendingDeploymentId: pending ?? null,
              platformDigest: active?.platformKey.slice(9, -5) ?? null,
              releases: flattened(active).map((release) => {
                const identity = {
                  digest: release.digest,
                  id: release.id,
                  revision: release.revision,
                };

                const listed =
                  options.isolation === true
                    ? { ...identity, isolation: "dynamic-worker" as const }
                    : identity;

                return options.deployed === true
                  ? { ...listed, ...deployedFields(release) }
                  : listed;
              }),
            };

            return Object.keys(sourceMapsDigests).length === 0
              ? listedState
              : { ...listedState, sourceMapsDigests };
          })
        ),
      check: (sdk: string) =>
        lock.withPermit(
          Effect.gen(function* check() {
            const active = yield* read("active", Manifest);

            return yield* incompatibilities(
              artifacts,
              sdk,
              active?.releases ?? []
            );
          })
        ),
      completeConnection: (requestId: string, key: string) =>
        lock.withPermit(completeConnection(requestId, key)),
      connect: (
        token: { readonly name: string; readonly admin: boolean },
        body: string
      ) => lock.withPermit(connect(token, body)),
      connectionLink: (
        requestId: string,
        token: { readonly name: string; readonly admin: boolean } | null
      ) =>
        lock.withPermit(
          findLink(requestId).pipe(
            Effect.filterOrFail(
              (link) =>
                token === null || token.admin || link.owner === token.name,
              () => invalid("This connection request is another token's", 404)
            ),
            Effect.flatMap(linkView)
          )
        ),
      connections: lock.withPermit(
        Effect.gen(function* listConnections() {
          yield* recoverRotation;

          const entries = yield* connections;

          const unrecorded = entries.filter(
            (entry) => entry.keySet === undefined
          );

          const held =
            unrecorded.length === 0 || runs?.heldKeys === undefined
              ? []
              : yield* runs
                  .heldKeys(unrecorded.map((entry) => entry.binding))
                  .pipe(Effect.orElseSucceed((): readonly boolean[] => []));

          return entries.map((entry) => ({
            ...Struct.omit(entry, ["binding"]),
            keySet: entry.keySet ?? held[unrecorded.indexOf(entry)] ?? null,
            keySetAt: entry.keySetAt ?? null,
          }));
        })
      ),
      deploy: (body: string, caller: Caller | null = null) =>
        lock.withPermit(deploy(body, caller)),
      disconnect: (provider: string, name: string) =>
        lock.withPermit(disconnect(provider, name)),
      history: lock.withPermit(
        Effect.gen(function* history() {
          const stored = yield* state.list("history/releases/");

          const releases: Record<
            string,
            (typeof DeploymentHistory.Type)["releases"][string]
          > = {};

          for (const [key, text] of Object.entries(stored)) {
            const entries = yield* decode(Schema.Array(RecordedIdentity), text);

            const id = bareId(key.slice("history/releases/".length));

            releases[id] = [
              ...(releases[id] ?? []),
              ...entries
                .filter((entry) => entry.nodeDigest === undefined)
                .toReversed()
                .map((entry) => ({
                  digest: entry.digest,
                  id,
                  revision: entry.revision,
                  ...deployedFields(entry),
                })),
            ];
          }

          const platforms =
            (yield* read(platformHistoryKey, Schema.Array(Schema.String))) ??
            [];

          return {
            platforms: platforms.toReversed().map(platformDigestOf),
            releases,
          };
        })
      ),
      installation: (name: string) =>
        lock.withPermit(
          Effect.gen(function* installation() {
            const active = yield* read("active", Manifest);

            const found = active?.installations?.find(
              (entry) => entry.name === name
            );

            return found === undefined ? null : yield* snapshot(found.digest);
          })
        ),
      issueToken: (
        caller: Caller,
        user: string,
        label: string,
        options?: { readonly create?: boolean; readonly admin?: boolean }
      ) => lock.withPermit(issueToken(caller, user, label, options)),
      requestConnection: (
        token: { readonly name: string; readonly admin: boolean },
        body: string
      ) => lock.withPermit(requestConnection(token, body)),
      revealToken: (requestId: string) =>
        lock.withPermit(revealToken(requestId)),
      revokeToken: (caller: Caller, user: string, label: string) =>
        lock.withPermit(revokeToken(caller, user, label)),
      rotate: (name: string, value: string | null) =>
        lock.withPermit(rotate(name, value)),
      sourceMapForRun: Effect.fn("Deployment.sourceMapForRun")(
        function* sourceMapForRun(
          run: Pick<
            typeof ResultRecord.Type,
            "deploymentId" | "digest" | "revision" | "scraper"
          >
        ) {
          if (run.deploymentId === undefined) {
            return null;
          }

          const intent = yield* read(`deployments/${run.deploymentId}`, Intent);

          if (intent?.phase !== "active") {
            return null;
          }

          const release = intent.manifest.releases.find(
            (entry) =>
              entry.id === run.scraper &&
              entry.deploymentId === run.deploymentId &&
              entry.digest === run.digest &&
              entry.revision === run.revision
          );

          const hash = intent.manifest.installations?.find(
            (entry) => entry.name === release?.installation
          )?.sourceMapsDigest;

          if (hash === undefined) {
            return null;
          }

          const maps = yield* decode(
            SourceMaps,
            yield* verifiedArtifact(
              artifacts,
              `source-maps/${hash}.json`,
              hash,
              "Source maps missing"
            )
          );

          return (
            maps.releases.find(
              ({ path, artifactDigest }) =>
                path === run.scraper && artifactDigest === run.digest
            )?.map ?? null
          );
        }
      ),
      sources: githubSources(state),
      status: (id: string) =>
        lock.withPermit(
          Effect.gen(function* status() {
            const intent = yield* read(`deployments/${id}`, Intent);

            return intent === undefined ? undefined : yield* reconcile(intent);
          })
        ),
      users: read("active", Manifest).pipe(
        Effect.map((active) => usersOf(active?.access))
      ),
    };
  }
);

export type DeploymentService<R = never> = Effect.Success<
  ReturnType<typeof deploymentService<R>>
>;
