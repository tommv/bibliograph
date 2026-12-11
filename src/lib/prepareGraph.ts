import { wait } from "@ouestware/async";
import { largestConnectedComponent } from "graphology-components";
import { circular } from "graphology-layout";
import forceAtlas2 from "graphology-layout-forceatlas2";
import { subgraph } from "graphology-operators";
import { Coordinates } from "sigma/types";

import { fetchRefsLabels } from "./api";
import {
  FA2_OTHER_NODES_SETTINGS_OVERRIDES,
  FA2_REFS_SETTINGS_OVERRIDES,
  MAX_NODE_SIZE,
  MIN_NODE_SIZE,
} from "./consts";
import { sampleKPoints } from "./kMeans";
import { BiblioGraph } from "./types";
import { compactOpenAlexId } from "./utils";

const REFS_NODE_SIZE_FACTOR = 0.3;

const CORE_NODE_RATIO = 0.8;
const OUTER_MARGIN_RATIO = 0.0;
const TARGET_GAP_RATIO = 0.01;
const CLUSTER_PROXIMITY_RATIO = 0.05;
const NORMALIZED_GRAPH_SPAN = 1000;

const NOVERLAP_MARGIN_PX = 1;
const NOVERLAP_MAX_ITERATIONS = 75;
const NOVERLAP_DAMPING = 0.6;

interface Rect {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function isInsideRect(x: number, y: number, rect: Rect): boolean {
  return x >= rect.minX && x <= rect.maxX && y >= rect.minY && y <= rect.maxY;
}

function computeConvexHull(points: { x: number; y: number }[]): { x: number; y: number }[] {
  if (points.length <= 2) return points;

  const sorted = [...points].sort((a, b) => (a.x !== b.x ? a.x - b.x : a.y - b.y));
  const cross = (o: { x: number; y: number }, a: { x: number; y: number }, b: { x: number; y: number }): number =>
    (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);

  const lower: { x: number; y: number }[] = [];
  for (const p of sorted) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) {
      lower.pop();
    }
    lower.push(p);
  }

  const upper: { x: number; y: number }[] = [];
  for (let i = sorted.length - 1; i >= 0; i--) {
    const p = sorted[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) {
      upper.pop();
    }
    upper.push(p);
  }

  lower.pop();
  upper.pop();
  return [...lower, ...upper];
}

/**
 * Rotate the entire graph around its median center so that it occupies
 * the minimum possible vertical space (`maxY - minY`).
 *
 * By the rotating-calipers property of convex polygons, the global minimum
 * height of a 2D point set is always attained when one edge of its convex
 * hull is horizontal.
 */
function rotateGraphToMinimizeHeight(graph: BiblioGraph): void {
  const positionedNodes: { id: string; x: number; y: number }[] = [];
  graph.forEachNode((id, attrs) => {
    if (typeof attrs.x === "number" && typeof attrs.y === "number" && isFinite(attrs.x) && isFinite(attrs.y)) {
      positionedNodes.push({ id, x: attrs.x, y: attrs.y });
    }
  });

  if (positionedNodes.length < 2) return;

  const hull = computeConvexHull(positionedNodes);
  if (hull.length < 2) return;

  let bestAngle = 0;
  let bestHeight = Infinity;
  let bestWidth = -Infinity;

  const edgeCount = hull.length === 2 ? 1 : hull.length;
  for (let i = 0; i < edgeCount; i++) {
    const a = hull[i];
    const b = hull[(i + 1) % hull.length];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    if (dx === 0 && dy === 0) continue;

    // Normalize angle to (-PI/2, PI/2] since rotating by PI yields identical height & width:
    let angle = -Math.atan2(dy, dx);
    if (angle <= -Math.PI / 2) angle += Math.PI;
    else if (angle > Math.PI / 2) angle -= Math.PI;

    const cos = Math.cos(angle);
    const sin = Math.sin(angle);

    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;

    for (const p of hull) {
      const rx = p.x * cos - p.y * sin;
      const ry = p.x * sin + p.y * cos;
      if (rx < minX) minX = rx;
      if (rx > maxX) maxX = rx;
      if (ry < minY) minY = ry;
      if (ry > maxY) maxY = ry;
    }

    const w = maxX - minX;
    const h = maxY - minY;

    if (h < bestHeight - 1e-9 || (Math.abs(h - bestHeight) <= 1e-9 && w > bestWidth)) {
      bestHeight = h;
      bestWidth = w;
      bestAngle = angle;
    }
  }

  if (Math.abs(bestAngle) < 1e-12) return;

  const medX = median(positionedNodes.map((n) => n.x));
  const medY = median(positionedNodes.map((n) => n.y));
  const cos = Math.cos(bestAngle);
  const sin = Math.sin(bestAngle);
  for (const node of positionedNodes) {
    const dx = node.x - medX;
    const dy = node.y - medY;
    graph.mergeNodeAttributes(node.id, {
      x: medX + dx * cos - dy * sin,
      y: medY + dx * sin + dy * cos,
    });
  }
}

