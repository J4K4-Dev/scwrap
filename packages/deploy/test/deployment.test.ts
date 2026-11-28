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

const Labels = Scraper.make("labels", {
  error: Schema.Never,
  input: Schema.Struct({ label: Schema.NonEmptyString }),
  output: Schema.String,
});

const LabelsLive = Scraper.layer(Labels, ({ label }) =>
  Depth.use((depth) => Effect.succeed([`${label} at ${depth}`]))
);

const LabelsRunner = Deployment.runner({
  implementation: LabelsLive,
  scraper: Labels,
  services: Layer.succeed(Depth, 10),
});

const SessionRunner = Deployment.runner({
  implementation: LabelsLive,
  scraper: Labels,
  services: ({ endpoint }) => Layer.succeed(Depth, endpoint.length),
});

const itemsOf = (items: AsyncIterable<unknown>) =>
  Stream.runCollect(Stream.fromAsyncIterable(items, String));

it.effect("provides Worker capabilities and emits serialized output", () =>
  Effect.gen(function* workerOutput() {
    expect(
      yield* Stream.runCollect(WorkerRelease.stream({ offset: 2.5 }))
    ).toEqual([{ depthKm: "12.5" }]);
  })
);

it.effect("runs a runner on a Layer of services without a browser", () =>
  Effect.gen(function* plainRunner() {
    expect(LabelsRunner.browser).toBe(false);
    expect(
      yield* itemsOf(LabelsRunner.run({ label: "a" }, { endpoint: "unused" }))
    ).toEqual(["a at 10"]);
  })
);

it.effect("builds a browser runner's services from the Run's session", () =>
  Effect.gen(function* sessionRunner() {
    expect(SessionRunner.browser).toBe("browser-use");
    expect(
      Deployment.runner({
        browser: "browser-run",
        implementation: LabelsLive,
        scraper: Labels,
        services: () => Layer.succeed(Depth, 1),
      }).browser
    ).toBe("browser-run");
    expect(
      yield* itemsOf(
        SessionRunner.run({ label: "a" }, { endpoint: "wss://session" })
      )
    ).toEqual(["a at 13"]);
  })
);

it("rejects a runner that misses a Capability or runs another Scraper at compile time", () => {
  const missingCapability = () =>
    Deployment.runner({
      implementation: LabelsLive,
      scraper: Labels,
      // @ts-expect-error -- LabelsLive needs Depth, which these services do not provide
      services: Layer.empty,
    });

  const anotherScraper = () =>
    Deployment.node({
      module: import.meta.url,
      // @ts-expect-error -- LabelsRunner runs Labels, not Depths
      runner: Promise.resolve({ default: LabelsRunner }),
      scraper: Depths,
    });

  expect(missingCapability).toBeTypeOf("function");
  expect(anotherScraper).toBeTypeOf("function");
});
