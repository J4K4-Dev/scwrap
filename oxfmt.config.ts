import { defineConfig } from "oxfmt";

export default defineConfig({
  endOfLine: "lf",
  ignorePatterns: ["docs/**"],
  printWidth: 80,
  proseWrap: "never",
  singleQuote: false,
  sortImports: true,
  tabWidth: 2,
  trailingComma: "es5",
  useTabs: false,
});
