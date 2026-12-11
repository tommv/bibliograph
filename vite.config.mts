import react from "@vitejs/plugin-react-swc";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Plugin, build, defineConfig } from "vite";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const VIRTUAL_MODULE_ID = "virtual:standalone-viz";
const RESOLVED_VIRTUAL_MODULE_ID = `\0${VIRTUAL_MODULE_ID}`;

function standaloneVizPlugin(): Plugin {
  let cachedAssets: { standaloneJs: string; standaloneCss: string } | null = null;

  async function getStandaloneAssets(): Promise<{ standaloneJs: string; standaloneCss: string }> {
    if (cachedAssets) return cachedAssets;

    const prevNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    let output;
    try {
      output = await build({
        configFile: false,
        mode: "production",
        logLevel: "silent",
        define: {
          "process.env.NODE_ENV": JSON.stringify("production"),
        },
        esbuild: {
          jsx: "automatic",
          jsxDev: false,
        },
        plugins: [
          react(),
          {
            name: "stub-standalone-virtual",
            resolveId(id) {
              if (id === VIRTUAL_MODULE_ID) return RESOLVED_VIRTUAL_MODULE_ID;
            },
            load(id) {
              if (id === RESOLVED_VIRTUAL_MODULE_ID) {
                return `export const standaloneJs = ""; export const standaloneCss = "";`;
              }
            },
          },
        ],
        build: {
          write: false,
          emptyOutDir: false,
          cssCodeSplit: false,
          minify: true,
          lib: {
            entry: path.resolve(CURRENT_DIR, "src/standalone.tsx"),
            name: "BibliographStandalone",
            formats: ["iife"],
            fileName: () => "standalone.js",
          },
          rollupOptions: {
            output: {
              inlineDynamicImports: true,
            },
          },
        },
      });
    } finally {
      if (prevNodeEnv === undefined) {
        delete process.env.NODE_ENV;
      } else {
        process.env.NODE_ENV = prevNodeEnv;
      }
    }

    const outputs = Array.isArray(output) ? output : [output];
    let standaloneJs = "";
    let standaloneCss = "";

    for (const item of outputs) {
      if (!("output" in item)) continue;
      for (const chunkOrAsset of item.output) {
        if (chunkOrAsset.type === "chunk" && chunkOrAsset.isEntry) {
          standaloneJs = chunkOrAsset.code;
        } else if (chunkOrAsset.type === "asset" && chunkOrAsset.fileName.endsWith(".css")) {
          standaloneCss +=
            typeof chunkOrAsset.source === "string"
              ? chunkOrAsset.source
              : new TextDecoder().decode(chunkOrAsset.source);
        }
      }
    }

    cachedAssets = { standaloneJs, standaloneCss };
    return cachedAssets;
  }

  return {
    name: "standalone-viz-bundle",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (!req.url || !req.url.startsWith("/__bibliograph_standalone_assets.json")) {
          next();
          return;
        }
        getStandaloneAssets()
          .then((assets) => {
            res.statusCode = 200;
            res.setHeader("Content-Type", "application/json; charset=utf-8");
            res.setHeader("Cache-Control", "no-store");
            res.end(JSON.stringify(assets));
          })
          .catch((err) => next(err));
      });
    },
    resolveId(id) {
      if (id === VIRTUAL_MODULE_ID) return RESOLVED_VIRTUAL_MODULE_ID;
    },
    async load(id) {
      if (id !== RESOLVED_VIRTUAL_MODULE_ID) return;
      const { standaloneJs, standaloneCss } = await getStandaloneAssets();
      return `export const standaloneJs = ${JSON.stringify(standaloneJs)};\nexport const standaloneCss = ${JSON.stringify(standaloneCss)};\n`;
    },
    handleHotUpdate({ server }) {
      cachedAssets = null;
      const mod = server.moduleGraph.getModuleById(RESOLVED_VIRTUAL_MODULE_ID);
      if (mod) {
        server.moduleGraph.invalidateModule(mod);
      }
    },
  };
}

// https://vitejs.dev/config/
export default defineConfig({
  base: "/",
  plugins: [react(), standaloneVizPlugin()],
});
