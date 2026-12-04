import path from "path"
import tailwindcss from "@tailwindcss/vite"
import react from "@vitejs/plugin-react"
import { defineConfig } from "vite"

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), tailwindcss()],
  envDir: "../",
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
  server: {
    allowedHosts: true,
    // Disable Vite's own CORS middleware: it answers AuthKit preflight OPTIONS
    // without Access-Control-Allow-Origin, blocking the widget's cross-origin
    // token POST. Backend CORS (ALLOWED_ORIGINS) is the single source of truth.
    cors: false,
    // Proxy current REST API calls to the Express backend during local dev.
    proxy: {
      "/api": {
        target: "http://localhost:3001",
        changeOrigin: true,
      },
    },
  },
  build: {
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes("node_modules")) return;
          if (id.includes("@clerk/")) return "vendor-clerk";
          if (id.includes("recharts") || id.includes("d3-")) return "vendor-charts";
          if (id.includes("@tanstack/")) return "vendor-tanstack";
          if (id.includes("@radix-ui/")) return "vendor-radix";
          if (id.includes("lucide-react")) return "vendor-icons";
          if (id.includes("react-dom") || id.includes(`${path.sep}react${path.sep}`) || id.includes("/react/")) return "vendor-react";
        },
      },
    },
  },
})
