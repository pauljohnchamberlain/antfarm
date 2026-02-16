import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    exclude: ["tests/agent-cron.test.ts", "tests/model-field-preservation.test.ts"],
  },
});
