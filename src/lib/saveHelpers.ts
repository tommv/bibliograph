import { saveAs } from "file-saver";
import Graph from "graphology";
import { write } from "graphology-gexf/browser";
import { subgraph } from "graphology-operators";
import { keys, sortBy } from "lodash";

import { DEFAULT_METADATA_COLOR, FIELDS_META } from "./consts";
import { HeatmapLayer, renderHeatmapLayer } from "./getHeatmap";
import { CustomFieldTypes, DataSource, FIELD_IDS, FiltersType } from "./types";
import {
  compactOpenAlexId,
  getEdgeOpacity,
  getProportionalLabelSize,
  getSigmaLabelSettings,
  truncateLabel,
} from "./utils";

export interface ExportOptions {
  hiddenPartitions?: Set<string>;
  showHeatmap?: boolean;
  labelDensityLevel?: number;
  labelSizeLevel?: number;
  filters?: FiltersType;
  customFields?: CustomFieldTypes;
  source?: DataSource;
  extractedAt?: Date;
}

interface PositionedNode {
  id: string;
  x: number;
  y: number;
  size: number;
  color: string;
  label: string | null;
  dataType: string;
}

interface ExportBounds {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

interface LegendEntry {
  color: string;
  label: string;
  details: string;
}

interface FooterLayout {
  height: number;
  dividerY: number;
  paddingX: number;
  fontSize: number;
  detailFontSize: number;
  metaFontSize: number;
  discRadius: number;
  legendItems: { x: number; y: number; color: string; label: string; labelWidth: number; details: string }[];
  metaLines: { x: number; y: number; text: string }[];
}

interface ProjectedScene {
  width: number;
  height: number;
  graphHeight: number;
  exportScale: number;
  nodes: (PositionedNode & { px: number; py: number; radius: number })[];
  nodeById: Map<string, PositionedNode & { px: number; py: number; radius: number }>;
  edges: { source: string; target: string; size: number }[];
  edgeOpacity: number;
  heatmapRect: { canvas: HTMLCanvasElement; x: number; y: number; width: number; height: number } | null;
  labeledNodes: (PositionedNode & { px: number; py: number; radius: number; fontSize: number; displayLabel: string })[];
  footer: FooterLayout | null;
}

const REFERENCE_VIEWPORT_SIZE = 1200;
const SVG_MAX_DIMENSION = 2048;
const PNG_MAX_DIMENSION = 4000;
const A4_SHORT_PT = 595.28;
const A4_LONG_PT = 841.89;
const PDF_MARGIN_PT = 20;
const PDF_DPI = 300;
const DEFAULT_LABEL_DENSITY_LEVEL = 50;
const DEFAULT_LABEL_SIZE_LEVEL = 100;
const PADDING_RATIO = 0.03;
const EXPORT_EDGE_RGB = "60, 60, 60";
// Match Sigma's sub-pixel WebGL feathering on screen, scaling dynamically with edge count:
const EXPORT_MIN_EDGE_OPACITY = 0.008;
const EXPORT_MAX_EDGE_OPACITY = 0.25;
const EXPORT_EDGE_WIDTH_RATIO = 0.12;

let measureContext: CanvasRenderingContext2D | null = null;
function getMeasureContext(): CanvasRenderingContext2D | null {
  if (!measureContext && typeof document !== "undefined") {
    measureContext = document.createElement("canvas").getContext("2d");
  }
  return measureContext;
}

function measureTextWidth(text: string, fontSize: number): number {
  const ctx = getMeasureContext();
  if (ctx) {
    ctx.font = `normal ${fontSize}px Nunito, sans-serif`;
    return ctx.measureText(text).width;
  }
  return text.length * fontSize * 0.55;
}

function wrapTextLines(text: string, maxWidth: number, fontSize: number): string[] {
  if (!text) return [];
  if (measureTextWidth(text, fontSize) <= maxWidth) return [text];

  // Split into wrap-friendly chunks (preserving spaces and URL delimiters like &, /, ?, ,):
  const tokens = text.match(/[^\s&/?,]+[\s&/?,]*/g) || [text];
  const lines: string[] = [];
  let current = "";

  const pushHardWrapped = (token: string): void => {
    let chunk = "";
    for (const ch of token) {
      if (chunk && measureTextWidth(chunk + ch, fontSize) > maxWidth) {
        lines.push(chunk.trimEnd());
        chunk = ch;
      } else {
        chunk += ch;
      }
    }
    current = chunk;
  };

  for (const token of tokens) {
    const candidate = current + token;
    if (measureTextWidth(candidate.trimEnd(), fontSize) <= maxWidth) {
      current = candidate;
    } else {
      if (current.trimEnd()) {
        lines.push(current.trimEnd());
        current = "";
      }
      const trimmedStart = token.trimStart();
      if (measureTextWidth(trimmedStart.trimEnd(), fontSize) <= maxWidth) {
        current = trimmedStart;
      } else {
        pushHardWrapped(trimmedStart);
      }
    }
  }
  if (current.trimEnd()) {
    lines.push(current.trimEnd());
  }
  return lines;
}

function formatExtractionDate(date?: Date): string {
  const d = date || new Date();
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function splitRespectingQuotes(input: string, separator: string): string[] {
  const parts: string[] = [];
  let current = "";
  let inQuotes = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (ch === '"' && input[i - 1] !== "\\") {
      inQuotes = !inQuotes;
      current += ch;
    } else if (ch === separator && !inQuotes) {
      if (current.trim()) parts.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

function formatOqlValue(rawValue: string): string {
  const trimmed = rawValue.trim();
  const compacted = compactOpenAlexId(trimmed);
  if (compacted.startsWith('"') && compacted.endsWith('"')) return compacted;
  if (/\s/.test(compacted)) return `"${compacted}"`;
  return compacted;
}

function formatOqlFilterClause(key: string, rawValue: string): string {
  const orValues = splitRespectingQuotes(rawValue, "|");
  const subClauses = orValues.map((val) => {
    const trimmed = val.trim();
    if (trimmed.startsWith("!")) {
      return `${key} is not ${formatOqlValue(trimmed.slice(1))}`;
    }
    const opMatch = trimmed.match(/^(>=|<=|>|<)(.+)$/);
    if (opMatch) {
      return `${key} ${opMatch[1]} ${formatOqlValue(opMatch[2])}`;
    }
    return `${key} is ${formatOqlValue(trimmed)}`;
  });

  return subClauses.length > 1 ? `(${subClauses.join(" or ")})` : subClauses[0];
}

/**
 * Converts an OpenAlex REST API URL (e.g. `https://api.openalex.org/works?filter=...&search=...`)
 * into a human-readable OpenAlex Query Language (OQL) sentence when canonical OQL
 * was not provided by the API response.
 */
function openAlexUrlToOql(queryUrl: string): string {
  try {
    const url = new URL(queryUrl);
    const directOql = url.searchParams.get("oql");
    if (directOql && directOql.trim()) return directOql.trim();

    const pathSegments = url.pathname.split("/").filter(Boolean);
    const entity = pathSegments[pathSegments.length - 1] || "works";

    const clauses: string[] = [];
    const searchParam = url.searchParams.get("search");
    if (searchParam && searchParam.trim()) {
      clauses.push(`default.search is ${formatOqlValue(searchParam.trim())}`);
    }

    const filterParam = url.searchParams.get("filter");
    if (filterParam && filterParam.trim()) {
      const filterItems = splitRespectingQuotes(filterParam, ",");
      for (const item of filterItems) {
        const colonIdx = item.indexOf(":");
        if (colonIdx <= 0) continue;
        const key = item.slice(0, colonIdx).trim();
        const rawVal = item.slice(colonIdx + 1).trim();
        if (key && rawVal) {
          clauses.push(formatOqlFilterClause(key, rawVal));
        }
      }
    }

    const base = clauses.length > 0 ? `get ${entity} where ${clauses.join(" and ")}` : `get ${entity}`;
    const sortParam = url.searchParams.get("sort");
    if (sortParam && sortParam.trim()) {
      return `${base}; sort by ${sortParam.trim()}`;
    }
    return base;
  } catch {
    return queryUrl;
  }
}

function buildLegendEntries(visibleGraph: Graph, options: ExportOptions): LegendEntry[] {
  const countsByType = new Map<string, number>();
  visibleGraph.forEachNode((_, attrs) => {
    const dataType = typeof attrs.dataType === "string" ? attrs.dataType : "";
    if (dataType) {
      countsByType.set(dataType, (countsByType.get(dataType) || 0) + 1);
    }
  });

  const entries: LegendEntry[] = [];
  const filters = options.filters;
  const orderedFields = ["refs" as const, ...FIELD_IDS.filter((f) => f !== "refs")];

  for (const field of orderedFields) {
    const count = countsByType.get(field) || 0;
    if (count === 0) continue;

    const { color, label } = FIELDS_META[field];
    const threshold = filters?.openAlex[field];
    const nodeUnit = count === 1 ? "node" : "nodes";
    const thresholdText =
      typeof threshold === "number"
        ? field === "records"
          ? `, threshold ≥ ${threshold} ${threshold === 1 ? "citation" : "citations"}`
          : `, threshold ≥ ${threshold}`
        : "";

    entries.push({
      color,
      label,
      details: ` (${count} ${nodeUnit}${thresholdText})`,
    });
  }

  if (options.customFields) {
    sortBy(keys(options.customFields)).forEach((customField, i) => {
      const count = countsByType.get(customField) || 0;
      if (count === 0) return;

      const color = i < DEFAULT_METADATA_COLOR.length ? DEFAULT_METADATA_COLOR[i] : "pink";
      const threshold = filters?.custom[customField];
      const nodeUnit = count === 1 ? "node" : "nodes";
      const thresholdText = typeof threshold === "number" ? `, threshold ≥ ${threshold}` : "";

      entries.push({
        color,
        label: customField,
        details: ` (${count} ${nodeUnit}${thresholdText})`,
      });
    });
  }

  return entries;
}

function layoutFooter(
  width: number,
  exportScale: number,
  legendEntries: LegendEntry[],
  source?: DataSource,
  extractedAt?: Date,
): FooterLayout | null {
  const hasMeta = !!source || !!extractedAt;
  if (legendEntries.length === 0 && !hasMeta) return null;

  const paddingX = 24 * exportScale;
  const paddingTop = 14 * exportScale;
  const paddingBottom = 16 * exportScale;
  const contentWidth = Math.max(100, width - 2 * paddingX);

  const fontSize = 13 * exportScale;
  const detailFontSize = fontSize * 0.78;
  const metaFontSize = 11 * exportScale;
  const discRadius = fontSize * 0.36;
  const discGap = fontSize * 0.45;
  const itemGap = fontSize * 1.4;
  const legendLineHeight = fontSize * 1.55;
  const metaLineHeight = metaFontSize * 1.45;

  let cursorY = paddingTop;
  const legendItems: FooterLayout["legendItems"] = [];

  if (legendEntries.length > 0) {
    let cursorX = paddingX;
    let rowBaselineY = cursorY + fontSize;

    for (const entry of legendEntries) {
      const labelWidth = measureTextWidth(entry.label, fontSize);
      const detailsWidth = measureTextWidth(entry.details, detailFontSize);
      const itemWidth = discRadius * 2 + discGap + labelWidth + detailsWidth;

      if (cursorX > paddingX && cursorX + itemWidth > paddingX + contentWidth) {
        cursorX = paddingX;
        rowBaselineY += legendLineHeight;
      }

      legendItems.push({
        x: cursorX,
        y: rowBaselineY,
        color: entry.color,
        label: entry.label,
        labelWidth,
        details: entry.details,
      });

      cursorX += itemWidth + itemGap;
    }

    cursorY = rowBaselineY + fontSize * 0.55;
  }

  const metaLines: FooterLayout["metaLines"] = [];
  if (hasMeta) {
    if (legendEntries.length > 0) {
      cursorY += metaFontSize * 0.4;
    }

    const rawMetaParts: string[] = [];
    if (source) {
      if (source.type === "openAlex") {
        const oqlQuery = source.oql || openAlexUrlToOql(source.value);
        rawMetaParts.push(`OpenAlex query: ${oqlQuery}`);
      } else {
        rawMetaParts.push(`Source files: ${source.value}`);
      }
    }
    rawMetaParts.push(`Extraction date: ${formatExtractionDate(extractedAt)}`);
    if (source && source.type === "openAlex") {
      rawMetaParts.push(`API URL: ${source.value}`);
    }

    let lineBaselineY = cursorY + metaFontSize;
    for (const part of rawMetaParts) {
      const wrapped = wrapTextLines(part, contentWidth, metaFontSize);
      for (const line of wrapped) {
        metaLines.push({
          x: paddingX,
          y: lineBaselineY,
          text: line,
        });
        lineBaselineY += metaLineHeight;
      }
    }

    cursorY = lineBaselineY - metaLineHeight + metaFontSize * 0.35;
  }

  const height = Math.ceil(cursorY + paddingBottom);
  return {
    height,
    dividerY: 0,
    paddingX,
    fontSize,
    detailFontSize,
    metaFontSize,
    discRadius,
    legendItems,
    metaLines,
  };
}

function getVisibleSubgraph(graph: Graph, hiddenPartitions?: Set<string>): Graph {
  if (!hiddenPartitions || hiddenPartitions.size === 0) return graph;

  const visibleNodes = graph.filterNodes((_, attrs) => !hiddenPartitions.has(attrs.dataType));
  const visibleGraph = subgraph(graph, visibleNodes);
  const graphAttributes = graph.getAttributes();
  for (const key in graphAttributes) {
    visibleGraph.setAttribute(key, graphAttributes[key]);
  }
  return visibleGraph;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function computeGraphBounds(nodes: PositionedNode[], heatmapLayer: HeatmapLayer | null): ExportBounds | null {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;

  for (const node of nodes) {
    if (node.x < minX) minX = node.x;
    if (node.x > maxX) maxX = node.x;
    if (node.y < minY) minY = node.y;
    if (node.y > maxY) maxY = node.y;
  }

  if (heatmapLayer) {
    if (heatmapLayer.bounds.minX < minX) minX = heatmapLayer.bounds.minX;
    if (heatmapLayer.bounds.maxX > maxX) maxX = heatmapLayer.bounds.maxX;
    if (heatmapLayer.bounds.minY < minY) minY = heatmapLayer.bounds.minY;
    if (heatmapLayer.bounds.maxY > maxY) maxY = heatmapLayer.bounds.maxY;
  }

  if (!isFinite(minX) || !isFinite(minY)) return null;

  const rawWidth = maxX - minX;
  const rawHeight = maxY - minY;
  const pad = (Math.max(rawWidth, rawHeight) || 1) * PADDING_RATIO;

  return {
    minX: minX - pad,
    maxX: maxX + pad,
    minY: minY - pad,
    maxY: maxY + pad,
  };
}

function extractVisibleNodes(visibleGraph: Graph): PositionedNode[] {
  const refs: PositionedNode[] = [];
  const others: PositionedNode[] = [];

  visibleGraph.forEachNode((id, attrs) => {
    if (typeof attrs.x !== "number" || typeof attrs.y !== "number" || !isFinite(attrs.x) || !isFinite(attrs.y)) {
      return;
    }
    const item: PositionedNode = {
      id,
      x: attrs.x,
      y: attrs.y,
      size: typeof attrs.size === "number" && isFinite(attrs.size) ? attrs.size : 2,
      color: typeof attrs.color === "string" && attrs.color ? attrs.color : "#999999",
      label: typeof attrs.label === "string" && attrs.label.length > 0 ? attrs.label : null,
      dataType: typeof attrs.dataType === "string" ? attrs.dataType : "",
    };
    if (item.dataType === "refs") refs.push(item);
    else others.push(item);
  });

  // Draw reference nodes underneath colored metadata nodes for cleaner legibility:
  return [...refs, ...others];
}

function projectScene(
  visibleGraph: Graph,
  nodes: PositionedNode[],
  bounds: ExportBounds | null,
  heatmapLayer: HeatmapLayer | null,
  width: number,
  graphHeight: number,
  footer: FooterLayout | null,
  totalEdgeCount: number,
  options: ExportOptions = {},
): ProjectedScene {
  const height = graphHeight + (footer ? footer.height : 0);
  const exportScale = Math.max(width, height) / REFERENCE_VIEWPORT_SIZE;
  const edgeOpacity = getEdgeOpacity(totalEdgeCount, EXPORT_MIN_EDGE_OPACITY, EXPORT_MAX_EDGE_OPACITY);
  const showHeatmap = !!options.showHeatmap;
  const labelDensityLevel = options.labelDensityLevel ?? DEFAULT_LABEL_DENSITY_LEVEL;
  const labelSizeScale = (options.labelSizeLevel ?? DEFAULT_LABEL_SIZE_LEVEL) / 100;

  if (!bounds || nodes.length === 0) {
    return {
      width,
      height,
      graphHeight,
      exportScale,
      nodes: [],
      nodeById: new Map(),
      edges: [],
      edgeOpacity,
      heatmapRect: null,
      labeledNodes: [],
      footer,
    };
  }

  const boundsWidth = bounds.maxX - bounds.minX || 1;
  const boundsHeight = bounds.maxY - bounds.minY || 1;
  const scale = Math.min(width / boundsWidth, graphHeight / boundsHeight);
  const offsetX = (width - boundsWidth * scale) / 2;
  const offsetY = (graphHeight - boundsHeight * scale) / 2;

  const toPxX = (gx: number): number => offsetX + (gx - bounds.minX) * scale;
  const toPxY = (gy: number): number => offsetY + (bounds.maxY - gy) * scale;

  const projectedNodes = nodes.map((node) => ({
    ...node,
    px: toPxX(node.x),
    py: toPxY(node.y),
    radius: Math.max(1, node.size * exportScale),
  }));

  const nodeById = new Map<string, (typeof projectedNodes)[number]>();
  for (const node of projectedNodes) {
    nodeById.set(node.id, node);
  }

  const edges: { source: string; target: string; size: number }[] = [];
  if (!showHeatmap) {
    visibleGraph.forEachEdge((_, attrs, source, target) => {
      if (nodeById.has(source) && nodeById.has(target)) {
        const baseSize = typeof attrs.size === "number" && isFinite(attrs.size) ? attrs.size : 1;
        edges.push({
          source,
          target,
          size: Math.max(0.3, baseSize * EXPORT_EDGE_WIDTH_RATIO * exportScale),
        });
      }
    });
  }

  let heatmapRect: ProjectedScene["heatmapRect"] = null;
  if (showHeatmap && heatmapLayer) {
    const x1 = toPxX(heatmapLayer.bounds.minX);
    const y1 = toPxY(heatmapLayer.bounds.maxY);
    const x2 = toPxX(heatmapLayer.bounds.maxX);
    const y2 = toPxY(heatmapLayer.bounds.minY);
    heatmapRect = {
      canvas: heatmapLayer.canvas,
      x: x1,
      y: y1,
      width: x2 - x1,
      height: y2 - y1,
    };
  }

  // Select labels matching Sigma's label density grid & size threshold:
  const labeledNodes: ProjectedScene["labeledNodes"] = [];
  if (labelDensityLevel > 0) {
    const { labelDensity, labelRenderedSizeThreshold } = getSigmaLabelSettings(labelDensityLevel);
    const maxPerCell = Math.ceil(labelDensity);
    const cellSize = 100 * exportScale;

    if (maxPerCell > 0) {
      const cells = new Map<string, (typeof projectedNodes)[number][]>();
      for (const node of projectedNodes) {
        if (!node.label || node.size < labelRenderedSizeThreshold) continue;
        const cellKey = `${Math.floor(node.px / cellSize)}:${Math.floor(node.py / cellSize)}`;
        const bucket = cells.get(cellKey);
        if (bucket) bucket.push(node);
        else cells.set(cellKey, [node]);
      }

      cells.forEach((bucket) => {
        bucket.sort((a, b) => b.size - a.size);
        const count = Math.min(maxPerCell, bucket.length);
        for (let i = 0; i < count; i++) {
          const node = bucket[i];
          labeledNodes.push({
            ...node,
            fontSize: getProportionalLabelSize(node.size, labelSizeScale) * exportScale,
            displayLabel: truncateLabel(node.label!),
          });
        }
      });
    }
  }

  return {
    width,
    height,
    graphHeight,
    exportScale,
    nodes: projectedNodes,
    nodeById,
    edges,
    edgeOpacity,
    heatmapRect,
    labeledNodes,
    footer,
  };
}

/**
 * Computes total image dimensions (`max(width, totalHeight) === maxDimension`)
 * while reserving exact vertical space for the footer and keeping the graph proportional.
 */
function computeDimensionsWithFooter(
  bounds: ExportBounds | null,
  maxDimension: number,
  legendEntries: LegendEntry[],
  options: ExportOptions,
): { width: number; graphHeight: number; footer: FooterLayout | null } {
  const exportScale = maxDimension / REFERENCE_VIEWPORT_SIZE;
  if (!bounds) {
    const footer = layoutFooter(maxDimension, exportScale, legendEntries, options.source, options.extractedAt);
    const footerHeight = footer ? footer.height : 0;
    return {
      width: maxDimension,
      graphHeight: Math.max(1, maxDimension - footerHeight),
      footer,
    };
  }

  const boundsWidth = bounds.maxX - bounds.minX || 1;
  const boundsHeight = bounds.maxY - bounds.minY || 1;

  if (boundsWidth >= boundsHeight) {
    let width = maxDimension;
    let footer = layoutFooter(width, exportScale, legendEntries, options.source, options.extractedAt);
    let footerHeight = footer ? footer.height : 0;
    let graphHeight = Math.max(1, Math.round(width * (boundsHeight / boundsWidth)));

    // If a nearly-square graph + footer would exceed maxDimension vertically, fit height to maxDimension:
    if (graphHeight + footerHeight > maxDimension) {
      graphHeight = Math.max(1, maxDimension - footerHeight);
      width = Math.max(1, Math.round(graphHeight * (boundsWidth / boundsHeight)));
      footer = layoutFooter(width, exportScale, legendEntries, options.source, options.extractedAt);
      footerHeight = footer ? footer.height : 0;
      graphHeight = Math.max(1, maxDimension - footerHeight);
    }

    return { width, graphHeight, footer };
  }

  // Portrait: total height is maxDimension, width scales proportionally to the graph area:
  let width = Math.max(1, Math.round(maxDimension * (boundsWidth / boundsHeight)));
  let footer = layoutFooter(width, exportScale, legendEntries, options.source, options.extractedAt);
  let footerHeight = footer ? footer.height : 0;
  let graphHeight = Math.max(1, maxDimension - footerHeight);
  width = Math.max(1, Math.round(graphHeight * (boundsWidth / boundsHeight)));
  footer = layoutFooter(width, exportScale, legendEntries, options.source, options.extractedAt);
  footerHeight = footer ? footer.height : 0;
  graphHeight = Math.max(1, maxDimension - footerHeight);

  return { width, graphHeight, footer };
}

function renderSceneToCanvas(scene: ProjectedScene): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.width = scene.width;
  canvas.height = scene.height;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    throw new Error("Could not initialize 2D canvas context for export.");
  }

  // White background:
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, scene.width, scene.height);

  // Clip graph region so elements never bleed into the footer:
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, scene.width, scene.graphHeight);
  ctx.clip();

  // 1. Heatmap background OR edges:
  if (scene.heatmapRect) {
    ctx.drawImage(
      scene.heatmapRect.canvas,
      scene.heatmapRect.x,
      scene.heatmapRect.y,
      scene.heatmapRect.width,
      scene.heatmapRect.height,
    );
  } else if (scene.edges.length > 0) {
    ctx.strokeStyle = `rgba(${EXPORT_EDGE_RGB}, ${scene.edgeOpacity.toFixed(4)})`;
    ctx.lineCap = "round";
    for (const edge of scene.edges) {
      const source = scene.nodeById.get(edge.source);
      const target = scene.nodeById.get(edge.target);
      if (!source || !target) continue;
      ctx.lineWidth = edge.size;
      ctx.beginPath();
      ctx.moveTo(source.px, source.py);
      ctx.lineTo(target.px, target.py);
      ctx.stroke();
    }
  }

  // 2. Nodes:
  for (const node of scene.nodes) {
    ctx.fillStyle = node.color;
    ctx.beginPath();
    ctx.arc(node.px, node.py, node.radius, 0, Math.PI * 2);
    ctx.fill();
  }

  // 3. Labels:
  ctx.fillStyle = "#000000";
  const labelPadding = 3 * scene.exportScale;
  for (const node of scene.labeledNodes) {
    ctx.font = `normal ${node.fontSize}px Nunito, sans-serif`;
    ctx.fillText(node.displayLabel, node.px + node.radius + labelPadding, node.py + node.fontSize / 3);
  }
  ctx.restore();

  // 4. Footer (caption + OpenAlex query + extraction date):
  if (scene.footer) {
    const f = scene.footer;
    const footerTop = scene.graphHeight;

    ctx.strokeStyle = "#dcdcdc";
    ctx.lineWidth = Math.max(1, scene.exportScale);
    ctx.beginPath();
    ctx.moveTo(f.paddingX, footerTop);
    ctx.lineTo(scene.width - f.paddingX, footerTop);
    ctx.stroke();

    for (const item of f.legendItems) {
      const discCx = item.x + f.discRadius;
      const discCy = footerTop + item.y - f.fontSize * 0.32;
      const textX = item.x + f.discRadius * 2 + f.fontSize * 0.45;
      ctx.fillStyle = item.color;
      ctx.beginPath();
      ctx.arc(discCx, discCy, f.discRadius, 0, Math.PI * 2);
      ctx.fill();

      ctx.font = `normal ${f.fontSize}px Nunito, sans-serif`;
      ctx.fillStyle = "#111111";
      ctx.fillText(item.label, textX, footerTop + item.y);

      ctx.font = `normal ${f.detailFontSize}px Nunito, sans-serif`;
      ctx.fillStyle = "#444444";
      ctx.fillText(item.details, textX + item.labelWidth, footerTop + item.y);
    }

    ctx.font = `normal ${f.metaFontSize}px Nunito, sans-serif`;
    ctx.fillStyle = "#444444";
    for (const line of f.metaLines) {
      ctx.fillText(line.text, line.x, footerTop + line.y);
    }
  }

  return canvas;
}

function renderSceneToSVG(scene: ProjectedScene): string {
  const parts: string[] = [
    `<?xml version="1.0" encoding="utf-8"?>`,
    `<svg width="${scene.width}" height="${scene.height}" viewBox="0 0 ${scene.width} ${scene.height}" version="1.1" xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">`,
    `<defs><clipPath id="graph-clip"><rect x="0" y="0" width="${scene.width}" height="${scene.graphHeight}" /></clipPath></defs>`,
    `<rect width="${scene.width}" height="${scene.height}" fill="#ffffff" />`,
    `<g clip-path="url(#graph-clip)">`,
  ];

  // 1. Heatmap background OR edges:
  if (scene.heatmapRect) {
    const dataURL = scene.heatmapRect.canvas.toDataURL("image/png");
    parts.push(
      `<g id="heatmap"><image x="${scene.heatmapRect.x.toFixed(2)}" y="${scene.heatmapRect.y.toFixed(2)}" width="${scene.heatmapRect.width.toFixed(2)}" height="${scene.heatmapRect.height.toFixed(2)}" preserveAspectRatio="none" href="${dataURL}" xlink:href="${dataURL}" /></g>`,
    );
  } else if (scene.edges.length > 0) {
    const edgeParts: string[] = [];
    const edgeOpacityAttr = scene.edgeOpacity.toFixed(4);
    for (const edge of scene.edges) {
      const source = scene.nodeById.get(edge.source);
      const target = scene.nodeById.get(edge.target);
      if (!source || !target) continue;
      edgeParts.push(
        `<line x1="${source.px.toFixed(2)}" y1="${source.py.toFixed(2)}" x2="${target.px.toFixed(2)}" y2="${target.py.toFixed(2)}" stroke="rgb(${EXPORT_EDGE_RGB})" stroke-opacity="${edgeOpacityAttr}" stroke-width="${edge.size.toFixed(2)}" />`,
      );
    }
    parts.push(`<g id="edges">${edgeParts.join("")}</g>`);
  }

  // 2. Nodes:
  const nodeParts = scene.nodes.map(
    (node) =>
      `<circle cx="${node.px.toFixed(2)}" cy="${node.py.toFixed(2)}" r="${node.radius.toFixed(2)}" fill="${escapeXml(node.color)}" />`,
  );
  parts.push(`<g id="nodes">${nodeParts.join("")}</g>`);

  // 3. Labels:
  const labelPadding = 3 * scene.exportScale;
  const labelParts = scene.labeledNodes.map(
    (node) =>
      `<text x="${(node.px + node.radius + labelPadding).toFixed(2)}" y="${(node.py + node.fontSize / 3).toFixed(2)}" font-family="Nunito, sans-serif" font-size="${node.fontSize.toFixed(2)}" fill="#000000">${escapeXml(node.displayLabel)}</text>`,
  );
  parts.push(`<g id="labels">${labelParts.join("")}</g>`);
  parts.push(`</g>`);

  // 4. Footer:
  if (scene.footer) {
    const f = scene.footer;
    const footerTop = scene.graphHeight;
    const dividerWidth = Math.max(1, scene.exportScale);
    const footerParts: string[] = [
      `<line x1="${f.paddingX.toFixed(2)}" y1="${footerTop.toFixed(2)}" x2="${(scene.width - f.paddingX).toFixed(2)}" y2="${footerTop.toFixed(2)}" stroke="#dcdcdc" stroke-width="${dividerWidth.toFixed(2)}" />`,
    ];

    for (const item of f.legendItems) {
      const discCx = item.x + f.discRadius;
      const discCy = footerTop + item.y - f.fontSize * 0.32;
      const textX = item.x + f.discRadius * 2 + f.fontSize * 0.45;
      footerParts.push(
        `<circle cx="${discCx.toFixed(2)}" cy="${discCy.toFixed(2)}" r="${f.discRadius.toFixed(2)}" fill="${escapeXml(item.color)}" />`,
        `<text x="${textX.toFixed(2)}" y="${(footerTop + item.y).toFixed(2)}" font-family="Nunito, sans-serif" font-size="${f.fontSize.toFixed(2)}" fill="#111111">${escapeXml(item.label)}<tspan font-size="${f.detailFontSize.toFixed(2)}" fill="#444444">${escapeXml(item.details)}</tspan></text>`,
      );
    }

    for (const line of f.metaLines) {
      footerParts.push(
        `<text x="${line.x.toFixed(2)}" y="${(footerTop + line.y).toFixed(2)}" font-family="Nunito, sans-serif" font-size="${f.metaFontSize.toFixed(2)}" fill="#444444">${escapeXml(line.text)}</text>`,
      );
    }

    parts.push(`<g id="footer">${footerParts.join("")}</g>`);
  }

  parts.push(`</svg>`);
  return parts.join("");
}

function canvasToBlob(canvas: HTMLCanvasElement, mimeType: string, quality?: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (blob) resolve(blob);
        else reject(new Error(`Failed to encode canvas as ${mimeType}.`));
      },
      mimeType,
      quality,
    );
  });
}

