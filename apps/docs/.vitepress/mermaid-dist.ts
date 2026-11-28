// @effect-diagnostics-next-line nodeBuiltinImport:off -- VitePress runs this Vite plugin in Node at build time, outside any Effect program
import { readdirSync, readFileSync } from "node:fs";

import type { Plugin } from "vitepress";

const entry = "mermaid.esm.min.mjs";

const chunkDirectory = "chunks/mermaid.esm.min/";

const distDirectory = new URL("./", import.meta.resolve("mermaid"));

const distFiles = () => [
  entry,
  ...readdirSync(new URL(chunkDirectory, distDirectory))
    .filter((file) => file.endsWith(".mjs"))
    .map((file) => `${chunkDirectory}${file}`),
];

export const mermaidFromDist = (): Plugin => {
  const state = { base: "/", ssr: false };

  return {
    apply: "build",
    configResolved: (config) => {
      state.base = config.base;
      state.ssr = config.build.ssr !== false;
    },
    enforce: "pre",
    generateBundle() {
      if (state.ssr) {
        return;
      }

      for (const file of distFiles()) {
        this.emitFile({
          fileName: `mermaid/${file}`,
          source: readFileSync(new URL(file, distDirectory)),
          type: "asset",
        });
      }
    },
    name: "scwrap-mermaid-dist",
    resolveId: (id, _importer, options) =>
      id === "mermaid" && options.ssr !== true
        ? { external: true, id: `${state.base}mermaid/${entry}` }
        : null,
  };
};
