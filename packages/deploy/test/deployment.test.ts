import { expect, it } from "@effect/vitest";
import { Scraper } from "@scwrap/domain";
import { Context, Effect, Layer, Schema, Stream } from "effect";

import { Deployment } from "../src/index.js";

class Depth extends Context.Service<Depth, number>()("test/Depth") {}

const Depths = Scraper.make("depths", {
  error: Schema.Never,
  input: Schema.Struct({ offset: Schema.Finite }),
  output: Schema.Struct({ depthKm: Schema.FiniteFromString }),
});

const DepthsLive = Depths.toLayer(
  Effect.gen(function* depthImplementation() {
    const depth = yield* Depth;

    return {
      depths: ({ offset }) => Stream.succeed({ depthKm: depth + offset }),
    };
  })
);

const WorkerRelease = Deployment.worker({
  implementation: DepthsLive,
  module: import.meta.url,
  revision: "worker-1",
  scraper: Depths,
  services: Layer.succeed(Depth, 10),
});

it.effect("provides Worker capabilities and emits serialized output", () =>
  Effect.gen(function* workerOutput() {
    expect(
      yield* Stream.runCollect(WorkerRelease.stream({ offset: 2.5 }))
    ).toEqual([{ depthKm: "12.5" }]);
  })
);
