import rules from "@scwrap/oxlint-rules";
import { defineConfig } from "oxlint";

export default defineConfig({
  extends: [rules],
  ignorePatterns: [
    ".agent_sources/**",
    "**/dist/**",
    "**/.alchemy/**",
    "node_modules/**",
    ".amp/**",
    ".claude/**",
    ".cursor/**",
    "scripts/hooks/**",
    "packages/oxlint-rules/src/anti-slop/**",
  ],
});
