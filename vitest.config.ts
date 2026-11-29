import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Tests live outside the Vite client root (src/client), so pin the root.
export default defineConfig({
  root: ".",
  resolve: {
    alias: {
      // The DO class imports the runtime-only "cloudflare:workers"
      // module; substitute a minimal stub under node.
      "cloudflare:workers": fileURLToPath(
        new URL("./tests/helpers/cloudflare-workers-stub.ts", import.meta.url),
      ),
    },
  },
  test: {
    include: ["tests/**/*.test.ts"],
    environment: "node",
  },
});