/**
 * Builds a standards-compliant single-page PDF 1.4 embedding a JPEG image (/DCTDecode)
 * centered on an A4 page of dimensions `pageWidthPt x pageHeightPt`.
 */
function buildSingleImagePdf(
  jpegBytes: Uint8Array,
  imgPxWidth: number,
  imgPxHeight: number,
  pageWidthPt: number,
  pageHeightPt: number,
  drawXPt: number,
  drawYPt: number,
  drawWidthPt: number,
  drawHeightPt: number,
): Uint8Array {
  const encoder = new TextEncoder();
  const chunks: Uint8Array[] = [];
  let offset = 0;
  const objectOffsets: number[] = [];

  const pushBytes = (bytes: Uint8Array): void => {
    chunks.push(bytes);
    offset += bytes.length;
  };
  const pushAscii = (text: string): void => {
    pushBytes(encoder.encode(text));
  };

  // Header + binary comment marker per PDF 1.4 spec:
  pushAscii("%PDF-1.4\n");
  pushBytes(new Uint8Array([0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));

  // Object 1: Catalog
  objectOffsets[1] = offset;
  pushAscii("1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");

  // Object 2: Pages
  objectOffsets[2] = offset;
  pushAscii("2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n");

  // Object 3: Page
  objectOffsets[3] = offset;
  pushAscii(
    `3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageWidthPt.toFixed(2)} ${pageHeightPt.toFixed(2)}] /Resources << /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>\nendobj\n`,
  );

  // Object 4: JPEG Image XObject
  objectOffsets[4] = offset;
  pushAscii(
    `4 0 obj\n<< /Type /XObject /Subtype /Image /Width ${imgPxWidth} /Height ${imgPxHeight} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpegBytes.length} >>\nstream\n`,
  );
  pushBytes(jpegBytes);
  pushAscii("\nendstream\nendobj\n");

  // Object 5: Page Content Stream
  const contentStream = `q\n${drawWidthPt.toFixed(2)} 0 0 ${drawHeightPt.toFixed(2)} ${drawXPt.toFixed(2)} ${drawYPt.toFixed(2)} cm\n/Im0 Do\nQ\n`;
  const contentBytes = encoder.encode(contentStream);
  objectOffsets[5] = offset;
  pushAscii(`5 0 obj\n<< /Length ${contentBytes.length} >>\nstream\n`);
  pushBytes(contentBytes);
  pushAscii("endstream\nendobj\n");

  // Cross-reference table
  const xrefOffset = offset;
  pushAscii("xref\n0 6\n");
  pushAscii("0000000000 65535 f \n");
  for (let i = 1; i <= 5; i++) {
    pushAscii(`${String(objectOffsets[i]).padStart(10, "0")} 00000 n \n`);
  }

  // Trailer
  pushAscii(`trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`);

  const output = new Uint8Array(offset);
  let cursor = 0;
  for (const chunk of chunks) {
    output.set(chunk, cursor);
    cursor += chunk.length;
  }
  return output;
}

export function saveGEXF(graph: Graph, fileName: string, options: ExportOptions = {}): void {
  // GEXF always preserves visible edges regardless of heatmap mode:
  const gexfString = write(getVisibleSubgraph(graph, options.hiddenPartitions));
  saveAs(new Blob([gexfString], { type: "application/xml;charset=utf-8" }), fileName);
}

export function saveSVG(graph: Graph, fileName: string, options: ExportOptions = {}): void {
  const visibleGraph = getVisibleSubgraph(graph, options.hiddenPartitions);
  const nodes = extractVisibleNodes(visibleGraph);
  const heatmapLayer = options.showHeatmap ? renderHeatmapLayer(visibleGraph, { maxDimension: 2048 }) : null;
  const bounds = computeGraphBounds(nodes, heatmapLayer);
  const legendEntries = buildLegendEntries(visibleGraph, options);
  const { width, graphHeight, footer } = computeDimensionsWithFooter(bounds, SVG_MAX_DIMENSION, legendEntries, options);
  const scene = projectScene(
    visibleGraph,
    nodes,
    bounds,
    heatmapLayer,
    width,
    graphHeight,
    footer,
    graph.size,
    options,
  );
  const svgString = renderSceneToSVG(scene);
  saveAs(new Blob([svgString], { type: "image/svg+xml;charset=utf-8" }), fileName);
}

export async function savePNG(graph: Graph, fileName: string, options: ExportOptions = {}): Promise<void> {
  const visibleGraph = getVisibleSubgraph(graph, options.hiddenPartitions);
  const nodes = extractVisibleNodes(visibleGraph);
  const heatmapLayer = options.showHeatmap ? renderHeatmapLayer(visibleGraph, { maxDimension: 2048 }) : null;
  const bounds = computeGraphBounds(nodes, heatmapLayer);
  const legendEntries = buildLegendEntries(visibleGraph, options);
  const { width, graphHeight, footer } = computeDimensionsWithFooter(bounds, PNG_MAX_DIMENSION, legendEntries, options);
  const scene = projectScene(
    visibleGraph,
    nodes,
    bounds,
    heatmapLayer,
    width,
    graphHeight,
    footer,
    graph.size,
    options,
  );
  const canvas = renderSceneToCanvas(scene);
  const blob = await canvasToBlob(canvas, "image/png");
  saveAs(blob, fileName);
}

export async function savePDF(graph: Graph, fileName: string, options: ExportOptions = {}): Promise<void> {
  const visibleGraph = getVisibleSubgraph(graph, options.hiddenPartitions);
  const nodes = extractVisibleNodes(visibleGraph);
  const heatmapLayer = options.showHeatmap ? renderHeatmapLayer(visibleGraph, { maxDimension: 2048 }) : null;
  const bounds = computeGraphBounds(nodes, heatmapLayer);
  const legendEntries = buildLegendEntries(visibleGraph, options);

  const boundsWidth = bounds ? bounds.maxX - bounds.minX || 1 : 1;
  const boundsHeight = bounds ? bounds.maxY - bounds.minY || 1 : 1;

  // Choose A4 landscape when wider than tall, portrait otherwise, to minimize empty space:
  const isLandscape = boundsWidth >= boundsHeight;
  const pageWidthPt = isLandscape ? A4_LONG_PT : A4_SHORT_PT;
  const pageHeightPt = isLandscape ? A4_SHORT_PT : A4_LONG_PT;

  const availWidthPt = pageWidthPt - 2 * PDF_MARGIN_PT;
  const availHeightPt = pageHeightPt - 2 * PDF_MARGIN_PT;

  // Render full printable A4 region at 300 DPI so the graph fills the space above the footer:
  const pxPerPt = PDF_DPI / 72;
  const imgPxWidth = Math.max(1, Math.round(availWidthPt * pxPerPt));
  const imgPxHeight = Math.max(1, Math.round(availHeightPt * pxPerPt));
  const exportScale = Math.max(imgPxWidth, imgPxHeight) / REFERENCE_VIEWPORT_SIZE;

  const footer = layoutFooter(imgPxWidth, exportScale, legendEntries, options.source, options.extractedAt);
  const footerHeight = footer ? footer.height : 0;
  const graphHeight = Math.max(1, imgPxHeight - footerHeight);

  const scene = projectScene(
    visibleGraph,
    nodes,
    bounds,
    heatmapLayer,
    imgPxWidth,
    graphHeight,
    footer,
    graph.size,
    options,
  );
  const canvas = renderSceneToCanvas(scene);
  const jpegBlob = await canvasToBlob(canvas, "image/jpeg", 0.95);
  const jpegBytes = new Uint8Array(await jpegBlob.arrayBuffer());

  const pdfBytes = buildSingleImagePdf(
    jpegBytes,
    imgPxWidth,
    imgPxHeight,
    pageWidthPt,
    pageHeightPt,
    PDF_MARGIN_PT,
    PDF_MARGIN_PT,
    availWidthPt,
    availHeightPt,
  );
  saveAs(new Blob([pdfBytes], { type: "application/pdf" }), fileName);
}
