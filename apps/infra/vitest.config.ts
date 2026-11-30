import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    exclude: ["src/database-plan.test.ts"],
    include: ["src/*.test.ts", "fresh-instance/*.test.ts"],
    testTimeout: 30_000,
  },
});
