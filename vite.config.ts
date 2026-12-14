import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  root: "web",
  plugins: [react()],
  build: {
    outDir: "../dist/web",
    emptyOutDir: true,
  },
  server: {
    host: "0.0.0.0",
    port: 5173,
    // The API server accepts only allowed Host/Origin values. When using this dev server, start
    // the API with AIORG_ALLOWED_HOSTS=localhost:5173 so proxied requests are accepted.
    proxy: {
      "/api": "http://127.0.0.1:8787",
    },
  },
});
