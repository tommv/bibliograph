import { saveAs } from "file-saver";
import Graph from "graphology";
import { write } from "graphology-gexf/browser";
import { subgraph } from "graphology-operators";
import { keys, sortBy } from "lodash";

import {
  DEFAULT_METADATA_COLOR,
  FIELDS_META,
  LABEL_FONT_FAMILY,
  LABEL_FONT_WEIGHT,
  LABEL_HALO_WIDTH_PX,
} from "./consts";
import { HeatmapLayer, renderHeatmapLayer } from "./getHeatmap";
import { CustomFieldTypes, DataSource, FIELD_IDS, FiltersType } from "./types";
import {
  compactOpenAlexId,
  getEdgeOpacity,
  getLabelOffsetX,
  getProportionalLabelSize,
  getSigmaLabelSettings,
  truncateLabel,
} from "./utils";

export interface ExportOptions {
  hiddenPartitions?: Set<string>;
  showHeatmap?: boolean;
  showGrid?: boolean;
  labelDensityLevel?: number;
  labelSizeLevel?: number;
  /** Unzoomed CSS pixels per graph coordinate unit from the live Sigma viewport. */
  screenPxPerGraphUnit?: number;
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
  bordered?: boolean;
}

interface HeaderLayout {
  height: number;
  paddingX: number;
  titleFontSize: number;
  subtitleFontSize: number;
  titleLines: { y: number; text: string }[];
  subtitleLines: { y: number; text: string }[];
}

interface FooterLayout {
  height: number;
  dividerY: number;
  paddingX: number;
  fontSize: number;
  detailFontSize: number;
  discRadius: number;
  legendItems: {
    x: number;
    y: number;
    color: string;
    label: string;
    labelWidth: number;
    details: string;
    bordered?: boolean;
  }[];
}

interface ProjectedScene {
  width: number;
  height: number;
  graphTop: number;
  graphHeight: number;
  exportScale: number;
  graphPixelScale: number;
  nodes: (PositionedNode & { px: number; py: number; radius: number })[];
  nodeById: Map<string, PositionedNode & { px: number; py: number; radius: number }>;
  edges: { source: string; target: string; size: number }[];
  edgeOpacity: number;
  heatmapRect: { canvas: HTMLCanvasElement; x: number; y: number; width: number; height: number } | null;
  sectorGridRect: { x: number; y: number; width: number; height: number } | null;
  labeledNodes: (PositionedNode & { px: number; py: number; radius: number; fontSize: number; displayLabel: string })[];
  header: HeaderLayout | null;
  footer: FooterLayout | null;
}

const REFERENCE_VIEWPORT_SIZE = 1200;
const SVG_MAX_DIMENSION = 2048;
const PNG_MAX_DIMENSION = 4000;
const A4_SHORT_PT = 595.28;
const A4_LONG_PT = 841.89;
const PDF_MARGIN_X_PT = 20;
const PDF_MARGIN_Y_PT = 10;
const PDF_DPI = 300;
const DEFAULT_LABEL_DENSITY_LEVEL = 50;
const DEFAULT_LABEL_SIZE_LEVEL = 100;
const TITLE_FONT_SIZE = 16;
const CAPTION_FONT_SIZE = 13;
const META_FONT_SIZE = 11;
const HORIZONTAL_PADDING_RATIO = 0.02;
const VERTICAL_PADDING_RATIO = 0.008;
const EXPORT_EDGE_RGB = "60, 60, 60";
// Match Sigma's sub-pixel WebGL feathering on screen, scaling dynamically with edge count:
const EXPORT_MIN_EDGE_OPACITY = 0.01;
const EXPORT_MAX_EDGE_OPACITY = 0.3;
const EXPORT_EDGE_WIDTH_RATIO = 0.12;

let measureContext: CanvasRenderingContext2D | null = null;
function getMeasureContext(): CanvasRenderingContext2D | null {
  if (!measureContext && typeof document !== "undefined") {
    measureContext = document.createElement("canvas").getContext("2d");
  }
  return measureContext;
}

async function ensureExportFontsLoaded(): Promise<void> {
  if (typeof document === "undefined" || !document.fonts) return;
  try {
    await Promise.all([
      document.fonts.load(`${LABEL_FONT_WEIGHT} 14px ${LABEL_FONT_FAMILY}`),
      document.fonts.load(`400 14px ${LABEL_FONT_FAMILY}`),
      document.fonts.load(`700 14px ${LABEL_FONT_FAMILY}`),
    ]);
  } catch {
    // Fallback gracefully when font loading fails (e.g., offline environments)
  }
}

function measureTextWidth(text: string, fontSize: number, weight = "400"): number {
  const ctx = getMeasureContext();
  if (ctx) {
    ctx.font = `${weight} ${fontSize}px ${LABEL_FONT_FAMILY}`;
    return ctx.measureText(text).width;
  }
  return text.length * fontSize * 0.52;
}

function measureLabelTextWidth(text: string, fontSize: number): number {
  const ctx = getMeasureContext();
  if (ctx) {
    ctx.font = `${LABEL_FONT_WEIGHT} ${fontSize}px ${LABEL_FONT_FAMILY}`;
    // Add a slight safety buffer in case SVG viewers substitute a wider fallback font:
    return ctx.measureText(text).width * 1.05;
  }
  return text.length * fontSize * 0.55;
}

