import { defineConfig } from "vitest/config";

// Tests live outside the Vite client root (src/client), so pin the root.
export default defineConfig({
  root: ".",
  test: {
    include: ["tests/**/*.test.ts"],
    environment: "node",
  },
});
