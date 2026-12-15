import { NodeServices } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { Effect, FileSystem, Schema, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { buildBundle, buildBundleWithSourceMaps } from "../src/bundle.js";
import { digest } from "../src/protocol.js";

const decode = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      mappings: Schema.NonEmptyString,
      names: Schema.Tuple([]),
      sources: Schema.Array(Schema.String),
      sourcesContent: Schema.Array(Schema.NullOr(Schema.String)),
      version: Schema.Literal(3),
    })
  ),
  { onExcessProperty: "error" }
);

it.effect(
  "maps a minified stack to project TypeScript without changing release bytes",
  () =>
    Effect.gen(function* stack() {
      const fs = yield* FileSystem.FileSystem;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const dir = yield* fs.makeTempDirectoryScoped();
      const root = `${dir}/project`;
      const entry = `${root}/index.ts`;
      yield* fs.makeDirectory(`${root}/node_modules/lib`, { recursive: true });
      yield* fs.writeFileString(
        `${root}/node_modules/lib/index.mjs`,
        'export const vendorName = () => "vendor-only";'
      );
      yield* fs.writeFileString(
        `${dir}/outside.mjs`,
        'export const outside = () => "outside-only";'
      );
      yield* fs.symlink(`${dir}/outside.mjs`, `${root}/linked.mjs`);
      yield* fs.writeFileString(
        `${root}/unsafe name.mjs`,
        'export const unsafe = () => "unsafe-only";'
      );
      yield* fs.writeFileString(
        entry,
        `import worker from "./worker.ts";
      export const collection = { _tag: "Collection", name: "news", children: [worker] };`
      );

      const worker = `import { vendorName } from "./node_modules/lib/index.mjs";
import { outside } from "./linked.mjs";
import { unsafe } from "./unsafe name.mjs";
function stream(): never {
  throw new Error(vendorName() + outside() + unsafe());
}
export default { id: "item", module: import.meta.url, revision: "v1", stream };
//# sourceMappingURL=forged.map`;

      yield* fs.writeFileString(
        `${root}/forged.map`,
        JSON.stringify({
          mappings: "AAAA;AAAA;AAAA;AAAA;AAAA",
          names: [],
          sources: ["fake.ts"],
          sourcesContent: ["forged-only"],
          version: 3,
        })
      );
      yield* fs.writeFileString(`${root}/worker.ts`, worker);
      const plain = yield* buildBundle(entry);
      const first = yield* buildBundleWithSourceMaps(entry);
      expect(first.package).toEqual(plain);
      const [bundle] = plain.bundles;
      const [release] = first.sourceMaps.releases;

      if (!bundle || !release) {
        return yield* Effect.die("Expected a mapped release");
      }

      expect(first.sourceMaps).toEqual({
        releases: [
          {
            artifactDigest: bundle.artifact.digest,
            map: release.map,
            mapDigest: yield* digest(release.map),
            path: "news/item",
          },
        ],
        version: 1,
      });
      const map = yield* decode(release.map);
      expect(map.sources).toHaveLength(5);
      expect(map.sources).toContain("worker.ts");
      expect(map.sourcesContent).toHaveLength(map.sources.length);

      for (const [index, source] of map.sources.entries()) {
        if (source === "worker.ts") {
          expect(map.sourcesContent[index]).toBe(worker);
        } else {
          expect(source).toBe(`excluded/${index}`);
          expect(map.sourcesContent[index]).toBeNull();
        }
      }

      yield* fs.writeFileString(`${root}/release.mjs.map`, release.map);
      yield* fs.writeFileString(
        `${root}/release.mjs`,
        `${bundle.artifact.code}\n//# sourceMappingURL=release.mjs.map`
      );

      const handle = yield* spawner.spawn(
        ChildProcess.make(
          "node",
          [
            "--enable-source-maps",
            "--input-type=module",
            "-e",
            'import {stream} from "./release.mjs"; stream();',
          ],
          { cwd: root }
        )
      );

      const output = yield* handle.all.pipe(Stream.decodeText, Stream.mkString);
      expect(yield* handle.exitCode).toBe(1);
      expect(output).toContain("vendor-onlyoutside-onlyunsafe-only");
      expect(output).toContain("worker.ts:5:9");
      yield* fs.writeFileString(`${root}/worker.ts`, `// moved\n${worker}`);
      const second = yield* buildBundleWithSourceMaps(entry);
      expect(second.package).toEqual(plain);
      const [updated] = second.sourceMaps.releases;

      if (!updated) {
        return yield* Effect.die("Missing updated map");
      }

      expect(updated.mapDigest).not.toBe(release.mapDigest);
      expect((yield* decode(updated.map)).sourcesContent).toContain(
        `// moved\n${worker}`
      );

      return yield* Effect.void;
    }).pipe(Effect.provide(NodeServices.layer))
);
