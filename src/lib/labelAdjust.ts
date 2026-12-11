import Graph from "graphology";
import Sigma from "sigma";

import { LABEL_FONT_FAMILY, LABEL_FONT_WEIGHT } from "./consts";
import { getLabelOffsetX, getProportionalLabelSize, truncateLabel } from "./utils";

export interface LabelAdjustItem {
  id: string;
  size: number;
  isRef: boolean;
  labelWidth: number;
  halfHeight: number;
}

const LABEL_BOX_PADDING = 2;
const DEFAULT_SPEED = 0.035;
const MAX_STEP_PX = 0.8;

let measureContext: CanvasRenderingContext2D | null = null;
function getMeasureContext(): CanvasRenderingContext2D | null {
  if (!measureContext && typeof document !== "undefined") {
    measureContext = document.createElement("canvas").getContext("2d");
  }
  return measureContext;
}

function measureLabelWidth(text: string, fontSize: number): number {
  const ctx = getMeasureContext();
  if (ctx) {
    ctx.font = `${LABEL_FONT_WEIGHT} ${fontSize}px ${LABEL_FONT_FAMILY}`;
    return ctx.measureText(text).width;
  }
  return text.length * fontSize * 0.55;
}

/**
 * Collects all currently visible labeled nodes and pre-measures their rendered label boxes.
 */
export function prepareLabelAdjustItems(
  graph: Graph,
  hiddenPartitions: Set<string>,
  labelSizeScale = 1,
): LabelAdjustItem[] {
  const items: LabelAdjustItem[] = [];

  graph.forEachNode((id, attrs) => {
    const dataType = typeof attrs.dataType === "string" ? attrs.dataType : "";
    if (hiddenPartitions.has(dataType)) return;
    if (typeof attrs.x !== "number" || typeof attrs.y !== "number" || !isFinite(attrs.x) || !isFinite(attrs.y)) return;
    if (typeof attrs.label !== "string" || attrs.label.length === 0) return;

    const size = typeof attrs.size === "number" && isFinite(attrs.size) ? attrs.size : 2;
    const fontSize = getProportionalLabelSize(size, labelSizeScale);
    const displayLabel = truncateLabel(attrs.label);
    const labelWidth = measureLabelWidth(displayLabel, fontSize);
    const halfHeight = Math.max(size, fontSize * 0.6) + LABEL_BOX_PADDING;

    items.push({
      id,
      size,
      isRef: dataType === "refs",
      labelWidth,
      halfHeight,
    });
  });

  return items;
}

interface PositionedBox {
  item: LabelAdjustItem;
  vx: number;
  vy: number;
  left: number;
  right: number;
  cx: number;
  cy: number;
  hw: number;
  hh: number;
  dispX: number;
  dispY: number;
}

/**
 * Runs one slow repulsion step to separate overlapping node labels in viewport space
 * and applies only the moved nodes (and their incident edges when visible) via Sigma's
 * partial refresh without re-indexing the full graph on every frame.
 */
export function stepLabelAdjust(
  graph: Graph,
  sigma: Sigma,
  items: LabelAdjustItem[],
  dtMs: number,
  { speed = DEFAULT_SPEED, skipEdges = false }: { speed?: number; skipEdges?: boolean } = {},
): { movedCount: number; refsMoved: boolean } {
  if (items.length < 2) return { movedCount: 0, refsMoved: false };

  const boxes: PositionedBox[] = [];
  for (const item of items) {
    if (!graph.hasNode(item.id)) continue;
    const attrs = graph.getNodeAttributes(item.id);
    if (typeof attrs.x !== "number" || typeof attrs.y !== "number") continue;

    const { x: vx, y: vy } = sigma.graphToViewport({ x: attrs.x, y: attrs.y });
    const labelLeft = vx + getLabelOffsetX(item.size);
    const labelRight = labelLeft + item.labelWidth;
    const left = Math.min(vx - item.size, labelLeft) - LABEL_BOX_PADDING;
    const right = Math.max(vx + item.size, labelRight) + LABEL_BOX_PADDING;
    const hw = (right - left) / 2;
    const hh = item.halfHeight;

    boxes.push({
      item,
      vx,
      vy,
      left,
      right,
      cx: (left + right) / 2,
      cy: vy,
      hw,
      hh,
      dispX: 0,
      dispY: 0,
    });
  }

  // Sweep-and-prune along X for fast overlap detection:
  boxes.sort((a, b) => a.left - b.left);

  for (let i = 0; i < boxes.length; i++) {
    const a = boxes[i];
    for (let j = i + 1; j < boxes.length; j++) {
      const b = boxes[j];
      if (b.left >= a.right) break;

      const dx = b.cx - a.cx;
      const dy = b.cy - a.cy;
      const overlapX = a.hw + b.hw - Math.abs(dx);
      const overlapY = a.hh + b.hh - Math.abs(dy);

      if (overlapX > 0 && overlapY > 0) {
        // Separate along the axis requiring less displacement (typically Y for wide text labels):
        if (overlapY <= overlapX) {
          const sy = dy === 0 ? (i < j ? 1 : -1) : Math.sign(dy);
          const push = overlapY * 0.5;
          a.dispY -= sy * push;
          b.dispY += sy * push;
        } else {
          const sx = dx === 0 ? (i < j ? 1 : -1) : Math.sign(dx);
          const push = overlapX * 0.5;
          a.dispX -= sx * push;
          b.dispX += sx * push;
        }
      }
    }
  }

  const frameScale = Math.min(2, Math.max(0.25, dtMs / 16.67));
  const maxStep = MAX_STEP_PX * frameScale;
  const movedNodes: string[] = [];
  let refsMoved = false;

  for (const box of boxes) {
    let moveX = box.dispX * speed * frameScale;
    let moveY = box.dispY * speed * frameScale;
    const dist = Math.hypot(moveX, moveY);
    if (dist < 1e-3) continue;

    if (dist > maxStep) {
      const clampScale = maxStep / dist;
      moveX *= clampScale;
      moveY *= clampScale;
    }

    const nextGraphPos = sigma.viewportToGraph({ x: box.vx + moveX, y: box.vy + moveY });
    if (isFinite(nextGraphPos.x) && isFinite(nextGraphPos.y)) {
      const attrs = graph.getNodeAttributes(box.item.id);
      attrs.x = nextGraphPos.x;
      attrs.y = nextGraphPos.y;
      movedNodes.push(box.item.id);
      if (box.item.isRef) refsMoved = true;
    }
  }

  if (movedNodes.length > 0) {
    const movedEdges = new Set<string>();
    if (!skipEdges) {
      for (const nodeId of movedNodes) {
        graph.forEachEdge(nodeId, (edge) => movedEdges.add(edge));
      }
    }

    sigma.refresh({
      partialGraph: {
        nodes: movedNodes,
        edges: Array.from(movedEdges),
      },
      skipIndexation: true,
      schedule: true,
    });
  }

  return { movedCount: movedNodes.length, refsMoved };
}
