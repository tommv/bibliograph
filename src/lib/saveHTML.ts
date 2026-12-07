import { saveAs } from "file-saver";
import Graph from "graphology";

import { ExportOptions } from "./saveHelpers";
import { StandaloneExportPayload } from "./standaloneTypes";

const DEFAULT_LABEL_DENSITY_LEVEL = 50;
const DEFAULT_LABEL_SIZE_LEVEL = 100;

function serializeForInlineScript(data: unknown): string {
  return JSON.stringify(data)
    .replace(/</g, "\\u003c")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function buildStandaloneHtml(payload: StandaloneExportPayload, jsBundle: string, cssBundle: string): string {
  const safeCss = cssBundle.replace(/<\/style/gi, "<\\/style");
  const safeJs = jsBundle.replace(/<\/script/gi, "<\\/script");
  const safeData = serializeForInlineScript(payload);

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Bibliograph</title>
    <style id="bibliograph-standalone-css">${safeCss}</style>
  </head>
  <body>
    <div id="root"></div>
    <script>window.__BIBLIOGRAPH_EXPORT__ = ${safeData};</script>
    <script id="bibliograph-standalone-js">${safeJs}</script>
  </body>
</html>
`;
}

async function getStandaloneAssets(): Promise<{ standaloneJs: string; standaloneCss: string }> {
  const embeddedJs = document.getElementById("bibliograph-standalone-js")?.textContent || "";
  const embeddedCss = document.getElementById("bibliograph-standalone-css")?.textContent || "";
  if (embeddedJs) {
    return { standaloneJs: embeddedJs, standaloneCss: embeddedCss };
  }

  if (import.meta.env.DEV) {
    const response = await fetch(`/__bibliograph_standalone_assets.json?t=${Date.now()}`);
    if (response.ok) {
      return response.json();
    }
  }

  return import("virtual:standalone-viz");
}

export async function buildHTMLString(graph: Graph, options: ExportOptions = {}): Promise<string> {
  const { standaloneJs, standaloneCss } = await getStandaloneAssets();

  const rawVisibleFields = graph.getAttribute("allVisibleFields");
  const allVisibleFields: string[] =
    rawVisibleFields instanceof Set
      ? Array.from(rawVisibleFields)
      : Array.isArray(rawVisibleFields)
        ? rawVisibleFields
        : [];

  const exportedGraph = graph.export();
  if (exportedGraph.attributes && "allVisibleFields" in exportedGraph.attributes) {
    const restAttributes = { ...exportedGraph.attributes };
    delete restAttributes.allVisibleFields;
    exportedGraph.attributes = restAttributes;
  }

  const payload: StandaloneExportPayload = {
    graph: exportedGraph,
    allVisibleFields,
    filters: options.filters || { openAlex: {}, custom: {} },
    customFields: options.customFields || {},
    source: options.source,
    extractedAt: options.extractedAt ? options.extractedAt.toISOString() : undefined,
    initialState: {
      labelDensityLevel: options.labelDensityLevel ?? DEFAULT_LABEL_DENSITY_LEVEL,
      labelSizeLevel: options.labelSizeLevel ?? DEFAULT_LABEL_SIZE_LEVEL,
      hiddenPartitions: options.hiddenPartitions ? Array.from(options.hiddenPartitions) : [],
      showHeatmap: !!options.showHeatmap,
      showGrid: !!options.showGrid,
    },
  };

  return buildStandaloneHtml(payload, standaloneJs, standaloneCss);
}

export async function saveHTML(graph: Graph, fileName: string, options: ExportOptions = {}): Promise<void> {
  const html = await buildHTMLString(graph, options);
  saveAs(new Blob([html], { type: "text/html;charset=utf-8" }), fileName);
}
