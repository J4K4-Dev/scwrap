import { Effect, Schema } from "effect";

export const sdkVersion = "0.1.0";

export const effectVersion = "4.0.5";

export const sharedModule = "scwrap-sdk.mjs";

const Digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));

const Id = Schema.NonEmptyString.check(
  Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/u)
);

const artifactFields = {
  code: Schema.NonEmptyString,
  digest: Digest,
  effectVersion: Schema.Literal(effectVersion),
  id: Id,
  revision: Schema.NonEmptyString,
  sdkVersion: Schema.Literal(sdkVersion),
};

export const Artifact = Schema.Union([
  Schema.Struct({
    ...artifactFields,
    nodeCode: Schema.optionalKey(Schema.Never),
    nodeDigest: Schema.optionalKey(Schema.Never),
  }),
  Schema.Struct({
    ...artifactFields,
    nodeCode: Schema.NonEmptyString,
    nodeDigest: Digest,
  }),
]);

export const ReleaseIdentity = Schema.Struct({
  digest: Digest,
  id: Id,
  nodeDigest: Schema.optionalKey(Digest),
  revision: Schema.NonEmptyString,
});

export const DeploymentCommand = Schema.Struct({
  artifact: Artifact,
  deploymentId: Id,
  expectedGeneration: Schema.NullOr(Digest),
});

export const RemovalCommand = Schema.Struct({
  deploymentId: Id,
  expectedGeneration: Schema.NullOr(Digest),
  remove: Id,
});

export const DeploymentStatus = Schema.Struct({
  deploymentId: Id,
  generation: Schema.NullOr(Digest),
  status: Schema.Literals(["pending", "active"]),
  versionId: Schema.optionalKey(Schema.NonEmptyString),
});

export const DeploymentState = Schema.Struct({
  generation: Schema.NullOr(Digest),
  pendingDeploymentId: Schema.optionalKey(Schema.NullOr(Id)),
  platformDigest: Schema.optionalKey(Schema.NullOr(Digest)),
  releases: Schema.Array(ReleaseIdentity),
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

  return [...new Uint8Array(bytes)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
});
