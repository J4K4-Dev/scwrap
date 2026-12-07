import { NodeServices } from "@effect/platform-node";
import { Effect, FileSystem, Path, Schema } from "effect";
import type { Digest } from "effect/crypto";

const Module = Schema.Struct({ content: Schema.String, name: Schema.String });

const Prebuilt = Schema.Struct({
  controller: Schema.Struct({ content: Schema.String, digest: Schema.String }),
  platform: Schema.Struct({
    metadata: Schema.Record(Schema.String, Schema.Json),
    modules: Schema.Array(Module),
  }),
});

type PlatformBundle = typeof Prebuilt.Type;

export interface PlatformSource {
  readonly platform: Effect.Effect<
    PlatformBundle["platform"],
    never,
    Digest.Digest
  >;
  readonly controller: Effect.Effect<
    PlatformBundle["controller"],
    never,
    Digest.Digest
  >;
}

export const prebuiltPlatform = (file: URL): PlatformSource => {
  const bundle = Effect.gen(function* read() {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    return yield* fs
      .readFileString(yield* path.fromFileUrl(file))
      .pipe(
        Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(Prebuilt)))
      );
  }).pipe(
    Effect.provide(NodeServices.layer),
    Effect.orDie,
    Effect.cached,
    Effect.runSync
  );

  return {
    controller: bundle.pipe(Effect.map((prebuilt) => prebuilt.controller)),
    platform: bundle.pipe(Effect.map((prebuilt) => prebuilt.platform)),
  };
};
