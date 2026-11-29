import { defineConfig } from "vite";

// Client is a plain Vite build; output goes to dist/client and is served by
// Workers Static Assets (see wrangler.toml [assets]).
export default defineConfig({
  root: "src/client",
  publicDir: "../../public",
  build: {
    outDir: "../../dist/client",
    emptyOutDir: true,
    target: "es2022",
  },
});