function wrapTextLines(text: string, maxWidth: number, fontSize: number, weight = "400"): string[] {
  if (!text) return [];
  if (measureTextWidth(text, fontSize, weight) <= maxWidth) return [text];

  // Split into wrap-friendly chunks (preserving spaces and URL delimiters like &, /, ?, ,):
  const tokens = text.match(/[^\s&/?,]+[\s&/?,]*/g) || [text];
  const lines: string[] = [];
  let current = "";

  const pushHardWrapped = (token: string): void => {
    let chunk = "";
    for (const ch of token) {
      if (chunk && measureTextWidth(chunk + ch, fontSize, weight) > maxWidth) {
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
    if (measureTextWidth(candidate.trimEnd(), fontSize, weight) <= maxWidth) {
      current = candidate;
    } else {
      if (current.trimEnd()) {
        lines.push(current.trimEnd());
        current = "";
      }
      const trimmedStart = token.trimStart();
      if (measureTextWidth(trimmedStart.trimEnd(), fontSize, weight) <= maxWidth) {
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
      bordered: field === "refs",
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

export function buildExportHeaderContent(
  source?: DataSource,
  extractedAt?: Date,
  recordsCount?: number,
): { title: string; subtitles: string[] } | null {
  if (!source && !extractedAt && recordsCount === undefined) return null;

  let title = "Scientometric landscape";
  if (source) {
    if (source.type === "openAlex") {
      const rawOql = (source.oql || openAlexUrlToOql(source.value)).trim();
      const withoutGet = rawOql.replace(/^get\b\s*/i, "");
      const formattedOql = withoutGet ? withoutGet.charAt(0).toUpperCase() + withoutGet.slice(1) : "";
      if (formattedOql) {
        title = `Scientometric landscape of ${formattedOql}`;
      }
    } else if (source.value) {
      title = `Scientometric landscape of ${source.value}`;
    }
  }

  const subtitles: string[] = [];
  const dateStr = formatExtractionDate(extractedAt);
  const subject =
    typeof recordsCount === "number" ? `${recordsCount} ${recordsCount === 1 ? "Record" : "Records"}` : "Data";
  if (!source || source.type === "openAlex") {
    subtitles.push(
      `${subject} retrieved from OpenAlex.org on ${dateStr}  |||  Network visualization by Bibliograph.it`,
    );
  } else {
    subtitles.push(`${subject} loaded on ${dateStr}  |||  Network visualization by Bibliograph.it`);
  }
  if (source?.type === "openAlex" && source.value) {
    subtitles.push(`API URL: ${source.value}`);
  }

  return { title, subtitles };
}

function layoutHeader(
  width: number,
  exportScale: number,
  source?: DataSource,
  extractedAt?: Date,
  recordsCount?: number,
): HeaderLayout | null {
  const headerContent = buildExportHeaderContent(source, extractedAt, recordsCount);
  if (!headerContent) return null;

  const paddingX = 24 * exportScale;
  const paddingTop = 8 * exportScale;
  const paddingBottom = 6 * exportScale;
  const contentWidth = Math.max(100, width - 2 * paddingX);

  const titleFontSize = TITLE_FONT_SIZE * exportScale;
  const titleLineHeight = titleFontSize * 1.32;
  const subtitleFontSize = META_FONT_SIZE * exportScale;
  const subtitleLineHeight = subtitleFontSize * 1.35;

  const wrappedTitle = wrapTextLines(headerContent.title, contentWidth, titleFontSize, "700");
  const titleLines: HeaderLayout["titleLines"] = [];
  let lineBaselineY = paddingTop + titleFontSize;
  for (const line of wrappedTitle) {
    titleLines.push({ y: lineBaselineY, text: line });
    lineBaselineY += titleLineHeight;
  }

  let cursorY = lineBaselineY - titleLineHeight + titleFontSize * 0.3;

  const subtitleLines: HeaderLayout["subtitleLines"] = [];
  if (headerContent.subtitles.length > 0) {
    cursorY += subtitleFontSize * 0.25;
    let subtitleBaselineY = cursorY + subtitleFontSize;
    for (const part of headerContent.subtitles) {
      const wrapped = wrapTextLines(part, contentWidth, subtitleFontSize, "400");
      for (const line of wrapped) {
        subtitleLines.push({ y: subtitleBaselineY, text: line });
        subtitleBaselineY += subtitleLineHeight;
      }
    }
    cursorY = subtitleBaselineY - subtitleLineHeight + subtitleFontSize * 0.25;
  }

  const height = Math.ceil(cursorY + paddingBottom);

  return {
    height,
    paddingX,
    titleFontSize,
    subtitleFontSize,
    titleLines,
    subtitleLines,
  };
}

function layoutFooter(width: number, exportScale: number, legendEntries: LegendEntry[]): FooterLayout | null {
  if (legendEntries.length === 0) return null;

  const paddingX = 24 * exportScale;
  const paddingTop = 6 * exportScale;
  const paddingBottom = 8 * exportScale;
  const contentWidth = Math.max(100, width - 2 * paddingX);

  const fontSize = CAPTION_FONT_SIZE * exportScale;
  const detailFontSize = fontSize * 0.78;
  const discRadius = fontSize * 0.36;
  const discGap = fontSize * 0.45;
  const itemGap = fontSize * 1.4;
  const legendLineHeight = fontSize * 1.5;

  let cursorX = paddingX;
  let rowBaselineY = paddingTop + fontSize;
  const legendItems: FooterLayout["legendItems"] = [];

  for (const entry of legendEntries) {
    const labelWidth = measureTextWidth(entry.label, fontSize, "400");
    const detailsWidth = measureTextWidth(entry.details, detailFontSize, "400");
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
      bordered: entry.bordered,
    });

    cursorX += itemWidth + itemGap;
  }

  const cursorY = rowBaselineY + fontSize * 0.35;
  const height = Math.ceil(cursorY + paddingBottom);
  return {
    height,
    dividerY: 0,
    paddingX,
    fontSize,
    detailFontSize,
    discRadius,
    legendItems,
  };
}

export function computeSectorGridBounds(graph: Graph, hiddenPartitions?: Set<string>): ExportBounds | null {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;

  graph.forEachNode((_, attrs) => {
    if (typeof attrs.x !== "number" || typeof attrs.y !== "number" || !isFinite(attrs.x) || !isFinite(attrs.y)) {
      return;
    }
    const dataType = typeof attrs.dataType === "string" ? attrs.dataType : "";
    if (dataType !== "refs" && hiddenPartitions?.has(dataType)) return;

    if (attrs.x < minX) minX = attrs.x;
    if (attrs.x > maxX) maxX = attrs.x;
    if (attrs.y < minY) minY = attrs.y;
    if (attrs.y > maxY) maxY = attrs.y;
  });

  if (!isFinite(minX) || !isFinite(minY)) return null;
  return { minX, maxX, minY, maxY };
}

function getVisibleSubgraph(graph: Graph, hiddenPartitions?: Set<string>): Graph {
  if (!hiddenPartitions || hiddenPartitions.size === 0) return graph;
  // Toggling `refs` hides only reference labels; ref nodes, edges, and heatmap stay visible:
  const hasHiddenNonRefs = Array.from(hiddenPartitions).some((partition) => partition !== "refs");
  if (!hasHiddenNonRefs) return graph;

  const visibleNodes = graph.filterNodes(
    (_, attrs) => attrs.dataType === "refs" || !hiddenPartitions.has(attrs.dataType),
  );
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

function resolveScreenPxPerGraphUnit(baseWidth: number, baseHeight: number, options: ExportOptions): number {
  if (
    typeof options.screenPxPerGraphUnit === "number" &&
    isFinite(options.screenPxPerGraphUnit) &&
    options.screenPxPerGraphUnit > 0
  ) {
    return options.screenPxPerGraphUnit;
  }
  const baseSpan = Math.max(baseWidth, baseHeight) || 1;
  return REFERENCE_VIEWPORT_SIZE / baseSpan;
}

function computeGraphBounds(
  nodes: PositionedNode[],
  heatmapLayer: HeatmapLayer | null,
  options: ExportOptions = {},
): { bounds: ExportBounds | null; screenPxPerGraphUnit: number } {
  let baseMinX = Infinity;
  let baseMaxX = -Infinity;
  let baseMinY = Infinity;
  let baseMaxY = -Infinity;

  for (const node of nodes) {
    if (node.x < baseMinX) baseMinX = node.x;
    if (node.x > baseMaxX) baseMaxX = node.x;
    if (node.y < baseMinY) baseMinY = node.y;
    if (node.y > baseMaxY) baseMaxY = node.y;
  }

  if (heatmapLayer) {
    if (heatmapLayer.bounds.minX < baseMinX) baseMinX = heatmapLayer.bounds.minX;
    if (heatmapLayer.bounds.maxX > baseMaxX) baseMaxX = heatmapLayer.bounds.maxX;
    if (heatmapLayer.bounds.minY < baseMinY) baseMinY = heatmapLayer.bounds.minY;
    if (heatmapLayer.bounds.maxY > baseMaxY) baseMaxY = heatmapLayer.bounds.maxY;
  }

  if (!isFinite(baseMinX) || !isFinite(baseMinY)) {
    return { bounds: null, screenPxPerGraphUnit: 1 };
  }

  const screenPxPerGraphUnit = resolveScreenPxPerGraphUnit(baseMaxX - baseMinX, baseMaxY - baseMinY, options);
  const graphUnitsPerScreenPx = 1 / screenPxPerGraphUnit;

  const labelDensityLevel = options.labelDensityLevel ?? DEFAULT_LABEL_DENSITY_LEVEL;
  const labelSizeScale = (options.labelSizeLevel ?? DEFAULT_LABEL_SIZE_LEVEL) / 100;
  const { labelRenderedSizeThreshold } = getSigmaLabelSettings(labelDensityLevel);
  const includeLabels = labelDensityLevel > 0;

  let minX = baseMinX;
  let maxX = baseMaxX;
  let minY = baseMinY;
  let maxY = baseMaxY;

  for (const node of nodes) {
    let leftPx = -node.size;
    let rightPx = node.size;
    let topPx = node.size;
    let bottomPx = node.size;

    if (includeLabels && node.label && node.size >= labelRenderedSizeThreshold) {
      const fontSize = getProportionalLabelSize(node.size, labelSizeScale);
      const labelWidth = measureLabelTextWidth(truncateLabel(node.label), fontSize);
      const labelStartPx = getLabelOffsetX(node.size, 1);
      const labelEndPx = labelStartPx + labelWidth;
      if (labelStartPx < leftPx) leftPx = labelStartPx;
      if (labelEndPx > rightPx) rightPx = labelEndPx;
      if (fontSize * 0.75 > topPx) topPx = fontSize * 0.75;
      if (fontSize * 0.45 > bottomPx) bottomPx = fontSize * 0.45;
    }

    const l = node.x + leftPx * graphUnitsPerScreenPx;
    const r = node.x + rightPx * graphUnitsPerScreenPx;
    const t = node.y + topPx * graphUnitsPerScreenPx;
    const b = node.y - bottomPx * graphUnitsPerScreenPx;
    if (l < minX) minX = l;
    if (r > maxX) maxX = r;
    if (t > maxY) maxY = t;
    if (b < minY) minY = b;
  }

  const rawWidth = maxX - minX;
  const rawHeight = maxY - minY;
  const padX = (Math.max(rawWidth, rawHeight) || 1) * HORIZONTAL_PADDING_RATIO;
  const padY = (rawHeight || 1) * VERTICAL_PADDING_RATIO;

  return {
    bounds: {
      minX: minX - padX,
      maxX: maxX + padX,
      minY: minY - padY,
      maxY: maxY + padY,
    },
    screenPxPerGraphUnit,
  };
}

function extractVisibleNodes(visibleGraph: Graph, hiddenPartitions?: Set<string>): PositionedNode[] {
  const refs: PositionedNode[] = [];
  const others: PositionedNode[] = [];
  const hideRefsLabels = !!hiddenPartitions?.has("refs");

  visibleGraph.forEachNode((id, attrs) => {
    if (typeof attrs.x !== "number" || typeof attrs.y !== "number" || !isFinite(attrs.x) || !isFinite(attrs.y)) {
      return;
    }
    const dataType = typeof attrs.dataType === "string" ? attrs.dataType : "";
    const rawLabel = typeof attrs.label === "string" && attrs.label.length > 0 ? attrs.label : null;
    const item: PositionedNode = {
      id,
      x: attrs.x,
      y: attrs.y,
      size: typeof attrs.size === "number" && isFinite(attrs.size) ? attrs.size : 2,
      color: typeof attrs.color === "string" && attrs.color ? attrs.color : "#999999",
      label: dataType === "refs" && hideRefsLabels ? null : rawLabel,
      dataType,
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
  screenPxPerGraphUnit: number,
  heatmapLayer: HeatmapLayer | null,
  width: number,
  graphHeight: number,
  header: HeaderLayout | null,
  footer: FooterLayout | null,
  totalEdgeCount: number,
  options: ExportOptions = {},
): ProjectedScene {
  const graphTop = header ? header.height : 0;
  const height = graphTop + graphHeight + (footer ? footer.height : 0);
  const exportScale = Math.max(width, height) / REFERENCE_VIEWPORT_SIZE;
  const edgeOpacity = getEdgeOpacity(totalEdgeCount, EXPORT_MIN_EDGE_OPACITY, EXPORT_MAX_EDGE_OPACITY);
  const showHeatmap = !!options.showHeatmap;
  const labelDensityLevel = options.labelDensityLevel ?? DEFAULT_LABEL_DENSITY_LEVEL;
  const labelSizeScale = (options.labelSizeLevel ?? DEFAULT_LABEL_SIZE_LEVEL) / 100;

  if (!bounds || nodes.length === 0) {
    return {
      width,
      height,
      graphTop,
      graphHeight,
      exportScale,
      graphPixelScale: exportScale,
      nodes: [],
      nodeById: new Map(),
      edges: [],
      edgeOpacity,
      heatmapRect: null,
      sectorGridRect: null,
      labeledNodes: [],
      header,
      footer,
    };
  }

  const activeBounds: ExportBounds = { ...bounds };
  const computeProjection = (b: ExportBounds) => {
    const bw = b.maxX - b.minX || 1;
    const bh = b.maxY - b.minY || 1;
    const s = Math.min(width / bw, graphHeight / bh);
    const ox = (width - bw * s) / 2;
    const oy = (graphHeight - bh * s) / 2;
    return {
      scale: s,
      toPxX: (gx: number): number => ox + (gx - b.minX) * s,
      toPxY: (gy: number): number => graphTop + oy + (b.maxY - gy) * s,
    };
  };

  let proj = computeProjection(activeBounds);
  // Match on-screen visual proportions: export pixels per screen CSS pixel = proj.scale / screenPxPerGraphUnit
  let graphPixelScale = screenPxPerGraphUnit > 0 ? proj.scale / screenPxPerGraphUnit : exportScale;

  const projectedNodes = nodes.map((node) => ({
    ...node,
    px: proj.toPxX(node.x),
    py: proj.toPxY(node.y),
    radius: Math.max(1, node.size * graphPixelScale),
  }));

  const nodeById = new Map<string, (typeof projectedNodes)[number]>();
  for (const node of projectedNodes) {
    nodeById.set(node.id, node);
  }

  const edges: { source: string; target: string; baseSize: number; size: number }[] = [];
  if (!showHeatmap) {
    visibleGraph.forEachEdge((_, attrs, source, target) => {
      if (nodeById.has(source) && nodeById.has(target)) {
        const baseSize = typeof attrs.size === "number" && isFinite(attrs.size) ? attrs.size : 1;
        edges.push({
          source,
          target,
          baseSize,
          size: Math.max(0.3, baseSize * EXPORT_EDGE_WIDTH_RATIO * graphPixelScale),
        });
      }
    });
  }

  let heatmapRect: ProjectedScene["heatmapRect"] = null;
  if (showHeatmap && heatmapLayer) {
    const x1 = proj.toPxX(heatmapLayer.bounds.minX);
    const y1 = proj.toPxY(heatmapLayer.bounds.maxY);
    const x2 = proj.toPxX(heatmapLayer.bounds.maxX);
    const y2 = proj.toPxY(heatmapLayer.bounds.minY);
    heatmapRect = {
      canvas: heatmapLayer.canvas,
      x: x1,
      y: y1,
      width: x2 - x1,
      height: y2 - y1,
    };
  }

  const sectorGridBounds = options.showGrid ? computeSectorGridBounds(visibleGraph, options.hiddenPartitions) : null;
  let sectorGridRect: ProjectedScene["sectorGridRect"] = null;
  if (sectorGridBounds) {
    const x1 = proj.toPxX(sectorGridBounds.minX);
    const y1 = proj.toPxY(sectorGridBounds.maxY);
    const x2 = proj.toPxX(sectorGridBounds.maxX);
    const y2 = proj.toPxY(sectorGridBounds.minY);
    sectorGridRect = {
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
    const cellSize = 100 * graphPixelScale;

    if (maxPerCell > 0) {
      const cells = new Map<string, (typeof projectedNodes)[number][]>();
      for (const node of projectedNodes) {
        if (!node.label || node.size < labelRenderedSizeThreshold) continue;
        const cellKey = `${Math.floor(node.px / cellSize)}:${Math.floor((node.py - graphTop) / cellSize)}`;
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
            fontSize: getProportionalLabelSize(node.size, labelSizeScale) * graphPixelScale,
            displayLabel: truncateLabel(node.label!),
          });
        }
      });
    }
  }

  // Guarantee no rendered label or node overflows the graph box (e.g., on PDF or at large label sizes):
  if (labeledNodes.length > 0) {
    const computeLabelMetrics = (scale: number) =>
      labeledNodes.map((node) => ({
        offsetX: getLabelOffsetX(node.size, scale),
        width: measureLabelTextWidth(node.displayLabel, node.fontSize),
      }));
    let labelMetrics = computeLabelMetrics(graphPixelScale);
    const marginX = Math.max(8, 12 * exportScale);
    const marginY = Math.max(4, 5 * exportScale);

    for (let pass = 0; pass < 2; pass++) {
      let contentMinX = Infinity;
      let contentMaxX = -Infinity;
      let contentMinY = Infinity;
      let contentMaxY = -Infinity;

      for (const node of projectedNodes) {
        if (node.px - node.radius < contentMinX) contentMinX = node.px - node.radius;
        if (node.px + node.radius > contentMaxX) contentMaxX = node.px + node.radius;
        if (node.py - node.radius < contentMinY) contentMinY = node.py - node.radius;
        if (node.py + node.radius > contentMaxY) contentMaxY = node.py + node.radius;
      }

      for (let i = 0; i < labeledNodes.length; i++) {
        const node = labeledNodes[i];
        const { offsetX, width: labelW } = labelMetrics[i];
        const lx1 = node.px + offsetX;
        const lx2 = lx1 + labelW;
        const ly1 = node.py - node.fontSize * 0.75;
        const ly2 = node.py + node.fontSize * 0.45;
        if (lx1 < contentMinX) contentMinX = lx1;
        if (lx2 > contentMaxX) contentMaxX = lx2;
        if (ly1 < contentMinY) contentMinY = ly1;
        if (ly2 > contentMaxY) contentMaxY = ly2;
      }

      if (heatmapRect) {
        if (heatmapRect.x < contentMinX) contentMinX = heatmapRect.x;
        if (heatmapRect.x + heatmapRect.width > contentMaxX) contentMaxX = heatmapRect.x + heatmapRect.width;
        if (heatmapRect.y < contentMinY) contentMinY = heatmapRect.y;
        if (heatmapRect.y + heatmapRect.height > contentMaxY) contentMaxY = heatmapRect.y + heatmapRect.height;
      }

      const overflowLeft = Math.max(0, marginX - contentMinX);
      const overflowRight = Math.max(0, contentMaxX - (width - marginX));
      const overflowTop = Math.max(0, graphTop + marginY - contentMinY);
      const overflowBottom = Math.max(0, contentMaxY - (graphTop + graphHeight - marginY));

      if (overflowLeft <= 0.5 && overflowRight <= 0.5 && overflowTop <= 0.5 && overflowBottom <= 0.5) {
        break;
      }

      activeBounds.minX -= overflowLeft / proj.scale;
      activeBounds.maxX += overflowRight / proj.scale;
      activeBounds.maxY += overflowTop / proj.scale;
      activeBounds.minY -= overflowBottom / proj.scale;

      proj = computeProjection(activeBounds);
      graphPixelScale = screenPxPerGraphUnit > 0 ? proj.scale / screenPxPerGraphUnit : exportScale;

      for (const node of projectedNodes) {
        node.px = proj.toPxX(node.x);
        node.py = proj.toPxY(node.y);
        node.radius = Math.max(1, node.size * graphPixelScale);
      }
      for (const edge of edges) {
        edge.size = Math.max(0.3, edge.baseSize * EXPORT_EDGE_WIDTH_RATIO * graphPixelScale);
      }
      for (const node of labeledNodes) {
        node.px = proj.toPxX(node.x);
        node.py = proj.toPxY(node.y);
        node.radius = Math.max(1, node.size * graphPixelScale);
        node.fontSize = getProportionalLabelSize(node.size, labelSizeScale) * graphPixelScale;
      }
      labelMetrics = computeLabelMetrics(graphPixelScale);
      if (showHeatmap && heatmapLayer && heatmapRect) {
        const x1 = proj.toPxX(heatmapLayer.bounds.minX);
        const y1 = proj.toPxY(heatmapLayer.bounds.maxY);
        const x2 = proj.toPxX(heatmapLayer.bounds.maxX);
        const y2 = proj.toPxY(heatmapLayer.bounds.minY);
        heatmapRect.x = x1;
        heatmapRect.y = y1;
        heatmapRect.width = x2 - x1;
        heatmapRect.height = y2 - y1;
      }
      if (sectorGridBounds && sectorGridRect) {
        const x1 = proj.toPxX(sectorGridBounds.minX);
        const y1 = proj.toPxY(sectorGridBounds.maxY);
        const x2 = proj.toPxX(sectorGridBounds.maxX);
        const y2 = proj.toPxY(sectorGridBounds.minY);
        sectorGridRect.x = x1;
        sectorGridRect.y = y1;
        sectorGridRect.width = x2 - x1;
        sectorGridRect.height = y2 - y1;
      }
    }
  }

  return {
    width,
    height,
    graphTop,
    graphHeight,
    exportScale,
    graphPixelScale,
    nodes: projectedNodes,
    nodeById,
    edges,
    edgeOpacity,
    heatmapRect,
    sectorGridRect,
    labeledNodes,
    header,
    footer,
  };
}

/**
 * Computes total image dimensions (`max(width, totalHeight) === maxDimension`)
 * while reserving exact vertical space for the header and footer and keeping the graph proportional.
 */
function computeDimensionsWithChrome(
  bounds: ExportBounds | null,
  maxDimension: number,
  legendEntries: LegendEntry[],
  options: ExportOptions,
  recordsCount?: number,
): { width: number; graphHeight: number; header: HeaderLayout | null; footer: FooterLayout | null } {
  const exportScale = maxDimension / REFERENCE_VIEWPORT_SIZE;
  const layoutChrome = (targetWidth: number) => {
    const header = layoutHeader(targetWidth, exportScale, options.source, options.extractedAt, recordsCount);
    const footer = layoutFooter(targetWidth, exportScale, legendEntries);
    const chromeHeight = (header ? header.height : 0) + (footer ? footer.height : 0);
    return { header, footer, chromeHeight };
  };

  if (!bounds) {
    const { header, footer, chromeHeight } = layoutChrome(maxDimension);
    return {
      width: maxDimension,
      graphHeight: Math.max(1, maxDimension - chromeHeight),
      header,
      footer,
    };
  }

  const boundsWidth = bounds.maxX - bounds.minX || 1;
  const boundsHeight = bounds.maxY - bounds.minY || 1;

  if (boundsWidth >= boundsHeight) {
    let width = maxDimension;
    let { header, footer, chromeHeight } = layoutChrome(width);
    let graphHeight = Math.max(1, Math.round(width * (boundsHeight / boundsWidth)));

    // If a nearly-square graph + header/footer would exceed maxDimension vertically, fit height to maxDimension:
    if (graphHeight + chromeHeight > maxDimension) {
      graphHeight = Math.max(1, maxDimension - chromeHeight);
      width = Math.max(1, Math.round(graphHeight * (boundsWidth / boundsHeight)));
      ({ header, footer, chromeHeight } = layoutChrome(width));
      graphHeight = Math.max(1, maxDimension - chromeHeight);
    }

    return { width, graphHeight, header, footer };
  }

  // Portrait: total height is maxDimension, width scales proportionally to the graph area:
  let width = Math.max(1, Math.round(maxDimension * (boundsWidth / boundsHeight)));
  let { header, footer, chromeHeight } = layoutChrome(width);
  let graphHeight = Math.max(1, maxDimension - chromeHeight);
  width = Math.max(1, Math.round(graphHeight * (boundsWidth / boundsHeight)));
  ({ header, footer, chromeHeight } = layoutChrome(width));
  graphHeight = Math.max(1, maxDimension - chromeHeight);

  return { width, graphHeight, header, footer };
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

  // Header (centered bold title + attribution & API URL subtitles):
  if (scene.header) {
    const h = scene.header;
    ctx.font = `700 ${h.titleFontSize}px ${LABEL_FONT_FAMILY}`;
    ctx.fillStyle = "#111111";
    for (const line of h.titleLines) {
      const lineWidth = ctx.measureText(line.text).width;
      const x = Math.max(h.paddingX, (scene.width - lineWidth) / 2);
      ctx.fillText(line.text, x, line.y);
    }

    if (h.subtitleLines.length > 0) {
      ctx.font = `400 ${h.subtitleFontSize}px ${LABEL_FONT_FAMILY}`;
      ctx.fillStyle = "#444444";
      for (const line of h.subtitleLines) {
        const lineWidth = ctx.measureText(line.text).width;
        const x = Math.max(h.paddingX, (scene.width - lineWidth) / 2);
        ctx.fillText(line.text, x, line.y);
      }
    }

    ctx.strokeStyle = "#dcdcdc";
    ctx.lineWidth = Math.max(1, scene.exportScale);
    ctx.beginPath();
    ctx.moveTo(h.paddingX, scene.graphTop);
    ctx.lineTo(scene.width - h.paddingX, scene.graphTop);
    ctx.stroke();
  }

  // Clip graph region so elements never bleed into the header or footer:
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, scene.graphTop, scene.width, scene.graphHeight);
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

  // 1b. Optional 3x3 lists sector grid:
  if (scene.sectorGridRect && scene.sectorGridRect.width > 0 && scene.sectorGridRect.height > 0) {
    const g = scene.sectorGridRect;
    ctx.save();
    ctx.strokeStyle = "rgba(110, 110, 110, 0.75)";
    ctx.lineWidth = Math.max(1, 1.25 * scene.exportScale);
    ctx.setLineDash([6 * scene.exportScale, 4 * scene.exportScale]);
    ctx.beginPath();
    for (let i = 0; i <= 3; i++) {
      const gx = g.x + (g.width * i) / 3;
      ctx.moveTo(gx, g.y);
      ctx.lineTo(gx, g.y + g.height);
      const gy = g.y + (g.height * i) / 3;
      ctx.moveTo(g.x, gy);
      ctx.lineTo(g.x + g.width, gy);
    }
    ctx.stroke();
    ctx.restore();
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
  ctx.strokeStyle = "#ffffff";
  ctx.lineJoin = "round";
  ctx.miterLimit = 2;
  ctx.lineWidth = LABEL_HALO_WIDTH_PX * scene.graphPixelScale;
  for (const node of scene.labeledNodes) {
    const lx = node.px + getLabelOffsetX(node.size, scene.graphPixelScale);
    const ly = node.py + node.fontSize / 3;
    ctx.font = `${LABEL_FONT_WEIGHT} ${node.fontSize}px ${LABEL_FONT_FAMILY}`;
    ctx.strokeText(node.displayLabel, lx, ly);
    ctx.fillText(node.displayLabel, lx, ly);
  }
  ctx.restore();

  // 4. Footer (caption):
  if (scene.footer) {
    const f = scene.footer;
    const footerTop = scene.graphTop + scene.graphHeight;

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
      if (item.bordered) {
        ctx.strokeStyle = "#000000";
        ctx.lineWidth = Math.max(0.75, 0.75 * scene.exportScale);
        ctx.stroke();
      }

      ctx.font = `400 ${f.fontSize}px ${LABEL_FONT_FAMILY}`;
      ctx.fillStyle = "#111111";
      ctx.fillText(item.label, textX, footerTop + item.y);

      ctx.font = `400 ${f.detailFontSize}px ${LABEL_FONT_FAMILY}`;
      ctx.fillStyle = "#444444";
      ctx.fillText(item.details, textX + item.labelWidth, footerTop + item.y);
    }
  }

  return canvas;
}

function renderSceneToSVG(scene: ProjectedScene): string {
  const parts: string[] = [
    `<?xml version="1.0" encoding="utf-8"?>`,
    `<svg width="${scene.width}" height="${scene.height}" viewBox="0 0 ${scene.width} ${scene.height}" version="1.1" xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">`,
    `<defs><style>@import url("https://fonts.googleapis.com/css2?family=Roboto+Condensed:wght@300;400;700&amp;display=swap");</style><clipPath id="graph-clip"><rect x="0" y="${scene.graphTop}" width="${scene.width}" height="${scene.graphHeight}" /></clipPath></defs>`,
    `<rect width="${scene.width}" height="${scene.height}" fill="#ffffff" />`,
  ];

  if (scene.header) {
    const h = scene.header;
    const centerX = (scene.width / 2).toFixed(2);
    const dividerWidth = Math.max(1, scene.exportScale);
    const headerParts: string[] = [];
    for (const line of h.titleLines) {
      headerParts.push(
        `<text x="${centerX}" y="${line.y.toFixed(2)}" text-anchor="middle" font-family="${LABEL_FONT_FAMILY}" font-weight="700" font-size="${h.titleFontSize.toFixed(2)}" fill="#111111">${escapeXml(line.text)}</text>`,
      );
    }
    for (const line of h.subtitleLines) {
      headerParts.push(
        `<text x="${centerX}" y="${line.y.toFixed(2)}" text-anchor="middle" font-family="${LABEL_FONT_FAMILY}" font-weight="400" font-size="${h.subtitleFontSize.toFixed(2)}" fill="#444444">${escapeXml(line.text)}</text>`,
      );
    }
    headerParts.push(
      `<line x1="${h.paddingX.toFixed(2)}" y1="${scene.graphTop.toFixed(2)}" x2="${(scene.width - h.paddingX).toFixed(2)}" y2="${scene.graphTop.toFixed(2)}" stroke="#dcdcdc" stroke-width="${dividerWidth.toFixed(2)}" />`,
    );
    parts.push(`<g id="header">${headerParts.join("")}</g>`);
  }

  parts.push(`<g clip-path="url(#graph-clip)">`);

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

  // 1b. Optional 3x3 lists sector grid:
  if (scene.sectorGridRect && scene.sectorGridRect.width > 0 && scene.sectorGridRect.height > 0) {
    const g = scene.sectorGridRect;
    const gridLineWidth = Math.max(1, 1.25 * scene.exportScale).toFixed(2);
    const dashArray = `${(6 * scene.exportScale).toFixed(2)} ${(4 * scene.exportScale).toFixed(2)}`;
    const gridLines: string[] = [];
    for (let i = 0; i <= 3; i++) {
      const gx = (g.x + (g.width * i) / 3).toFixed(2);
      gridLines.push(
        `<line x1="${gx}" y1="${g.y.toFixed(2)}" x2="${gx}" y2="${(g.y + g.height).toFixed(2)}" stroke="#6e6e6e" stroke-opacity="0.75" stroke-width="${gridLineWidth}" stroke-dasharray="${dashArray}" />`,
      );
      const gy = (g.y + (g.height * i) / 3).toFixed(2);
      gridLines.push(
        `<line x1="${g.x.toFixed(2)}" y1="${gy}" x2="${(g.x + g.width).toFixed(2)}" y2="${gy}" stroke="#6e6e6e" stroke-opacity="0.75" stroke-width="${gridLineWidth}" stroke-dasharray="${dashArray}" />`,
      );
    }
    parts.push(`<g id="sector-grid">${gridLines.join("")}</g>`);
  }

  // 2. Nodes:
  const nodeParts = scene.nodes.map(
    (node) =>
      `<circle cx="${node.px.toFixed(2)}" cy="${node.py.toFixed(2)}" r="${node.radius.toFixed(2)}" fill="${escapeXml(node.color)}" />`,
  );
  parts.push(`<g id="nodes">${nodeParts.join("")}</g>`);

  // 3. Labels:
  const labelHaloWidth = (LABEL_HALO_WIDTH_PX * scene.graphPixelScale).toFixed(2);
  const labelParts = scene.labeledNodes.map(
    (node) =>
      `<text x="${(node.px + getLabelOffsetX(node.size, scene.graphPixelScale)).toFixed(2)}" y="${(node.py + node.fontSize / 3).toFixed(2)}" font-family="${LABEL_FONT_FAMILY}" font-weight="${LABEL_FONT_WEIGHT}" font-size="${node.fontSize.toFixed(2)}" fill="#000000">${escapeXml(node.displayLabel)}</text>`,
  );
  parts.push(
    `<g id="labels" stroke="#ffffff" stroke-width="${labelHaloWidth}" stroke-linejoin="round" paint-order="stroke fill" style="paint-order: stroke fill;">${labelParts.join("")}</g>`,
  );
  parts.push(`</g>`);

  // 4. Footer:
  if (scene.footer) {
    const f = scene.footer;
    const footerTop = scene.graphTop + scene.graphHeight;
    const dividerWidth = Math.max(1, scene.exportScale);
    const footerParts: string[] = [
      `<line x1="${f.paddingX.toFixed(2)}" y1="${footerTop.toFixed(2)}" x2="${(scene.width - f.paddingX).toFixed(2)}" y2="${footerTop.toFixed(2)}" stroke="#dcdcdc" stroke-width="${dividerWidth.toFixed(2)}" />`,
    ];

    for (const item of f.legendItems) {
      const discCx = item.x + f.discRadius;
      const discCy = footerTop + item.y - f.fontSize * 0.32;
      const textX = item.x + f.discRadius * 2 + f.fontSize * 0.45;
      const borderAttr = item.bordered
        ? ` stroke="#000000" stroke-width="${Math.max(0.75, 0.75 * scene.exportScale).toFixed(2)}"`
        : "";
      footerParts.push(
        `<circle cx="${discCx.toFixed(2)}" cy="${discCy.toFixed(2)}" r="${f.discRadius.toFixed(2)}" fill="${escapeXml(item.color)}"${borderAttr} />`,
        `<text x="${textX.toFixed(2)}" y="${(footerTop + item.y).toFixed(2)}" font-family="${LABEL_FONT_FAMILY}" font-weight="400" font-size="${f.fontSize.toFixed(2)}" fill="#111111">${escapeXml(item.label)}<tspan font-size="${f.detailFontSize.toFixed(2)}" fill="#444444">${escapeXml(item.details)}</tspan></text>`,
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

interface PreparedExportBase {
  visibleGraph: Graph;
  nodes: PositionedNode[];
  heatmapLayer: HeatmapLayer | null;
  bounds: ExportBounds | null;
  screenPxPerGraphUnit: number;
  legendEntries: LegendEntry[];
  recordsCount?: number;
}

function prepareExportBase(graph: Graph, options: ExportOptions = {}): PreparedExportBase {
  const visibleGraph = getVisibleSubgraph(graph, options.hiddenPartitions);
  const nodes = extractVisibleNodes(visibleGraph, options.hiddenPartitions);
  const heatmapLayer = options.showHeatmap ? renderHeatmapLayer(visibleGraph, { maxDimension: 2048 }) : null;
  const { bounds, screenPxPerGraphUnit } = computeGraphBounds(nodes, heatmapLayer, options);
  const legendEntries = buildLegendEntries(visibleGraph, options);
  const rawEntriesCount = graph.getAttribute("entriescount");
  const recordsCount = typeof rawEntriesCount === "number" && isFinite(rawEntriesCount) ? rawEntriesCount : undefined;
  return { visibleGraph, nodes, heatmapLayer, bounds, screenPxPerGraphUnit, legendEntries, recordsCount };
}

function buildGEXFString(visibleGraph: Graph): string {
  // GEXF always preserves visible edges regardless of heatmap mode:
  return write(visibleGraph);
}

function buildSVGString(base: PreparedExportBase, totalEdgeCount: number, options: ExportOptions = {}): string {
  const { width, graphHeight, header, footer } = computeDimensionsWithChrome(
    base.bounds,
    SVG_MAX_DIMENSION,
    base.legendEntries,
    options,
    base.recordsCount,
  );
  const scene = projectScene(
    base.visibleGraph,
    base.nodes,
    base.bounds,
    base.screenPxPerGraphUnit,
    base.heatmapLayer,
    width,
    graphHeight,
    header,
    footer,
    totalEdgeCount,
    options,
  );
  return renderSceneToSVG(scene);
}

async function buildPNGBlob(
  base: PreparedExportBase,
  totalEdgeCount: number,
  options: ExportOptions = {},
): Promise<Blob> {
  await ensureExportFontsLoaded();
  const { width, graphHeight, header, footer } = computeDimensionsWithChrome(
    base.bounds,
    PNG_MAX_DIMENSION,
    base.legendEntries,
    options,
    base.recordsCount,
  );
  const scene = projectScene(
    base.visibleGraph,
    base.nodes,
    base.bounds,
    base.screenPxPerGraphUnit,
    base.heatmapLayer,
    width,
    graphHeight,
    header,
    footer,
    totalEdgeCount,
    options,
  );
  const canvas = renderSceneToCanvas(scene);
  return canvasToBlob(canvas, "image/png");
}

async function buildPDFBytes(
  base: PreparedExportBase,
  totalEdgeCount: number,
  options: ExportOptions = {},
): Promise<Uint8Array> {
  await ensureExportFontsLoaded();
  const boundsWidth = base.bounds ? base.bounds.maxX - base.bounds.minX || 1 : 1;
  const boundsHeight = base.bounds ? base.bounds.maxY - base.bounds.minY || 1 : 1;

  // Choose A4 landscape when wider than tall, portrait otherwise, to minimize empty space:
  const isLandscape = boundsWidth >= boundsHeight;
  const pageWidthPt = isLandscape ? A4_LONG_PT : A4_SHORT_PT;
  const pageHeightPt = isLandscape ? A4_SHORT_PT : A4_LONG_PT;

  const availWidthPt = pageWidthPt - 2 * PDF_MARGIN_X_PT;
  const availHeightPt = pageHeightPt - 2 * PDF_MARGIN_Y_PT;

  // Render full printable A4 region at 300 DPI so the graph fills the space between header and footer:
  const pxPerPt = PDF_DPI / 72;
  const imgPxWidth = Math.max(1, Math.round(availWidthPt * pxPerPt));
  const imgPxHeight = Math.max(1, Math.round(availHeightPt * pxPerPt));
  const exportScale = Math.max(imgPxWidth, imgPxHeight) / REFERENCE_VIEWPORT_SIZE;

  const header = layoutHeader(imgPxWidth, exportScale, options.source, options.extractedAt, base.recordsCount);
  const footer = layoutFooter(imgPxWidth, exportScale, base.legendEntries);
  const headerHeight = header ? header.height : 0;
  const footerHeight = footer ? footer.height : 0;
  const graphHeight = Math.max(1, imgPxHeight - headerHeight - footerHeight);

  const scene = projectScene(
    base.visibleGraph,
    base.nodes,
    base.bounds,
    base.screenPxPerGraphUnit,
    base.heatmapLayer,
    imgPxWidth,
    graphHeight,
    header,
    footer,
    totalEdgeCount,
    options,
  );
  const canvas = renderSceneToCanvas(scene);
  const jpegBlob = await canvasToBlob(canvas, "image/jpeg", 0.95);
  const jpegBytes = new Uint8Array(await jpegBlob.arrayBuffer());

  return buildSingleImagePdf(
    jpegBytes,
    imgPxWidth,
    imgPxHeight,
    pageWidthPt,
    pageHeightPt,
    PDF_MARGIN_X_PT,
    PDF_MARGIN_Y_PT,
    availWidthPt,
    availHeightPt,
  );
}

export type StaticExportFormat = "gexf" | "svg" | "png" | "pdf";

export async function buildSelectedStaticExports(
  graph: Graph,
  formats: Set<StaticExportFormat>,
  options: ExportOptions = {},
): Promise<Partial<Record<StaticExportFormat, Uint8Array>>> {
  const result: Partial<Record<StaticExportFormat, Uint8Array>> = {};
  if (formats.size === 0) return result;

  const encoder = new TextEncoder();
  const needsVisualBase = formats.has("svg") || formats.has("png") || formats.has("pdf");

  if (needsVisualBase) {
    await ensureExportFontsLoaded();
    const base = prepareExportBase(graph, options);
    if (formats.has("gexf")) {
      result.gexf = encoder.encode(buildGEXFString(base.visibleGraph));
    }
    if (formats.has("svg")) {
      result.svg = encoder.encode(buildSVGString(base, graph.size, options));
    }
    if (formats.has("png")) {
      const pngBlob = await buildPNGBlob(base, graph.size, options);
      result.png = new Uint8Array(await pngBlob.arrayBuffer());
    }
    if (formats.has("pdf")) {
      result.pdf = await buildPDFBytes(base, graph.size, options);
    }
  } else if (formats.has("gexf")) {
    result.gexf = encoder.encode(buildGEXFString(getVisibleSubgraph(graph, options.hiddenPartitions)));
  }

  return result;
}

export function saveGEXF(graph: Graph, fileName: string, options: ExportOptions = {}): void {
  const gexfString = buildGEXFString(getVisibleSubgraph(graph, options.hiddenPartitions));
  saveAs(new Blob([gexfString], { type: "application/xml;charset=utf-8" }), fileName);
}

export function saveSVG(graph: Graph, fileName: string, options: ExportOptions = {}): void {
  const base = prepareExportBase(graph, options);
  const svgString = buildSVGString(base, graph.size, options);
  saveAs(new Blob([svgString], { type: "image/svg+xml;charset=utf-8" }), fileName);
}

export async function savePNG(graph: Graph, fileName: string, options: ExportOptions = {}): Promise<void> {
  const base = prepareExportBase(graph, options);
  const blob = await buildPNGBlob(base, graph.size, options);
  saveAs(blob, fileName);
}

export async function savePDF(graph: Graph, fileName: string, options: ExportOptions = {}): Promise<void> {
  const base = prepareExportBase(graph, options);
  const pdfBytes = await buildPDFBytes(base, graph.size, options);
  saveAs(new Blob([pdfBytes], { type: "application/pdf" }), fileName);
}
