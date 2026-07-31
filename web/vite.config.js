import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
// Dev server proxies API, WebSocket, and tile requests to the menara backend so
// the browser talks to a single origin (matching production, where FastAPI
// serves the built dist and these same paths).
export default defineConfig({
    plugins: [react()],
    build: {
        outDir: "dist",
        emptyOutDir: true,
    },
    server: {
        proxy: {
            "/api": { target: "http://localhost:8000", changeOrigin: true },
            "/tiles": { target: "http://localhost:8000", changeOrigin: true },
            // WebSocket: use an http:// target with ws:true (the robust form — a
            // ws:// target upgrades unreliably across Vite versions).
            "/ws": { target: "http://localhost:8000", changeOrigin: true, ws: true },
        },
    },
});
