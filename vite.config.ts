import { defineConfig, type Plugin } from "vite";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import path from "node:path";
import react from "@vitejs/plugin-react-swc";
import { componentTagger } from "lovable-tagger";
import viteCompression from "vite-plugin-compression";

const ROOT_DIR = fileURLToPath(new URL(".", import.meta.url));
const PUBLIC_DIR = path.join(ROOT_DIR, "public");
// Directories under public/ served directly by Nginx/API and intentionally excluded from Vite builds
const BUILD_EXCLUDED_PUBLIC_ENTRIES = new Set(["az", "index.html"]);

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".jsonl": "application/x-ndjson; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".yaml": "text/yaml; charset=utf-8",
  ".yml": "text/yaml; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
};

function createAzPreviewMiddleware() {
  const azRoot = path.join(PUBLIC_DIR, "az");
  return (req: { url?: string }, res: { statusCode: number; setHeader: (k: string, v: string) => void; end: (b?: string | Buffer) => void }, next: () => void) => {
    const rawUrl = (req.url || "").split("?")[0];
    if (rawUrl === "/az") {
      res.statusCode = 301;
      res.setHeader("Location", "/az/");
      res.end();
      return;
    }
    if (!rawUrl.startsWith("/az/")) return next();

    const rel = decodeURIComponent(rawUrl.slice("/az/".length));
    if (rel.includes("..") || rel.split("/").some((seg) => seg.startsWith("."))) {
      res.statusCode = 403;
      res.end("Forbidden");
      return;
    }
    let target = path.resolve(azRoot, rel);
    if (target !== azRoot && !target.startsWith(azRoot + path.sep)) {
      res.statusCode = 403;
      res.end("Forbidden");
      return;
    }
    if (fs.existsSync(target) && fs.statSync(target).isDirectory()) {
      const idx = path.join(target, "index.html");
      if (fs.existsSync(idx)) target = idx;
      else return next();
    }
    if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
      res.statusCode = 404;
      res.end("Not found");
      return;
    }
    const ext = path.extname(target).toLowerCase();
    res.setHeader("Content-Type", MIME_TYPES[ext] || "application/octet-stream");
    res.setHeader("Cache-Control", "no-cache, must-revalidate");
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.end(fs.readFileSync(target));
  };
}

function decoupledAzPublicPlugin(): Plugin {
  let outDir = path.join(ROOT_DIR, "dist");
  return {
    name: "alazab-decoupled-public-copy",
    configResolved(config) {
      outDir = path.resolve(config.root, config.build.outDir);
    },
    configurePreviewServer(server) {
      server.middlewares.use(createAzPreviewMiddleware());
    },
    closeBundle() {
      if (!fs.existsSync(PUBLIC_DIR)) return;
      fs.mkdirSync(outDir, { recursive: true });
      for (const entry of fs.readdirSync(PUBLIC_DIR, { withFileTypes: true })) {
        if (BUILD_EXCLUDED_PUBLIC_ENTRIES.has(entry.name)) continue;
        const src = path.join(PUBLIC_DIR, entry.name);
        const dest = path.join(outDir, entry.name);
        fs.cpSync(src, dest, { recursive: true, force: true });
      }
      // Guarantee dist/az is never left behind from earlier builds
      const staleAz = path.join(outDir, "az");
      if (fs.existsSync(staleAz)) {
        fs.rmSync(staleAz, { recursive: true, force: true });
      }
    },
  };
}

export default defineConfig(({ mode }) => ({
  server: {
    host: "::",
    port: 8080,
  },
  plugins: [
    react(),
    decoupledAzPublicPlugin(),
    mode === "development" && componentTagger(),
    mode === "production" && viteCompression({ algorithm: "gzip", ext: ".gz" }),
    mode === "production" && viteCompression({ algorithm: "brotliCompress", ext: ".br" }),
  ].filter(Boolean),
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
  build: {
    copyPublicDir: false,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes("node_modules")) return undefined;
          if (id.includes("react-dom") || id.includes("react-router") || id.includes("/react/")) {
            return "vendor-react";
          }
          if (id.includes("@radix-ui")) return "vendor-radix";
          if (id.includes("@supabase")) return "vendor-supabase";
          if (id.includes("framer-motion")) return "vendor-motion";
          if (id.includes("recharts") || id.includes("d3-")) return "vendor-charts";
          if (id.includes("lucide-react")) return "vendor-icons";
          if (id.includes("@tanstack")) return "vendor-query";
          if (id.includes("zod") || id.includes("react-hook-form") || id.includes("@hookform")) {
            return "vendor-forms";
          }
          return undefined;
        },
      },
    },
  },
}));