/**
 * Returns the distance `t >= 0` along unit ray `(x, y) + t * (ux, uy)` at which
 * the ray first enters `rect` (`0` if already inside, `Infinity` if it misses).
 */
function rayDistanceToRect(x: number, y: number, ux: number, uy: number, rect: Rect): number {
  if (isInsideRect(x, y, rect)) return 0;

  let tXMin = -Infinity;
  let tXMax = Infinity;
  if (ux === 0) {
    if (x < rect.minX || x > rect.maxX) return Infinity;
  } else {
    const t1 = (rect.minX - x) / ux;
    const t2 = (rect.maxX - x) / ux;
    tXMin = Math.min(t1, t2);
    tXMax = Math.max(t1, t2);
  }

  let tYMin = -Infinity;
  let tYMax = Infinity;
  if (uy === 0) {
    if (y < rect.minY || y > rect.maxY) return Infinity;
  } else {
    const t1 = (rect.minY - y) / uy;
    const t2 = (rect.maxY - y) / uy;
    tYMin = Math.min(t1, t2);
    tYMax = Math.max(t1, t2);
  }

  const tEnter = Math.max(tXMin, tYMin);
  const tExit = Math.min(tXMax, tYMax);
  if (tEnter > tExit || tExit < 0) return Infinity;
  return Math.max(0, tEnter);
}

/**
 * Phase 3: Identify the core rectangle enclosing 90% of nodes closest to the median center,
 * group outer nodes into peripheral clusters, and rigidly translate clusters extending
 * beyond the 10% outer margin toward the core center until they sit just outside the core.
 */
