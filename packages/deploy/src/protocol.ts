// oxlint-disable typescript/no-deprecated -- This module implements or exercises the deprecated Node release API until @scwrap/deploy 0.5.0 removes it.
import { Effect, Schema } from "effect";

export const sdkVersion = "0.4.0";

const previousSdkVersion = "0.3.0";

export const effectVersion = "4.0.5";

export const sharedModule = "scwrap-sdk.mjs";

export const defaultRunDurationMillis = 10 * 60 * 1000;

export const maxRunDurationMillis = 14 * 60 * 1000;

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
  sdkVersion: Schema.Literals([sdkVersion, previousSdkVersion]),
};

export const Artifact = Schema.Union([
  Schema.Struct({
    ...artifactFields,
    nodeCode: Schema.optionalKey(Schema.Never),
    nodeDigest: Schema.optionalKey(Schema.Never),
  }),
  Schema.Struct({
    ...artifactFields,
    /** @deprecated -- Instances refuse Node artifacts; removed in @scwrap/deploy 0.5.0. */
    nodeCode: Schema.NonEmptyString,
    /** @deprecated -- Instances refuse Node artifacts; removed in @scwrap/deploy 0.5.0. */
    nodeDigest: Digest,
  }),
]);

export const ReleaseIdentity = Schema.Struct({
  digest: Digest,
  id: Id,
  isolation: Schema.optionalKey(Schema.Literals(["dynamic-worker", "shared"])),
  /** @deprecated -- Instances install no Node releases; removed in @scwrap/deploy 0.5.0. */
  nodeDigest: Schema.optionalKey(Digest),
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

export const RemovalCommand = Schema.Struct({
  ...commandFields,
  remove: Id,
});

export const RollbackCommand = Schema.Struct({
  ...commandFields,
  revision: Schema.optionalKey(Schema.NonEmptyString),
  rollback: Id,
});

export const PlatformRollbackCommand = Schema.Struct({
  ...commandFields,
  rollbackPlatform: Schema.NullOr(Digest),
});

export const Incompatibility = Schema.Struct({
  digest: Digest,
  id: Id,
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
        /\bexport\s+(?:const|let|var|function\*?|async\s+function\*?|class)\s+(?<name>[\w$]+)/gu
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
  Schema.Struct({ count: Schema.Int, scraper: Id })
);

export const DeploymentState = Schema.Struct({
  activeRuns: Schema.optionalKey(Schema.NullOr(ActiveRuns)),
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
