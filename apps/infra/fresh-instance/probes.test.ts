import { expect, it } from "@effect/vitest";
import { createDeployer } from "@scwrap/deploy/client";
import { sharedImportsOf } from "@scwrap/deploy/protocol";
import { Effect, Redacted } from "effect";

import freshProbes from "./catalog.ts";

const deployer = createDeployer({
  instance: "https://instance.example",
  token: Redacted.make("unused"),
});

it.effect.each(freshProbes.map((release) => [release.id, release] as const))(
  "bundles the %s Capability probe as a Worker release that links Effect from scwrap-sdk.mjs",
  ([, release]) =>
    Effect.gen(function* bundles() {
      const { artifact, inputs } = yield* deployer.prepare(release);

      expect(
        inputs.filter((input) => /node_modules\/effect\//u.test(input))
      ).toEqual([]);
      expect(sharedImportsOf(artifact.code).has("Scraper")).toBe(true);
    }),
  60_000
);
