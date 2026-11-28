import { expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";

import { decodeScrapedRecord } from "../src/index.js";

it.effect(
  "keeps a bounded sample of the scraped value rather than the decode issue",
  () =>
    Effect.gen(function* scrapedSample() {
      const body = `source document ${"x".repeat(600)}`;

      const failure = yield* Effect.succeed(body).pipe(
        decodeScrapedRecord(Schema.Finite),
        Effect.flip
      );

      expect(failure._tag).toBe("SchemaDrift");
      expect(failure.sample).toBe(body.slice(0, 500));
    })
);
