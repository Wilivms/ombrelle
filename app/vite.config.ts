import { defineConfig } from "vite";

export default defineConfig({
  // contract ids come from ../deployments, the same files the services read
  server: { fs: { allow: [".."] } },
  // the wallet SDKs expect Node's `global`
  define: { global: "globalThis" },
  build: { target: "es2022", chunkSizeWarningLimit: 3000 },
});
