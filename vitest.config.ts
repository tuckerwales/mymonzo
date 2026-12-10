import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // The database tests share TEST_DATABASE_URL and reset its schema, so files run one at a time.
    fileParallelism: false,
  },
});
