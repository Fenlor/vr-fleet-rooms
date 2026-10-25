import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const server = process.env.VRFLEET_SERVER ?? "http://127.0.0.1:8080";

export default defineConfig({
  plugins: [react()],
  server: {
    host: "127.0.0.1",
    port: 5173,
    // changeOrigin off: the server only accepts cookie requests whose Origin matches the Host they
    // were sent to, so the Host must stay as the browser sent it (the string shorthand rewrites it).
    proxy: {
      "/api": { target: server, changeOrigin: false },
      "/health": { target: server, changeOrigin: false },
      "/ws": { target: server.replace(/^http/, "ws"), ws: true, changeOrigin: false },
    },
  },
});
