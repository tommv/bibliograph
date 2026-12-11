import { saveAs } from "file-saver";
import Graph from "graphology";

import { buildHTMLString } from "./saveHTML";
import { ExportOptions, StaticExportFormat, buildSelectedStaticExports } from "./saveHelpers";
import { buildListsHTMLString } from "./saveLists";

export type ExportFormat = "gexf" | "svg" | "png" | "pdf" | "html" | "lists";

export const EXPORT_FORMAT_OPTIONS: { id: ExportFormat; label: string; fileName: string }[] = [
  { id: "gexf", label: "GEXF", fileName: "graph-export.gexf" },
  { id: "svg", label: "SVG", fileName: "graph-export.svg" },
  { id: "png", label: "PNG", fileName: "graph-export.png" },
  { id: "pdf", label: "PDF", fileName: "graph-export.pdf" },
  { id: "html", label: "HTML", fileName: "graph-export.html" },
  { id: "lists", label: "LISTS", fileName: "graph-lists.html" },
];

interface ZipEntry {
  name: string;
  data: Uint8Array;
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function getDosDateTime(date: Date): { dosTime: number; dosDate: number } {
  const year = Math.max(1980, Math.min(2107, date.getFullYear()));
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const hours = date.getHours();
  const minutes = date.getMinutes();
  const seconds = Math.floor(date.getSeconds() / 2);

  const dosTime = (hours << 11) | (minutes << 5) | seconds;
  const dosDate = ((year - 1980) << 9) | (month << 5) | day;
  return { dosTime, dosDate };
}

/**
 * Builds a standards-compliant ZIP archive (STORE method, UTF-8 filenames)
 * with zero external dependencies.
 */
export function buildZip(entries: ZipEntry[], date = new Date()): Uint8Array {
  const encoder = new TextEncoder();
  const { dosTime, dosDate } = getDosDateTime(date);

  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;
  let centralSize = 0;

  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name);
    const data = entry.data;
    const checksum = crc32(data);
    const size = data.length;

    // Local file header (30 bytes + filename):
    const localHeader = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(localHeader.buffer);
    lv.setUint32(0, 0x04034b50, true); // Local file header signature
    lv.setUint16(4, 20, true); // Version needed to extract (2.0)
    lv.setUint16(6, 0x0800, true); // UTF-8 filename flag
    lv.setUint16(8, 0, true); // Compression method: 0 = STORE
    lv.setUint16(10, dosTime, true);
    lv.setUint16(12, dosDate, true);
    lv.setUint32(14, checksum, true);
    lv.setUint32(18, size, true);
    lv.setUint32(22, size, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true); // Extra field length
    localHeader.set(nameBytes, 30);

    localParts.push(localHeader, data);

    // Central directory file header (46 bytes + filename):
    const centralHeader = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(centralHeader.buffer);
    cv.setUint32(0, 0x02014b50, true); // Central directory signature
    cv.setUint16(4, 20, true); // Version made by
    cv.setUint16(6, 20, true); // Version needed to extract
    cv.setUint16(8, 0x0800, true); // UTF-8 filename flag
    cv.setUint16(10, 0, true); // Compression method: 0 = STORE
    cv.setUint16(12, dosTime, true);
    cv.setUint16(14, dosDate, true);
    cv.setUint32(16, checksum, true);
    cv.setUint32(20, size, true);
    cv.setUint32(24, size, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true); // Extra field length
    cv.setUint16(32, 0, true); // File comment length
    cv.setUint16(34, 0, true); // Disk number start
    cv.setUint16(36, 0, true); // Internal file attributes
    cv.setUint32(38, 0, true); // External file attributes
    cv.setUint32(42, offset, true); // Relative offset of local header
    centralHeader.set(nameBytes, 46);

    centralParts.push(centralHeader);
    offset += localHeader.length + size;
    centralSize += centralHeader.length;
  }

  // End of central directory record (22 bytes):
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true); // EOCD signature
  ev.setUint16(4, 0, true); // Disk number
  ev.setUint16(6, 0, true); // Start disk
  ev.setUint16(8, entries.length, true); // Entries on this disk
  ev.setUint16(10, entries.length, true); // Total entries
  ev.setUint32(12, centralSize, true); // Size of central directory
  ev.setUint32(16, offset, true); // Offset of central directory
  ev.setUint16(20, 0, true); // Comment length

  const totalLength = offset + centralSize + eocd.length;
  const output = new Uint8Array(totalLength);
  let cursor = 0;
  for (const part of localParts) {
    output.set(part, cursor);
    cursor += part.length;
  }
  for (const part of centralParts) {
    output.set(part, cursor);
    cursor += part.length;
  }
  output.set(eocd, cursor);
  return output;
}

export async function saveSelectedZip(
  graph: Graph,
  selectedFormats: Set<ExportFormat>,
  fileName = "bibliograph-export.zip",
  options: ExportOptions = {},
): Promise<void> {
  if (selectedFormats.size === 0) return;

  const folderName = fileName.replace(/\.zip$/i, "") || "bibliograph-export";
  const encoder = new TextEncoder();

  const staticFormats = new Set<StaticExportFormat>();
  (["gexf", "svg", "png", "pdf"] as const).forEach((fmt) => {
    if (selectedFormats.has(fmt)) staticFormats.add(fmt);
  });

  const [staticExports, htmlString] = await Promise.all([
    buildSelectedStaticExports(graph, staticFormats, options),
    selectedFormats.has("html") ? buildHTMLString(graph, options) : Promise.resolve(null),
  ]);

  const entries: ZipEntry[] = [];
  for (const { id, fileName: entryFileName } of EXPORT_FORMAT_OPTIONS) {
    if (!selectedFormats.has(id)) continue;
    if (id === "gexf" || id === "svg" || id === "png" || id === "pdf") {
      const data = staticExports[id];
      if (data) entries.push({ name: `${folderName}/${entryFileName}`, data });
    } else if (id === "html" && htmlString !== null) {
      entries.push({ name: `${folderName}/${entryFileName}`, data: encoder.encode(htmlString) });
    } else if (id === "lists") {
      entries.push({
        name: `${folderName}/${entryFileName}`,
        data: encoder.encode(buildListsHTMLString(graph, options)),
      });
    }
  }

  if (entries.length === 0) return;

  const zipBytes = buildZip(entries);
  saveAs(new Blob([zipBytes], { type: "application/zip" }), fileName);
}
