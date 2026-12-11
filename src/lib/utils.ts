import { wait } from "@ouestware/async";
import JSON5 from "json5";
import { forEach, isPlainObject } from "lodash";
import { NodeCircleProgram, drawDiscNodeHover } from "sigma/rendering";
import { Settings } from "sigma/settings";
import { NodeDisplayData, PartialButFor } from "sigma/types";

import { LABEL_HALO_WIDTH_PX, MAX_NODE_SIZE, MIN_NODE_SIZE } from "./consts";

export function unflattenObject<T = Record<string, unknown>>(
  o: Record<string, string>,
  {
    arrayKeys = [],
    jsonKeys = [],
    numberKeys = [],
    booleanKeys = [],
    casts = {},
  }: {
    arrayKeys?: string[];
    jsonKeys?: string[];
    numberKeys?: string[];
    booleanKeys?: string[];
    casts?: Record<string, (v?: string) => unknown>;
  } = {},
) {
  const typeCasts: Record<string, (v?: string) => unknown> = {};
  jsonKeys.forEach((key) => (typeCasts[key] = (v) => (typeof v === "string" && !!v ? JSON5.parse(v) : undefined)));
  numberKeys.forEach((key) => (typeCasts[key] = (v) => (typeof v === "string" && !!v ? +v : undefined)));
  booleanKeys.forEach((key) => (typeCasts[key] = (v) => (typeof v === "string" && !!v ? v === "True" : undefined)));

  const fullCasts = {
    ...typeCasts,
    ...casts,
  };

  const arrayKeysSet = new Set(arrayKeys);
  const res: Record<string, unknown> = {};
  forEach(o, (value, fullKey) => {
    const path = fullKey.split(".");
    let arrayValue = [value];

    path.reduce(
      (iter, key, step, a) => {
        const isLastStep = step === a.length - 1;
        const partialPath = a.slice(0, step + 1).join(".");

        if (arrayKeysSet.has(partialPath)) {
          arrayValue = value ? value.split("|") : [];
          iter[0][key] = arrayValue.map(() => ({}));
          return iter[0][key] as unknown as Record<string, unknown>[];
        }

        return iter.map((o, i) => {
          const v = arrayValue[i];
          if (!isLastStep) {
            if (!isPlainObject(o[key])) o[key] = {};
          } else {
            o[key] = fullCasts[fullKey] ? fullCasts[fullKey](v) : v;
          }
          return o[key] as Record<string, unknown>;
        });
      },
      [res],
    );
  });
  return res as unknown as T;
}

const LABEL_SIZE_RATIO = 2;
const MIN_LABEL_SIZE = 4;
const MAX_LABEL_SIZE = 11;
const HOVER_LABEL_SIZE = 14;
const MAX_DISPLAY_LABEL_LENGTH = 28;
const NODE_HOVER_PADDING_PX = 3;

export class HoverPaddedNodeCircleProgram extends NodeCircleProgram {
  getDefinition() {
    const def = super.getDefinition();
    const paddedSizeLine = `#ifdef PICKING_MODE
  float size = a_size > 0.0 ? (a_size / u_sizeRatio + ${NODE_HOVER_PADDING_PX.toFixed(1)}) * u_correctionRatio * 4.0 : 0.0;
  #else
  float size = a_size * u_correctionRatio / u_sizeRatio * 4.0;
  #endif`;
    return {
      ...def,
      VERTEX_SHADER_SOURCE: def.VERTEX_SHADER_SOURCE.replace(
        "float size = a_size * u_correctionRatio / u_sizeRatio * 4.0;",
        paddedSizeLine,
      ),
    };
  }
}

const MIN_EDGE_OPACITY_COUNT = 1000;
const MAX_EDGE_OPACITY_COUNT = 500000;
const MIN_SIGMA_EDGE_OPACITY = 0.5;
const MAX_SIGMA_EDGE_OPACITY = 0.85;

export function getEdgeOpacity(
  edgeCount: number,
  minOpacity = MIN_SIGMA_EDGE_OPACITY,
  maxOpacity = MAX_SIGMA_EDGE_OPACITY,
): number {
  if (edgeCount <= MIN_EDGE_OPACITY_COUNT) return maxOpacity;
  if (edgeCount >= MAX_EDGE_OPACITY_COUNT) return minOpacity;

  const t =
    (Math.log10(edgeCount) - Math.log10(MIN_EDGE_OPACITY_COUNT)) /
    (Math.log10(MAX_EDGE_OPACITY_COUNT) - Math.log10(MIN_EDGE_OPACITY_COUNT));
  return maxOpacity * Math.pow(minOpacity / maxOpacity, t);
}

