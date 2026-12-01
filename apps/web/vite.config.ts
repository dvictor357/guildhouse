import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const api = `http://127.0.0.1:${process.env.COVENANT_HQ_PORT || 4317}`;

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: { host: "127.0.0.1", port: 5173, proxy: { "/api": { target: api, changeOrigin: false } } },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    rolldownOptions: {
      output: {
        // three.js (≈565 kB; R3F registers the whole namespace, so it cannot tree-shake) gets its own
        // long-lived chunk. It is only imported by the lazy hall, so it still loads lazily with it.
        codeSplitting: { groups: [{ name: "three", test: /[\\/]node_modules[\\/]three[\\/]/ }] },
      },
    },
  },
});
