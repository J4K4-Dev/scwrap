import { NodeServices } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { Effect, FileSystem, Path } from "effect";

import { scraperExample, scraperGuide } from "../src/scraper-guide.js";
import { rowsIn } from "./documented.js";

it.effect(
  "keeps the authoring guide example and Deployment.worker options current",
  () =>
    Effect.gen(function* guideExample() {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;

      expect(
        yield* fs.readFileString(
          yield* path.fromFileUrl(
            new URL("fixtures/build/hn-top.ts", import.meta.url)
          )
        )
      ).toBe(scraperExample);
      expect(scraperGuide).toContain(scraperExample);
      expect(scraperGuide).toContain("@scwrap/platform-apify");

      const options = rowsIn(
        yield* fs.readFileString(
          yield* path.fromFileUrl(
            // oxlint-disable-next-line scwrap-boundaries/test-data-in-fixtures -- The docs are the contract the authoring guide follows, not test data.
            new URL("../../../docs/deploy/releases.md", import.meta.url)
          )
        ),
        "## Deployment.worker",
        "Option"
      ).map(([option]) => option);

      expect(options).toContain("maxRunDuration");
      expect(
        options.filter((option) => !scraperGuide.includes(option ?? ""))
      ).toEqual([]);
    }).pipe(Effect.provide(NodeServices.layer))
);