export function getProportionalLabelSize(nodeSize: number, scale = 1): number {
  return Math.max(MIN_LABEL_SIZE, Math.min(MAX_LABEL_SIZE, nodeSize * LABEL_SIZE_RATIO)) * scale;
}

/**
 * Returns the horizontal offset from a node's center to the start of its label:
 * - At `nodeSize <= MIN_NODE_SIZE`: starts 1px past the right border (`+nodeSize + 1`).
 * - At `nodeSize >= MAX_NODE_SIZE`: starts at the left border (`-nodeSize`).
 * - Smoothly interpolated in between.
 */
export function getLabelOffsetX(nodeSize: number, exportScale = 1): number {
  const span = MAX_NODE_SIZE - MIN_NODE_SIZE;
  const t = span > 0 ? Math.max(0, Math.min(1, (nodeSize - MIN_NODE_SIZE) / span)) : 0;
  const rightEdgeOffset = nodeSize + 1;
  const leftEdgeOffset = -nodeSize;
  return (rightEdgeOffset + t * (leftEdgeOffset - rightEdgeOffset)) * exportScale;
}

export function getSigmaLabelSettings(level: number): {
  labelDensity: number;
  labelRenderedSizeThreshold: number;
} {
  if (level <= 0) {
    return {
      labelDensity: 0,
      labelRenderedSizeThreshold: 100,
    };
  }

  return {
    labelDensity: Math.pow(level / 22, 2),
    labelRenderedSizeThreshold: Math.max(0, 7 * (1 - level / 80)),
  };
}

function stripParentheses(label: string): string {
  let cleaned = label;
  while (/\([^()]*\)/.test(cleaned)) {
    cleaned = cleaned.replace(/\([^()]*\)/g, "");
  }
  cleaned = cleaned
    .replace(/\([^)]*$/, "")
    .replace(/\s+([,.;:!?])/g, "$1")
    .replace(/\s{2,}/g, " ")
    .trim();
  return cleaned || label;
}

export function truncateLabel(label: string, minLength = MAX_DISPLAY_LABEL_LENGTH): string {
  const cleaned = stripParentheses(label);
  if (cleaned.length <= minLength) return cleaned;
  const cutIndex = cleaned.indexOf(" ", minLength);
  if (cutIndex === -1 || cleaned.slice(cutIndex).trim().length === 0) return cleaned;
  return `${cleaned.slice(0, cutIndex)}...`;
}

export function drawNodeLabel(
  context: CanvasRenderingContext2D,
  data: PartialButFor<NodeDisplayData, "x" | "y" | "size" | "label" | "color">,
  settings: Settings,
  labelSizeScale = 1,
) {
  if (!data.label) return;

  const size = getProportionalLabelSize(data.size, labelSizeScale);
  const font = settings.labelFont;
  const weight = settings.labelWeight;
  const color = settings.labelColor.attribute
    ? data[settings.labelColor.attribute] || settings.labelColor.color || "#000"
    : settings.labelColor.color;

  const displayLabel = truncateLabel(data.label);
  const x = data.x + getLabelOffsetX(data.size);
  const y = data.y + size / 3;

  context.font = `${weight} ${size}px ${font}`;
  context.lineJoin = "round";
  context.miterLimit = 2;
  context.lineWidth = LABEL_HALO_WIDTH_PX;
  context.strokeStyle = "#ffffff";
  context.strokeText(displayLabel, x, y);
  context.fillStyle = color;
  context.fillText(displayLabel, x, y);
}

export function drawNodeHover(
  context: CanvasRenderingContext2D,
  data: PartialButFor<NodeDisplayData, "x" | "y" | "size" | "label" | "color">,
  settings: Settings,
) {
  drawDiscNodeHover(
    context,
    { ...data, label: data.label || data.allLabel },
    {
      ...settings,
      labelSize: HOVER_LABEL_SIZE,
    },
  );
}

export async function waitAndRetry<T>(
  task: () => Promise<T>,
  delay: number,
  retryCount: number,
  defaultValue?: T,
): Promise<T> {
  try {
    const results = await task();
    // systematic throttle to keep under the 10 requests/s limit
    await wait(delay);
    return results;
  } catch (e) {
    if (retryCount > 0) {
      console.log("retry");
      return waitAndRetry(task, delay, retryCount - 1, defaultValue);
    } else if (defaultValue) {
      return defaultValue;
    } else {
      throw e;
    }
  }
}

export function compactOpenAlexId(openAlexId: string) {
  const groups = openAlexId.match(new RegExp("https?://openAlex.org/(.*)", "i"));
  if (groups !== null) return groups[1];
  else return openAlexId;
}
