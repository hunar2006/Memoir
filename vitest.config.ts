import { defineConfig } from "vitest/config";

// Windows runners time out under CPU contention (git and SQLite child
// processes, file locks), so they run fewer files at once with longer limits.
const windows = process.platform === "win32";

export default defineConfig({
  test: {
    ...(windows
      ? { maxWorkers: 2, testTimeout: 30_000, hookTimeout: 30_000 }
      : {}),
  },
});
