import {
  DeploymentCommand as ScraperDeploymentCommand,
  RemovalCommand,
  ReleaseIdentity,
  digest,
} from "@scwrap/deploy/protocol";
import { Effect, Schedule, Schema, Semaphore } from "effect";
import { Base64, Hex } from "effect/encoding";

const Module = Schema.Struct({ content: Schema.String, name: Schema.String });

export const PlatformRelease = Schema.Struct({
  assets: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({ content: Schema.String, digest: Schema.String })
    )
  ),
  metadata: Schema.Record(Schema.String, Schema.Json),
  modules: Schema.Array(Module),
});

export class DeploymentError extends Schema.TaggedError<DeploymentError>()(
  "DeploymentError",
  { message: Schema.String, status: Schema.Int }
) {}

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
}

export interface DeploymentArtifacts<R = never> {
  readonly get: DeploymentStore<R>["get"];
  readonly put: (
    key: string,
    value: string | Uint8Array
  ) => Effect.Effect<void, DeploymentError, R>;
}

export interface DeploymentCloud<R = never> {
  readonly current: Effect.Effect<string | null, DeploymentError, R>;
  readonly find: (
    tag: string
  ) => Effect.Effect<string | null, DeploymentError, R>;
  readonly upload: (
    platform: typeof PlatformRelease.Type,
    modules: readonly (typeof Module.Type)[],
    tag: string
  ) => Effect.Effect<string, DeploymentError, R>;
  readonly activate: (
    versionId: string
  ) => Effect.Effect<void, DeploymentError, R>;
  readonly putSecret: (
    name: string,
    value: string
  ) => Effect.Effect<void, DeploymentError, R>;
}

const rotatableSecrets = [
  "BROWSER_USE_API_KEY",
  "RUNNER_ENV",
  "RUNNER_TOKEN",
] as const;

const PlatformDeploymentCommand = Schema.Struct({
  deploymentId: Schema.String,
  expectedGeneration: Schema.NullOr(Schema.String),
  platform: PlatformRelease,
});

const DeploymentCommand = Schema.Union([
  ScraperDeploymentCommand,
  PlatformDeploymentCommand,
  RemovalCommand,
]);

const Manifest = Schema.Struct({
  generation: Schema.NullOr(Schema.String),
  platformKey: Schema.String,
  releases: Schema.Array(ReleaseIdentity),
  versionId: Schema.NullOr(Schema.String),
});

const Intent = Schema.Struct({
  deploymentId: Schema.String,
  fingerprint: Schema.String,
  manifest: Manifest,
  phase: Schema.Literals([
    "prepared",
    "uploading",
    "uploaded",
    "activating",
    "active",
    "rejected",
  ]),
});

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
          name === "installed-releases.mjs" ||
          name.startsWith("release-")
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

    const metadata = { ...platform.metadata, keep_bindings: ["secret_text"] };

    Reflect.deleteProperty(metadata, "migrations");

    return { ...platform, metadata };
  }
);

const retainPlatform = Effect.fn("retainPlatform")(function* retainPlatform<R>(
  submitted: typeof PlatformRelease.Type,
  artifacts: DeploymentArtifacts<R>
) {
  const platform = yield* normalizePlatform(submitted);

  for (const asset of platform.assets ?? []) {
    const bytes = yield* Effect.fromResult(Base64.decode(asset.content)).pipe(
      Effect.mapError(() => invalid("Invalid asset encoding"))
    );

    const hash = yield* Effect.tryPromise({
      catch: () => invalid("Asset digest failed"),
      try: globalThis.crypto.subtle.digest.bind(
        globalThis.crypto.subtle,
        "SHA-256",
        Uint8Array.from(bytes)
      ),
    });

    if (Hex.encode(new Uint8Array(hash)) !== asset.digest) {
      return yield* invalid("Invalid runtime asset digest");
    }

    yield* artifacts.put(`runtime/${asset.digest}`, bytes);
  }

  const key = `platform/${yield* deploymentDigest(JSON.stringify(platform))}.json`;

  yield* artifacts.put(key, JSON.stringify(platform));

  return key;
});

const retainRelease = Effect.fn("retainRelease")(function* retainRelease<R>(
  artifact: typeof ScraperDeploymentCommand.Type.artifact,
  artifacts: DeploymentArtifacts<R>
) {
  if ((yield* deploymentDigest(artifact.code)) !== artifact.digest) {
    return yield* invalid("Invalid release digest");
  }

  const identity: typeof ReleaseIdentity.Type = {
    digest: artifact.digest,
    id: artifact.id,
    revision: artifact.revision,
  };

  const node = yield* Schema.decodeUnknownEffect(
    Schema.Struct({
      nodeCode: Schema.optionalKey(Schema.String),
      nodeDigest: Schema.optionalKey(Schema.String),
    })
  )(artifact).pipe(Effect.mapError(() => invalid("Invalid Node artifact")));

  if (node.nodeCode !== undefined && node.nodeDigest !== undefined) {
    if ((yield* deploymentDigest(node.nodeCode)) !== node.nodeDigest) {
      return yield* invalid("Invalid Node digest");
    }

    yield* artifacts.put(`releases/${node.nodeDigest}.node.mjs`, node.nodeCode);
    Object.assign(identity, { nodeDigest: node.nodeDigest });
  }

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

const platformDigestOf = (platformKey: string) =>
  platformKey.slice("platform/".length, -".json".length);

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
    const modules = [...platform.modules];
    const imports: string[] = [];
    const entries: string[] = [];

    for (const [index, release] of manifest.releases.entries()) {
      const code = yield* verifiedArtifact(
        artifacts,
        `releases/${release.digest}.mjs`,
        release.digest,
        "Release artifact missing"
      );

      if (
        !modules.some(({ name }) => name === `release-${release.digest}.mjs`)
      ) {
        modules.push({ content: code, name: `release-${release.digest}.mjs` });
      }

      imports.push(
        `import * as r${index} from "./release-${release.digest}.mjs";`
      );
      entries.push(
        `${JSON.stringify(release.id)}:{release:r${index},identity:${JSON.stringify(release)}}`
      );
    }

    modules.push({
      content: `${imports.join("\n")}\nexport const installed={${entries.join(",")}};\nexport const runtimeGeneration=${JSON.stringify(manifest.generation)};`,
      name: "installed-releases.mjs",
    });

    return { modules, platform };
  }
);

