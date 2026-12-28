import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { resolve } from "node:path";

// Build the canvas UI as one self-executing IIFE bundle + one CSS file,
// so the MORI shell (official pages) can load it via plain <script>/<link>.
export default defineConfig({
  plugins: [react()],
  define: {
    "process.env.NODE_ENV": JSON.stringify("production"),
  },
  build: {
    outDir: "../public/official",
    emptyOutDir: false,
    cssCodeSplit: false,
    lib: {
      entry: resolve(process.cwd(), "src/main.jsx"),
      name: "MoriCanvasUI",
      formats: ["iife"],
      fileName: () => "mori-canvas-ui.js",
    },
    rollupOptions: {
      output: { assetFileNames: "mori-canvas-ui[extname]" },
    },
  },
});