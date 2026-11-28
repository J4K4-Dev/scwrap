import type { Plugin } from "vitepress";

const isBareImport = (id: string) => /^[\w@]/u.test(id);

export const resolveGuideImportsFromApp = (
  guideDirectory: string,
  appImporter: string
): Plugin => ({
  enforce: "pre",
  name: "scwrap-guide-imports",
  // @effect-diagnostics-next-line asyncFunction:off -- Vite plugin hooks are Promise APIs outside any Effect program
  async resolveId(id, importer, options) {
    if (importer?.startsWith(guideDirectory) !== true || !isBareImport(id)) {
      return null;
    }

    return await this.resolve(id, appImporter, { ...options, skipSelf: true });
  },
});
