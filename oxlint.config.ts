import rules from "@scwrap/oxlint-rules";
import { defineConfig } from "oxlint";

export default defineConfig({
  extends: [rules],
  ignorePatterns: [
    ".amp/**",
    ".claude/**",
    ".cursor/**",
    "scripts/hooks/**",
    "packages/oxlint-rules/src/anti-slop/**",
  ],
});
