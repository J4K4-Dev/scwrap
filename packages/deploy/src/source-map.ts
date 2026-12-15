// @effect-diagnostics nodeBuiltinImport:off -- esbuild loads files from the local project.
import { readFile, realpath } from "node:fs/promises";
import path from "node:path";

import { Effect, Schema } from "effect";
import type { Plugin } from "esbuild";

import { isProjectSource } from "./protocol.js";

const ExternalMap = Schema.fromJsonString(
  Schema.Struct({
    mappings: Schema.String,
    sources: Schema.Array(Schema.String),
    version: Schema.Literal(3),
  })
);

const withoutFifthVlq = (mappings: string) =>
  mappings.replaceAll(
    /(?<position>(?:[g-z0-9+/]*[A-Za-f]){4})[g-z0-9+/]*[A-Za-f]/gu,
    "$<position>"
  );

export const projectSources = (root: string) => {
  const files = new Map<string, string>();

  const plugin: Plugin = {
    name: "scwrap-project-sources",
    setup(builder) {
      builder.onLoad(
        { filter: /\.[cm]?[jt]sx?$/u, namespace: "file" },
        // @effect-diagnostics-next-line asyncFunction:off -- esbuild's file loader is Promise-based.
        async ({ path: file }) => {
          const text = await readFile(file, "utf-8");
          const relative = path.relative(root, file).split(path.sep).join("/");

          if (isProjectSource(relative) && (await realpath(file)) === file) {
            files.set(relative, text);
          }

          const ignoreUpstreamMap =
            "\n//# sourceMappingURL=https://invalid.invalid/";

          return {
            contents: text.includes("sourceMappingURL")
              ? text + ignoreUpstreamMap
              : text,
            loader: "default",
            resolveDir: path.dirname(file),
          };
        }
      );
    },
  };

  const encode = (raw: string) =>
    Schema.decodeEffect(ExternalMap)(raw).pipe(
      Effect.map(({ mappings, sources, version }) => {
        const sourcesContent: (string | null)[] = [];

        const paths = sources.map((source, index) => {
          const content = files.get(source);
          sourcesContent.push(content ?? null);

          return content === undefined ? `excluded/${index}` : source;
        });

        return JSON.stringify({
          mappings: withoutFifthVlq(mappings),
          names: [],
          sources: paths,
          sourcesContent,
          version,
        });
      })
    );

  return { encode, outfile: path.join(root, "scwrap-release.js"), plugin };
};
