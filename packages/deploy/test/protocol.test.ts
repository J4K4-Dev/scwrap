import { expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";

import packageJson from "../package.json" with { type: "json" };
import {
  Artifact,
  DeploymentCommand,
  digest,
  effectVersion,
} from "../src/protocol.js";

const worker = {
  code: "export const revision = 'v1';",
  digest: "a".repeat(64),
  effectVersion: "4.0.5",
  id: "earthquakes",
  revision: "v1",
  sdkVersion: "0.4.0",
};

it.effect("requires compatible artifacts and paired Node bytes/digest", () =>
  Effect.gen(function* compatibleArtifacts() {
    const decode = Schema.decodeUnknownEffect(Artifact, {
      onExcessProperty: "error",
    });

    expect(yield* decode(worker)).toEqual(worker);
    expect(yield* decode({ ...worker, sdkVersion: "0.3.0" })).toEqual({
      ...worker,
      sdkVersion: "0.3.0",
    });

    const node = {
      ...worker,
      nodeCode: "export const run = () => [];",
      nodeDigest: "b".repeat(64),
    };

    expect(yield* decode(node)).toEqual(node);

    for (const invalid of [
      { ...worker, nodeCode: node.nodeCode },
      { ...worker, nodeDigest: node.nodeDigest },
      { ...worker, effectVersion: "4.0.4" },
      { ...worker, sdkVersion: "0.2.0" },
      { ...worker, sdkVersion: "0.1.0" },
      { ...worker, digest: "not-a-digest" },
    ]) {
      expect(yield* Effect.isFailure(decode(invalid))).toBe(true);
    }

    expect(
      yield* Schema.decodeUnknownEffect(DeploymentCommand)({
        artifact: worker,
        deploymentId: "deploy-1",
        expectedGeneration: null,
      })
    ).toMatchObject({ deploymentId: "deploy-1", expectedGeneration: null });
  })
);

it.effect("hashes the exact UTF-8 artifact bytes", () =>
  Effect.gen(function* artifactDigest() {
    expect(yield* digest("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    );
    expect(yield* digest("abcd")).not.toBe(yield* digest("abc"));
  })
);

it("announces the Effect version the deployment SDK is built against", () => {
  expect(effectVersion).toBe(
    Schema.decodeUnknownSync(
      Schema.Struct({
        peerDependencies: Schema.Struct({ effect: Schema.String }),
      })
    )(packageJson).peerDependencies.effect
  );
});
