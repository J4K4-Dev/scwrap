import { expect, it } from "@effect/vitest";
import { prepare } from "@scwrap/deploy/client";
import { sharedImportsOf } from "@scwrap/deploy/protocol";
import { Effect } from "effect";

import { fresh } from "./index.ts";

it.effect.each(fresh.children.map((release) => [release.id, release] as const))(
  "bundles %s as a Worker release that links Effect from scwrap-sdk.mjs",
  ([, release]) =>
    Effect.gen(function* bundles() {
      const { artifact, inputs } = yield* prepare(release);

      expect(
        inputs.filter((input) => /node_modules\/effect\//u.test(input))
      ).toEqual([]);
      expect(sharedImportsOf(artifact.code).has("Scraper")).toBe(true);
    }),
  60_000
);
