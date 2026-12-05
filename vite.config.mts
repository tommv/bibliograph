import react from "@vitejs/plugin-react-swc";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Plugin, build, defineConfig } from "vite";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const VIRTUAL_MODULE_ID = "virtual:standalone-viz";
const RESOLVED_VIRTUAL_MODULE_ID = `\0${VIRTUAL_MODULE_ID}`;

function standaloneVizPlugin(): Plugin {
  let cachedModuleCode: string | null = null;

  async function compileStandaloneBundle(): Promise<string> {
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
    let js = "";
    let css = "";

    for (const item of outputs) {
      if (!("output" in item)) continue;
      for (const chunkOrAsset of item.output) {
        if (chunkOrAsset.type === "chunk" && chunkOrAsset.isEntry) {
          js = chunkOrAsset.code;
        } else if (chunkOrAsset.type === "asset" && chunkOrAsset.fileName.endsWith(".css")) {
          css +=
            typeof chunkOrAsset.source === "string"
              ? chunkOrAsset.source
              : new TextDecoder().decode(chunkOrAsset.source);
        }
      }
    }

    return `export const standaloneJs = ${JSON.stringify(js)};\nexport const standaloneCss = ${JSON.stringify(css)};\n`;
  }

  return {
    name: "standalone-viz-bundle",
    resolveId(id) {
      if (id === VIRTUAL_MODULE_ID) return RESOLVED_VIRTUAL_MODULE_ID;
    },
    async load(id) {
      if (id !== RESOLVED_VIRTUAL_MODULE_ID) return;
      if (cachedModuleCode) return cachedModuleCode;
      const code = await compileStandaloneBundle();
      cachedModuleCode = code;
      return code;
    },
    handleHotUpdate({ server }) {
      cachedModuleCode = null;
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
