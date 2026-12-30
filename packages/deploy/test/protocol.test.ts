import { expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";

import packageJson from "../package.json" with { type: "json" };
import {
  Artifact,
  ConnectionSecret,
  DeploymentCommand,
  effectVersion,
} from "../src/protocol.js";

it("accepts only a dashboard HTTPS origin for Surfsky", () => {
  const decode = Schema.decodeUnknownSync(ConnectionSecret.surfsky);
  const key = "fixture";
  const origin = "https://de-1.api.surfsky.io";

  expect(decode({ key, url: `${origin}/` })).toEqual({ key, url: origin });

  for (const url of [
    undefined,
    "http://api.surfsky.io",
    "https://surfsky.io",
    "https://user@api.surfsky.io",
    "https://other.test/api.surfsky.io",
    `${origin}.example.org`,
    `${origin}:443`,
    `${origin}/scrape`,
    `${origin}/..`,
    `${origin}?query`,
    `${origin}#fragment`,
  ]) {
    expect(() => decode({ key, url })).toThrow();
  }
});

const worker = {
  code: "export const revision = 'v1';",
  digest: "a".repeat(64),
  effectVersion: "4.2.0",
  id: "earthquakes",
  revision: "v1",
  sdkVersion: "0.5.0",
};

it.effect(
  "accepts Worker artifacts of this SDK version and the previous one",
  () =>
    Effect.gen(function* compatibleArtifacts() {
      const decode = Schema.decodeUnknownEffect(Artifact, {
        onExcessProperty: "error",
      });

      expect(yield* decode(worker)).toEqual(worker);
      expect(yield* decode({ ...worker, sdkVersion: "0.4.0" })).toEqual({
        ...worker,
        sdkVersion: "0.4.0",
      });

      for (const invalid of [
        { ...worker, sdkVersion: "0.3.0" },
        { ...worker, effectVersion: "4.0.4" },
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

it("announces the Effect version the deployment SDK is built against", () => {
  expect(effectVersion).toBe(packageJson.peerDependencies.effect);
});
