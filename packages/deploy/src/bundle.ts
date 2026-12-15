import { Effect, Path, Predicate, Schema } from "effect";

import { prepare } from "./client.js";
import type { BundlePackage, SourceMaps } from "./protocol.js";
import {
  Artifact,
  DeploymentFailure,
  digest,
  validateBundle,
} from "./protocol.js";

const branch = {
  children: Schema.Array(Schema.Unknown),
  name: Artifact.fields.id,
};

const isCollection = Schema.is(
  Schema.Struct({ ...branch, _tag: Schema.Literal("Collection") })
);

const isFolder = Schema.is(
  Schema.Struct({ ...branch, _tag: Schema.Literal("Folder") })
);

const isWorker = Schema.is(
  Schema.Struct({
    id: Artifact.fields.id,
    maxRunDuration: Schema.optional(Schema.Number),
    module: Schema.String.check(Schema.isPattern(/^file:\/\//u)),
    revision: Schema.NonEmptyString,
    stream: Schema.declare(Predicate.isFunction),
  })
);

const failure = (cause: unknown) =>
  new DeploymentFailure({ reason: String(cause) });

const load = (url: string) =>
  Effect.tryPromise({
    catch: failure,
    // oxlint-disable-next-line typescript/promise-function-async, anti-slop/no-unknown-returns -- Decode the module namespace at the import boundary.
    try: (): Promise<unknown> => import(url),
  }).pipe(
    Effect.flatMap(
      Schema.decodeUnknownEffect(Schema.Record(Schema.String, Schema.Unknown))
    ),
    Effect.mapError(failure)
  );

const buildCollections = Effect.fn("Deployment.buildBundle")(
  function* buildCollections(entry: string, withMaps: boolean) {
    const path = yield* Path.Path;
    const root = withMaps ? path.dirname(path.resolve(entry)) : undefined;

    const releases: (typeof SourceMaps.Type.releases)[number][] = [];

    const url = yield* path
      .toFileUrl(path.resolve(entry))
      .pipe(Effect.mapError(failure));

    const exports = yield* load(url.href);
    const collections: string[] = [];
    const bundles: (typeof BundlePackage.Type.bundles)[number][] = [];
    const ancestors = new Set<unknown>();

    const visit = function* visit(
      parent: string,
      children: readonly unknown[]
    ): Effect.fn.Return<void, DeploymentFailure> {
      const names = new Set<string>();

      for (const child of children) {
        const folder = isFolder(child);

        if (!folder && !isWorker(child)) {
          return yield* new DeploymentFailure({
            reason: `Expected a Folder or Worker under ${parent}`,
          });
        }

        const name = folder ? child.name : child.id;
        const fullPath = `${parent}/${name}`;

        if (names.has(name)) {
          return yield* new DeploymentFailure({
            reason: `Duplicate entry: ${fullPath}`,
          });
        }

        names.add(name);

        if (folder) {
          if (ancestors.has(child)) {
            return yield* new DeploymentFailure({
              reason: `Folder cycle: ${fullPath}`,
            });
          }

          ancestors.add(child);
          yield* visit(fullPath, child.children);
          ancestors.delete(child);
        } else {
          const module = yield* load(child.module);

          if (module.default !== child) {
            return yield* new DeploymentFailure({
              reason: `${fullPath} must be the default export of its module`,
            });
          }

          const { artifact, sourceMap } = yield* prepare(child, root).pipe(
            Effect.mapError(failure)
          );

          bundles.push({ artifact, path: fullPath });

          if (sourceMap !== undefined) {
            releases.push({
              artifactDigest: artifact.digest,
              map: sourceMap,
              mapDigest: yield* digest(sourceMap),
              path: fullPath,
            });
          }
        }
      }

      return undefined;
    };

    for (const [key, value] of Object.entries(exports)) {
      if (!isCollection(value)) {
        return yield* new DeploymentFailure({
          reason: `Expected a Collection at export ${key}`,
        });
      }

      collections.push(value.name);
      yield* visit(value.name, value.children);
    }

    if (collections.length === 0) {
      return yield* new DeploymentFailure({
        reason: `${entry} exports no Collections`,
      });
    }

    const pkg: typeof BundlePackage.Type = { bundles, collections, version: 1 };
    yield* validateBundle(pkg);

    return { package: pkg, sourceMaps: { releases, version: 1 as const } };
  }
);

export const buildBundle = (entry: string) =>
  buildCollections(entry, false).pipe(Effect.map((result) => result.package));

export const buildBundleWithSourceMaps = (entry: string) =>
  buildCollections(entry, true);
