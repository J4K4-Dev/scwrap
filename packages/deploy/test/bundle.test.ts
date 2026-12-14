import { NodeServices } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { Effect, FileSystem, Path, Schema } from "effect";

import { buildBundle } from "../src/bundle.js";
import { BundlePackage, digest, validateBundle } from "../src/protocol.js";

it.effect(
  "bundles only exported Collections and isolates same-name Workers",
  () =>
    Effect.gen(function* builds() {
      const fs = yield* FileSystem.FileSystem;

      const dir = yield* fs.makeTempDirectoryScoped({
        directory: import.meta.dirname,
      });

      const paths = yield* Path.Path;

      const fixture = yield* paths.fromFileUrl(
        new URL("fixtures/hn-top.ts", import.meta.url)
      );

      const source = yield* fs.readFileString(fixture);

      yield* fs.writeFileString(`${dir}/first.ts`, source);
      yield* fs.writeFileString(
        `${dir}/second.ts`,
        source.replace("hacker-news.firebaseio.com", "second.example")
      );
      yield* fs.writeFileString(
        `${dir}/collections.ts`,
        `
      import first from "./first.ts";
      import second from "./second.ts";
      const inner = { _tag: "Folder", name: "inner", children: [second] };
      const outer = { _tag: "Folder", name: "outer", children: [inner] };
      export const news = { _tag: "Collection", name: "news", children: [first, outer] };
      export const empty = { _tag: "Collection", name: "empty", children: [] };
      export const unused = { _tag: "Collection", name: "unused", children: [first] };
    `
      );
      yield* fs.writeFileString(
        `${dir}/index.ts`,
        'export { news as alias, empty } from "./collections.ts";'
      );

      const pkg = yield* buildBundle(`${dir}/index.ts`);

      const decoded = yield* Schema.decodeEffect(
        Schema.fromJsonString(BundlePackage)
      )(JSON.stringify(pkg));

      yield* validateBundle(decoded);
      expect(decoded.collections).toEqual(["news", "empty"]);
      expect(decoded.bundles.map(({ path }) => path)).toEqual([
        "news/hn-top",
        "news/outer/inner/hn-top",
      ]);

      for (const { artifact, path } of decoded.bundles) {
        expect(artifact.id).toBe("hn-top");
        expect(artifact.code).toContain("scwrap-sdk.mjs");
        expect(artifact.digest).toBe(yield* digest(artifact.code));
        expect(artifact.code.includes("second.example")).toBe(
          path.includes("outer")
        );
        expect(artifact.code.includes("hacker-news.firebaseio.com")).toBe(
          !path.includes("outer")
        );
      }
    }).pipe(Effect.provide(NodeServices.layer))
);

it.effect("rejects invalid trees before writing a package", () =>
  Effect.gen(function* invalidTrees() {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped();

    for (const [index, children] of [
      "[folder, folder]",
      "[null]",
      "[{ ...folder, name: 'a/b' }]",
      "[folder]",
    ].entries()) {
      const entry = `${dir}/${index}.mjs`;

      yield* fs.writeFileString(
        entry,
        `
        const folder = { _tag: 'Folder', name: 'x', children: [] };
        ${children === "[folder]" ? "folder.children.push(folder);" : ""}
        export const c = { _tag: 'Collection', name: 'news', children: ${children} };
      `
      );
      expect(yield* Effect.isFailure(buildBundle(entry))).toBe(true);
    }
  }).pipe(Effect.provide(NodeServices.layer))
);

it.effect(
  "rejects ambiguous paths, undeclared Collections and modified code",
  () =>
    Effect.gen(function* invalidPackages() {
      const artifact = {
        code: "abc",
        digest:
          "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
        effectVersion: "4.2.0",
        id: "x",
        revision: "v1",
        sdkVersion: "0.5.0",
      } as const;

      const item = { artifact, path: "news/x" };

      const pkg = {
        bundles: [item],
        collections: ["news"],
        version: 1,
      } as const;

      yield* validateBundle(pkg);

      for (const invalid of [
        { ...pkg, collections: ["news", "news"] },
        { ...pkg, bundles: [item, item] },
        { ...pkg, bundles: [{ artifact, path: "news/x/x" }, item] },
        {
          ...pkg,
          bundles: [{ ...item, artifact: { ...artifact, code: "abcd" } }],
        },
        ...["x", "news/../x", "news//x", "other/x", "news/y"].map((path) => ({
          ...pkg,
          bundles: [{ artifact, path }],
        })),
      ]) {
        expect(yield* Effect.isFailure(validateBundle(invalid))).toBe(true);
      }
    })
);