export const deploymentService = Effect.fn("deploymentService")(
  function* deploymentService<R>(
    state: DeploymentStateStore<R>,
    artifacts: DeploymentArtifacts<R>,
    cloud: DeploymentCloud<R>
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

        const versionId = yield* cloud
          .upload(assembled.platform, assembled.modules, intent.fingerprint)
          .pipe(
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
        yield* cloud.activate(versionId);

        if (
          (yield* currentUntil((version) => version === versionId)) !==
          versionId
        ) {
          return yield* invalid("Activation not yet confirmed", 503);
        }
      }

      intent = { ...intent, phase: "active" };
      yield* state.commit({
        active: JSON.stringify(intent.manifest),
        [`deployments/${intent.deploymentId}`]: JSON.stringify(intent),
        pending: "null",
      });

      return intent;
    });

    const deploy = Effect.fn("Deployment.deploy")(function* deploy(
      body: string
    ) {
      const command = yield* decode(DeploymentCommand, body);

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

      const platformKey =
        "platform" in command
          ? yield* retainPlatform(command.platform, artifacts)
          : active?.platformKey;

      if (platformKey === undefined) {
        return yield* invalid(
          "Initialize platform before deploying scrapers",
          409
        );
      }

      let releases = [...(active?.releases ?? [])];
      const artifact = "artifact" in command ? command.artifact : undefined;

      if (artifact !== undefined) {
        const identity = yield* retainRelease(artifact, artifacts);

        releases = [
          ...releases.filter((release) => release.id !== artifact.id),
          identity,
        ].toSorted((a, b) => a.id.localeCompare(b.id));
      }

      if ("remove" in command) {
        const { remove } = command;

        if (!releases.some((release) => release.id === remove)) {
          return yield* invalid(`${remove} is not installed`, 404);
        }

        releases = releases.filter((release) => release.id !== remove);
      }

      const generation = yield* deploymentDigest(
        JSON.stringify([platformKey, releases])
      );

      const intent: typeof Intent.Type = {
        deploymentId: command.deploymentId,
        fingerprint,
        manifest: { generation, platformKey, releases, versionId: null },
        phase: "prepared",
      };

      yield* state.commit({
        [`deployments/${intent.deploymentId}`]: JSON.stringify(intent),
        pending: JSON.stringify(command.deploymentId),
      });

      return yield* reconcile(intent);
    });

    const rotate = Effect.fn("Deployment.rotate")(function* rotate(
      name: string,
      value: string
    ) {
      if (!rotatableSecrets.some((secret) => secret === name)) {
        return yield* invalid(
          `Only ${rotatableSecrets.join(", ")} can be rotated`,
          404
        );
      }

      if (value === "") {
        return yield* invalid("A secret value cannot be empty");
      }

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

      const rotating = yield* read("rotating", Schema.NullOr(Schema.String));
      const previous = rotating ?? active.versionId;
      const before = yield* cloud.current;

      if (before !== previous && before !== active.versionId) {
        return yield* invalid(
          "Worker changed outside the deployment controller",
          409
        );
      }

      yield* state.put("rotating", JSON.stringify(previous));
      yield* cloud.putSecret(name, value);

      const versionId = yield* currentUntil(
        (version) => version !== null && version !== previous
      );

      if (versionId === null || versionId === previous) {
        return yield* invalid("Rotated version not yet visible", 503);
      }

      yield* state.commit({
        active: JSON.stringify({ ...active, versionId }),
        rotating: "null",
      });

      return { generation: active.generation, name, versionId };
    });

    return {
      catalog: () =>
        lock.withPermit(
          Effect.gen(function* catalog() {
            const active = yield* read("active", Manifest);

            const pending = yield* read(
              "pending",
              Schema.NullOr(Schema.String)
            );

            return {
              generation: active?.generation ?? null,
              pendingDeploymentId: pending ?? null,
              platformDigest: active?.platformKey.slice(9, -5) ?? null,
              releases: active?.releases ?? [],
            };
          })
        ),
      deploy: (body: string) => lock.withPermit(deploy(body)),
      rotate: (name: string, value: string) =>
        lock.withPermit(rotate(name, value)),
      status: (id: string) =>
        lock.withPermit(
          Effect.gen(function* status() {
            const intent = yield* read(`deployments/${id}`, Intent);

            return intent === undefined ? undefined : yield* reconcile(intent);
          })
        ),
    };
  }
);

export type DeploymentService<R = never> = Effect.Success<
  ReturnType<typeof deploymentService<R>>
>;
