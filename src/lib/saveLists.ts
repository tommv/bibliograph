import { saveAs } from "file-saver";
import Graph from "graphology";
import { keys, sortBy } from "lodash";

import { DEFAULT_METADATA_COLOR, FIELDS_META } from "./consts";
import { ExportOptions, buildExportHeaderContent } from "./saveHelpers";
import { FieldID } from "./types";

const LISTS_PARTITION_ORDER: FieldID[] = [
  "records",
  "refs",
  "fields",
  "subfields",
  "keywords",
  "topics",
  "sources",
  "authors",
  "institutions",
  "countries",
  "funders",
  "years",
];

const SECTOR_TITLES: [string, string, string][] = [
  ["Top-left", "Top-center", "Top-right"],
  ["Middle-left", "Middle-center", "Middle-right"],
  ["Bottom-left", "Bottom-center", "Bottom-right"],
];

const TOP_NODES_PER_PARTITION = 5;

interface PartitionSpec {
  id: string;
  label: string;
  color: string;
  bordered?: boolean;
}

interface RankedNode {
  label: string;
  count: number;
  size: number;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function getVisiblePartitions(graph: Graph, options: ExportOptions): PartitionSpec[] {
  const hiddenPartitions = options.hiddenPartitions;
  const countsByType = new Map<string, number>();

  graph.forEachNode((_, attrs) => {
    if (typeof attrs.x !== "number" || typeof attrs.y !== "number" || !isFinite(attrs.x) || !isFinite(attrs.y)) {
      return;
    }
    const dataType = typeof attrs.dataType === "string" ? attrs.dataType : "";
    if (!dataType) return;
    countsByType.set(dataType, (countsByType.get(dataType) || 0) + 1);
  });

  const partitions: PartitionSpec[] = [];

  for (const field of LISTS_PARTITION_ORDER) {
    if (hiddenPartitions?.has(field)) continue;
    if ((countsByType.get(field) || 0) === 0) continue;
    const { label, color } = FIELDS_META[field];
    partitions.push({
      id: field,
      label,
      color,
      bordered: field === "refs",
    });
  }

  if (options.customFields) {
    sortBy(keys(options.customFields)).forEach((customField, i) => {
      if (hiddenPartitions?.has(customField)) return;
      if ((countsByType.get(customField) || 0) === 0) return;
      const color = i < DEFAULT_METADATA_COLOR.length ? DEFAULT_METADATA_COLOR[i] : "pink";
      partitions.push({
        id: customField,
        label: customField,
        color,
      });
    });
  }

  return partitions;
}

export function buildListsHTMLString(graph: Graph, options: ExportOptions = {}): string {
  const hiddenPartitions = options.hiddenPartitions;
  const visiblePartitions = getVisiblePartitions(graph, options);
  const visiblePartitionIds = new Set(visiblePartitions.map((p) => p.id));

  // Compute the bounding box matching the network displayed on screen (keeping `refs` nodes in bounds):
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

  const spanX = isFinite(minX) && isFinite(maxX) ? maxX - minX : 0;
  const spanY = isFinite(minY) && isFinite(maxY) ? maxY - minY : 0;

  // Initialize 3x3 grid of partition buckets:
  const grid: Map<string, RankedNode[]>[][] = Array.from({ length: 3 }, () =>
    Array.from({ length: 3 }, () => new Map<string, RankedNode[]>()),
  );

  if (isFinite(minX) && isFinite(minY)) {
    graph.forEachNode((id, attrs) => {
      if (typeof attrs.x !== "number" || typeof attrs.y !== "number" || !isFinite(attrs.x) || !isFinite(attrs.y)) {
        return;
      }
      const dataType = typeof attrs.dataType === "string" ? attrs.dataType : "";
      if (!visiblePartitionIds.has(dataType)) return;

      const col = spanX > 0 ? Math.min(2, Math.max(0, Math.floor(((attrs.x - minX) / spanX) * 3))) : 1;
      // In Sigma / Graphology coordinates, +Y points up so maxY is the top row (row 0):
      const row = spanY > 0 ? Math.min(2, Math.max(0, Math.floor(((maxY - attrs.y) / spanY) * 3))) : 1;

      const fullLabel =
        (typeof attrs.allLabel === "string" && attrs.allLabel.trim()) ||
        (typeof attrs.label === "string" && attrs.label.trim()) ||
        (typeof attrs.entityId === "string" && attrs.entityId.trim()) ||
        id;
      const count = typeof attrs.nbArticles === "number" && isFinite(attrs.nbArticles) ? attrs.nbArticles : 0;
      const size = typeof attrs.size === "number" && isFinite(attrs.size) ? attrs.size : 0;

      const cellMap = grid[row][col];
      const bucket = cellMap.get(dataType);
      const entry: RankedNode = { label: fullLabel, count, size };
      if (bucket) bucket.push(entry);
      else cellMap.set(dataType, [entry]);
    });
  }

  const rawEntriesCount = graph.getAttribute("entriescount");
  const recordsCount = typeof rawEntriesCount === "number" && isFinite(rawEntriesCount) ? rawEntriesCount : undefined;
  const headerContent = buildExportHeaderContent(options.source, options.extractedAt, recordsCount);
  const pageTitle = headerContent?.title || "Scientometric landscape";

  const headerHtml = headerContent
    ? `<header class="page-header">
      <h1>${escapeHtml(headerContent.title)}</h1>
      ${headerContent.subtitles.map((line) => `<p class="page-subtitle">${escapeHtml(line)}</p>`).join("\n      ")}
    </header>`
    : "";

  const rowsHtml = SECTOR_TITLES.map((rowTitles, rowIdx) => {
    const cellsHtml = rowTitles
      .map((sectorTitle, colIdx) => {
        const cellMap = grid[rowIdx][colIdx];
        const partitionsHtml = visiblePartitions
          .map((partition) => {
            const nodes = cellMap.get(partition.id) || [];
            nodes.sort((a, b) => b.count - a.count || b.size - a.size || a.label.localeCompare(b.label));
            const topNodes = nodes.slice(0, TOP_NODES_PER_PARTITION);

            const discClass = partition.bordered ? "color-disc is-bordered" : "color-disc";
            const subtitleHtml = `<h3 class="partition-title"><span class="${discClass}" style="background-color: ${escapeHtml(partition.color)};"></span>${escapeHtml(partition.label)}</h3>`;

            if (topNodes.length === 0) {
              return `<div class="partition-block">${subtitleHtml}<p class="empty-sector">[no node in the sector]</p></div>`;
            }

            const itemsHtml = topNodes.map((node) => `<li>${escapeHtml(node.label)} (${node.count})</li>`).join("");

            return `<div class="partition-block">${subtitleHtml}<ul class="node-list">${itemsHtml}</ul></div>`;
          })
          .join("\n");

        return `<td>
          <h2 class="sector-title">${escapeHtml(sectorTitle)}</h2>
          ${partitionsHtml}
        </td>`;
      })
      .join("\n");

    return `<tr>\n${cellsHtml}\n</tr>`;
  }).join("\n");

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${escapeHtml(pageTitle)}</title>
    <style>
      * {
        box-sizing: border-box;
      }

      body {
        margin: 0;
        padding: 20px 24px 28px;
        background: #ffffff;
        color: #111111;
        font-family: Aptos, Calibri, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
        font-size: 13px;
        font-weight: 400;
        line-height: 1.4;
      }

      .page-header {
        text-align: center;
        margin-bottom: 16px;
        padding-bottom: 10px;
        border-bottom: 1px solid #cccccc;
      }

      .page-header h1 {
        margin: 0 0 4px;
        font-size: 18px;
        font-weight: 700;
        line-height: 1.3;
        color: #111111;
      }

      .page-subtitle {
        margin: 2px 0 0;
        font-size: 12px;
        font-weight: 400;
        color: #444444;
        overflow-wrap: anywhere;
      }

      .sector-grid {
        width: 100%;
        table-layout: fixed;
        border-collapse: collapse;
      }

      .sector-grid td {
        width: 33.3333%;
        vertical-align: top;
        border: 1px solid #cccccc;
        padding: 12px 14px;
      }

      .sector-title {
        margin: 0 0 10px;
        padding-bottom: 4px;
        border-bottom: 1px solid #e0e0e0;
        font-size: 15px;
        font-weight: 700;
        color: #111111;
      }

      .partition-block {
        margin-bottom: 8px;
      }

      .partition-block:last-child {
        margin-bottom: 0;
      }

      .partition-title {
        margin: 0 0 2px;
        font-size: 13px;
        font-weight: 700;
        color: #111111;
        display: flex;
        align-items: center;
        gap: 6px;
      }

      .color-disc {
        display: inline-block;
        flex-shrink: 0;
        width: 9px;
        height: 9px;
        border-radius: 50%;
      }

      .color-disc.is-bordered {
        border: 1px solid #000000;
      }

      .node-list {
        list-style: none;
        margin: 0;
        padding-left: 15px;
        font-weight: 400;
        line-height: 1.2;
      }

      .node-list li {
        margin: 0;
        font-weight: 400;
        overflow-wrap: anywhere;
      }

      .empty-sector {
        margin: 0;
        padding-left: 15px;
        font-weight: 400;
        color: #555555;
      }

      @media print {
        body {
          padding: 8px;
          font-size: 11px;
        }
        .sector-grid td {
          padding: 8px 10px;
        }
      }
    </style>
  </head>
  <body>
    ${headerHtml}
    <table class="sector-grid">
      <tbody>
        ${rowsHtml}
      </tbody>
    </table>
  </body>
</html>
`;
}

export function saveListsHTML(graph: Graph, fileName: string, options: ExportOptions = {}): void {
  const html = buildListsHTMLString(graph, options);
  saveAs(new Blob([html], { type: "text/html;charset=utf-8" }), fileName);
}