function pullPeripheralClusters(graph: BiblioGraph): void {
  const positionedNodes: { id: string; x: number; y: number }[] = [];
  graph.forEachNode((id, attrs) => {
    if (typeof attrs.x === "number" && typeof attrs.y === "number" && isFinite(attrs.x) && isFinite(attrs.y)) {
      positionedNodes.push({ id, x: attrs.x, y: attrs.y });
    }
  });

  if (positionedNodes.length < 10) return;

  // 1. Find the bounding rectangle of the 90% of nodes closest to the median center:
  const medX = median(positionedNodes.map((n) => n.x));
  const medY = median(positionedNodes.map((n) => n.y));

  const sortedByDist = [...positionedNodes].sort(
    (a, b) => (a.x - medX) ** 2 + (a.y - medY) ** 2 - ((b.x - medX) ** 2 + (b.y - medY) ** 2),
  );
  const coreCount = Math.ceil(positionedNodes.length * CORE_NODE_RATIO);
  const coreNodes = sortedByDist.slice(0, coreCount);

  const coreRect: Rect = {
    minX: Infinity,
    maxX: -Infinity,
    minY: Infinity,
    maxY: -Infinity,
  };
  for (const node of coreNodes) {
    if (node.x < coreRect.minX) coreRect.minX = node.x;
    if (node.x > coreRect.maxX) coreRect.maxX = node.x;
    if (node.y < coreRect.minY) coreRect.minY = node.y;
    if (node.y > coreRect.maxY) coreRect.maxY = node.y;
  }

  const coreWidth = coreRect.maxX - coreRect.minX;
  const coreHeight = coreRect.maxY - coreRect.minY;
  const coreSpan = Math.max(coreWidth, coreHeight);
  if (coreSpan === 0) return;

  const cx = (coreRect.minX + coreRect.maxX) / 2;
  const cy = (coreRect.minY + coreRect.maxY) / 2;

  const marginX = (coreWidth || coreSpan) * OUTER_MARGIN_RATIO;
  const marginY = (coreHeight || coreSpan) * OUTER_MARGIN_RATIO;
  const outerLimitRect: Rect = {
    minX: coreRect.minX - marginX,
    maxX: coreRect.maxX + marginX,
    minY: coreRect.minY - marginY,
    maxY: coreRect.maxY + marginY,
  };

  const gapX = (coreWidth || coreSpan) * TARGET_GAP_RATIO;
  const gapY = (coreHeight || coreSpan) * TARGET_GAP_RATIO;
  const paddedCoreRect: Rect = {
    minX: coreRect.minX - gapX,
    maxX: coreRect.maxX + gapX,
    minY: coreRect.minY - gapY,
    maxY: coreRect.maxY + gapY,
  };

  // Only nodes strictly outside the padded core rectangle are eligible to move:
  const outerNodes = positionedNodes.filter((n) => !isInsideRect(n.x, n.y, paddedCoreRect));
  if (outerNodes.length === 0) return;

  // 2. Group outer nodes into localized peripheral clusters by spatial proximity only
  // (avoiding long bridge edges that would anchor distant reference clusters to rim nodes):
  const parent = outerNodes.map((_, i) => i);
  const find = (i: number): number => {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]];
      i = parent[i];
    }
    return i;
  };
  const union = (a: number, b: number): void => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[ra] = rb;
  };

  // Union spatially close outer nodes:
  const proximitySq = (coreSpan * CLUSTER_PROXIMITY_RATIO) ** 2;
  for (let i = 0; i < outerNodes.length; i++) {
    for (let j = i + 1; j < outerNodes.length; j++) {
      const dx = outerNodes[i].x - outerNodes[j].x;
      const dy = outerNodes[i].y - outerNodes[j].y;
      if (dx * dx + dy * dy <= proximitySq) {
        union(i, j);
      }
    }
  }

  const clusters = new Map<number, { id: string; x: number; y: number }[]>();
  outerNodes.forEach((node, i) => {
    const root = find(i);
    const list = clusters.get(root);
    if (list) list.push(node);
    else clusters.set(root, [node]);
  });

  // 3. Rigidly translate each peripheral cluster that extends beyond core + 10%:
  clusters.forEach((cluster) => {
    const extendsPastMargin = cluster.some((n) => !isInsideRect(n.x, n.y, outerLimitRect));
    if (!extendsPastMargin) return;

    let clX = 0;
    let clY = 0;
    for (const node of cluster) {
      clX += node.x;
      clY += node.y;
    }
    clX /= cluster.length;
    clY /= cluster.length;

    const vx = cx - clX;
    const vy = cy - clY;
    const dist = Math.hypot(vx, vy);
    if (dist === 0) return;

    const ux = vx / dist;
    const uy = vy / dist;

    // Stop as soon as the closest node (or centroid) reaches the padded core boundary:
    let pullDist = rayDistanceToRect(clX, clY, ux, uy, paddedCoreRect);
    for (const node of cluster) {
      const nodeDist = rayDistanceToRect(node.x, node.y, ux, uy, paddedCoreRect);
      if (nodeDist < pullDist) pullDist = nodeDist;
    }

    if (!isFinite(pullDist) || pullDist <= 0) return;

    const shiftX = pullDist * ux;
    const shiftY = pullDist * uy;
    for (const node of cluster) {
      graph.mergeNodeAttributes(node.id, {
        x: node.x + shiftX,
        y: node.y + shiftY,
      });
    }
  });
}

/**
 * Uniformly scale and center graph coordinates around (0, 0) to a standard span
 * so GEXF (Gephi) and SVG/heatmap exports preserve clean, proportional node sizes
 * regardless of the raw ForceAtlas2 coordinate scale.
 */
function normalizeGraphCoordinates(graph: BiblioGraph, targetSpan = NORMALIZED_GRAPH_SPAN): void {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;

  graph.forEachNode((_, attrs) => {
    if (typeof attrs.x === "number" && typeof attrs.y === "number" && isFinite(attrs.x) && isFinite(attrs.y)) {
      if (attrs.x < minX) minX = attrs.x;
      if (attrs.x > maxX) maxX = attrs.x;
      if (attrs.y < minY) minY = attrs.y;
      if (attrs.y > maxY) maxY = attrs.y;
    }
  });

  if (!isFinite(minX) || !isFinite(minY)) return;

  const span = Math.max(maxX - minX, maxY - minY);
  if (span <= 0) return;

  const cx = (minX + maxX) / 2;
  const cy = (minY + maxY) / 2;
  const scale = targetSpan / span;

  graph.updateEachNodeAttributes(
    (_, attrs) => {
      if (typeof attrs.x !== "number" || typeof attrs.y !== "number") return attrs;
      return {
        ...attrs,
        x: (attrs.x - cx) * scale,
        y: (attrs.y - cy) * scale,
      };
    },
    { attributes: ["x", "y"] },
  );
}

/**
 * Selective Noverlap pass: resolves circle overlaps exclusively among colored metadata
 * nodes (`dataType !== "refs"`), leaving reference nodes fixed and allowing metadata
 * nodes to overlap reference nodes freely.
 */
