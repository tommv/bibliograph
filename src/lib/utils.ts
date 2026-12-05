import { wait } from "@ouestware/async";
import JSON5 from "json5";
import { forEach, isPlainObject } from "lodash";
import { drawDiscNodeHover, drawDiscNodeLabel } from "sigma/rendering";
import { Settings } from "sigma/settings";
import { NodeDisplayData, PartialButFor } from "sigma/types";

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
const MIN_LABEL_SIZE = 5;
const MAX_LABEL_SIZE = 18;
const MAX_DISPLAY_LABEL_LENGTH = 25;

const MIN_EDGE_OPACITY_COUNT = 1000;
const MAX_EDGE_OPACITY_COUNT = 500000;
const MIN_SIGMA_EDGE_OPACITY = 0.35;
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

export function truncateLabel(label: string, minLength = MAX_DISPLAY_LABEL_LENGTH): string {
  if (label.length <= minLength) return label;
  const cutIndex = label.indexOf(" ", minLength);
  if (cutIndex === -1 || label.slice(cutIndex).trim().length === 0) return label;
  return `${label.slice(0, cutIndex)}...`;
}

export function drawNodeLabel(
  context: CanvasRenderingContext2D,
  data: PartialButFor<NodeDisplayData, "x" | "y" | "size" | "label" | "color">,
  settings: Settings,
  labelSizeScale = 1,
) {
  drawDiscNodeLabel(
    context,
    { ...data, label: data.label ? truncateLabel(data.label) : data.label },
    {
      ...settings,
      labelSize: getProportionalLabelSize(data.size, labelSizeScale),
    },
  );
}

export function drawNodeHover(
  context: CanvasRenderingContext2D,
  data: PartialButFor<NodeDisplayData, "x" | "y" | "size" | "label" | "color">,
  settings: Settings,
  labelSizeScale = 1,
) {
  drawDiscNodeHover(
    context,
    { ...data, label: data.label || data.allLabel },
    {
      ...settings,
      labelSize: Math.max(settings.labelSize * labelSizeScale, getProportionalLabelSize(data.size, labelSizeScale)),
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