function preventMetadataNodeOverlap(graph: BiblioGraph): void {
  const viewportSpan =
    typeof window !== "undefined" ? Math.max(300, Math.min(window.innerWidth - 60, window.innerHeight - 160)) : 800;
  // Convert screen-pixel node radii into normalized graph coordinate units:
  const graphUnitsPerPx = Math.min(1.8, Math.max(1.0, NORMALIZED_GRAPH_SPAN / viewportSpan));

  interface CircleNode {
    id: string;
    x: number;
    y: number;
    r: number;
    dispX: number;
    dispY: number;
  }

  const nodes: CircleNode[] = [];
  let maxRadius = 0;

  graph.forEachNode((id, attrs) => {
    if (attrs.dataType === "refs") return;
    if (typeof attrs.x !== "number" || typeof attrs.y !== "number" || !isFinite(attrs.x) || !isFinite(attrs.y)) return;

    const size = typeof attrs.size === "number" && isFinite(attrs.size) ? attrs.size : MIN_NODE_SIZE;
    const r = (size + NOVERLAP_MARGIN_PX) * graphUnitsPerPx;
    if (r > maxRadius) maxRadius = r;
    nodes.push({ id, x: attrs.x, y: attrs.y, r, dispX: 0, dispY: 0 });
  });

  if (nodes.length < 2) return;

  const maxStep = Math.max(1, maxRadius * 2);

  for (let iter = 0; iter < NOVERLAP_MAX_ITERATIONS; iter++) {
    for (let i = 0; i < nodes.length; i++) {
      nodes[i].dispX = 0;
      nodes[i].dispY = 0;
    }

    // Sweep-and-prune along X for fast overlap detection:
    nodes.sort((a, b) => a.x - a.r - (b.x - b.r));

    let maxOverlap = 0;
    for (let i = 0; i < nodes.length; i++) {
      const a = nodes[i];
      const aRight = a.x + a.r;
      for (let j = i + 1; j < nodes.length; j++) {
        const b = nodes[j];
        if (b.x - b.r >= aRight) break;

        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const minDist = a.r + b.r;
        const distSq = dx * dx + dy * dy;

        if (distSq < minDist * minDist) {
          let ux: number;
          let uy: number;
          let overlap: number;

          if (distSq < 1e-8) {
            // Deterministic tie-breaker for coincident nodes:
            const angle = (((i * 7 + j * 13) % 360) * Math.PI) / 180;
            ux = Math.cos(angle);
            uy = Math.sin(angle);
            overlap = minDist;
          } else {
            const dist = Math.sqrt(distSq);
            ux = dx / dist;
            uy = dy / dist;
            overlap = minDist - dist;
          }

          if (overlap > maxOverlap) maxOverlap = overlap;

          const push = overlap * 0.5;
          a.dispX -= ux * push;
          a.dispY -= uy * push;
          b.dispX += ux * push;
          b.dispY += uy * push;
        }
      }
    }

    if (maxOverlap < 0.05) break;

    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      let mx = n.dispX * NOVERLAP_DAMPING;
      let my = n.dispY * NOVERLAP_DAMPING;
      const dist = Math.hypot(mx, my);
      if (dist > maxStep) {
        const clamp = maxStep / dist;
        mx *= clamp;
        my *= clamp;
      }
      n.x += mx;
      n.y += my;
    }
  }

  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    graph.mergeNodeAttributes(n.id, { x: n.x, y: n.y });
  }
}

export async function handleLayout(graph: BiblioGraph): Promise<BiblioGraph> {
  const refsNodes: string[] = [];
  const noneRefsNodes: string[] = [];
  graph.forEachNode((node, attributes) => (attributes.dataType === "refs" ? refsNodes : noneRefsNodes).push(node));

  const refsGraph = subgraph(graph, refsNodes);
  circular.assign(refsGraph);
  const positions = forceAtlas2(refsGraph, {
    iterations: 1000,
    settings: {
      ...forceAtlas2.inferSettings(refsGraph),
      ...FA2_REFS_SETTINGS_OVERRIDES,
    },
  });

  await wait();

  // Apply newly found positions into the *input* graph (and fix those nodes):
  refsGraph.forEachNode((refNode: string) =>
    graph.mergeNodeAttributes(refNode, {
      ...positions[refNode],
      fixed: true,
    }),
  );

  await wait();

  // 2. Put each none-ref node to the barycenter of its neighbors:
  noneRefsNodes.forEach((noneRefNode, i) => {
    const neighborsCount = graph.neighbors(noneRefNode).length;
    let x = 0;
    let y = 0;

    graph.forEachNeighbor(noneRefNode, (neighbor: string) => {
      if (!positions[neighbor]) return;
      x += positions[neighbor].x;
      y += positions[neighbor].y;
    });

    // Add some very tiny and unique vector, to prevent nodes to have exactly the same coordinates.
    // Also, the tiny vector must not be random, so that the layout remains reproducible:
    graph.mergeNodeAttributes(noneRefNode, {
      x: x / neighborsCount + Math.cos((Math.PI * 2 * i) / noneRefsNodes.length) / 100,
      y: y / neighborsCount + Math.sin((Math.PI * 2 * i) / noneRefsNodes.length) / 100,
    });
  });

  await wait();

  // 3. Run some FA2 to get a proper layout for none-ref nodes:
  forceAtlas2.assign(graph, {
    iterations: 200,
    settings: {
      ...forceAtlas2.inferSettings(graph),
      ...FA2_OTHER_NODES_SETTINGS_OVERRIDES,
    },
  });

  await wait();

  // 4. Pull distant peripheral clusters closer to the core rectangle while preserving their shape:
  pullPeripheralClusters(graph);

  await wait();

  // 5. Rotate the graph so that it occupies the minimum vertical space:
  rotateGraphToMinimizeHeight(graph);

  await wait();

  // 6. Normalize coordinates to a standard span so GEXF and SVG exports keep clean proportions:
  normalizeGraphCoordinates(graph);

  await wait();

  // 7. Prevent overlaps among colored metadata nodes while keeping `refs` nodes fixed:
  preventMetadataNodeOverlap(graph);

  await wait();

  return graph;
}

export async function prepareGraph(graph: BiblioGraph): Promise<BiblioGraph> {
  const largest = largestConnectedComponent(graph);
  let mainGraph = subgraph(graph, largest);

  // 1. Prepare graph:

  // Copy graph attributes
  const graphAttributes = graph.getAttributes();
  for (const key in graphAttributes) {
    mainGraph.setAttribute(key, graphAttributes[key]);
  }

  await wait();

  // Calculate min and max occurrences independently per node partition on the displayed graph:
  const minNbArticles: Record<string, number> = {};
  const maxNbArticles: Record<string, number> = {};
  mainGraph.forEachNode((_node, attributes) => {
    const type = attributes.dataType;
    const count = attributes.nbArticles || 1;
    if (minNbArticles[type] === undefined || count < minNbArticles[type]) minNbArticles[type] = count;
    if (maxNbArticles[type] === undefined || count > maxNbArticles[type]) maxNbArticles[type] = count;
  });

  await wait();

  // Scale node sizes per partition so every partition spans [MIN_NODE_SIZE, MAX_NODE_SIZE] (by area),
  // with `refs` scaled to half the size of other node partitions:
  const minArea = MIN_NODE_SIZE * MIN_NODE_SIZE;
  const maxArea = MAX_NODE_SIZE * MAX_NODE_SIZE;
  mainGraph.forEachNode((node, attributes) => {
    const type = attributes.dataType;
    const count = attributes.nbArticles || 1;
    const min = minNbArticles[type];
    const max = maxNbArticles[type];
    const normalized = max > min ? (count - min) / (max - min) : 0.5;
    const baseSize = Math.sqrt(minArea + normalized * (maxArea - minArea));
    mainGraph.setNodeAttribute(node, "size", type === "refs" ? baseSize * REFS_NODE_SIZE_FACTOR : baseSize);
  });

  await wait();

  // 2. Handle layout:
  mainGraph = await handleLayout(mainGraph);

  await wait();

  // 3. Sample refs labels:
  const allRefs = mainGraph
    .filterNodes((_, attributes) => attributes.dataType === "refs")
    .map((node) => {
      const { x, y } = mainGraph.getNodeAttributes(node) as Coordinates;
      return { id: node, coordinates: { x, y } };
    });
  const refsWithLabels = new Set((allRefs.length > 20 ? sampleKPoints(allRefs, 15, 5) : allRefs).map((p) => p.id));

  // use compactOpenAlexId utils to make sure we can use 100-size batches for download by reducing URL size
  const labels = await fetchRefsLabels(allRefs.map((p) => compactOpenAlexId(p.id)));
  mainGraph.forEachNode((node, attributes) => {
    if (attributes.dataType === "refs") {
      const label = labels[attributes.entityId] || null;
      mainGraph.mergeNodeAttributes(node, {
        allLabel: label,
        label: refsWithLabels.has(node) ? label : null,
      });
    }
  });

  return mainGraph;
}
