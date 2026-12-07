import Graph from "graphology";

interface Settings {
  width: number;
  height: number;
  offset: number; // Margin

  spreading: number; // Pixel diameter of each nodes' "heat" area
  quantize?: boolean; // Disable for a continuous scale
  quantizationColors?: number;

  min255Color?: number;
  max255Color?: number;

  zoomEnabled?: boolean;
  zoomPoint?: { x: number; y: number };
  zoomWindowSize?: number;

  saveAtTheEnd?: boolean;

  nodesWhiteList?: string[];
}

/**
 * Returns true if the given number or string is or can be a proper number, i.e.
 * not Infinity, -Infinity or NaN.
 */
function isNumeric(n: number | string): boolean {
  return !isNaN(parseFloat("" + n)) && isFinite(+n);
}

/**
 * This function returns random coordinates for a node in a graph, in a circle
 * around the graph center, and which sizes depends on the order of the graph.
 */
function getRandomCoordinates(graph: Graph): number[] {
  let candidates: number[] = [];
  let d2 = Infinity;

  while (d2 > 1) {
    candidates = [2 * Math.random() - 1, 2 * Math.random() - 1];
    d2 = candidates[0] * candidates[0] + candidates[1] * candidates[1];
  }

  const heuristicRatio = 5 * Math.sqrt(graph.order);
  return candidates.map(function (d) {
    return d * heuristicRatio;
  });
}

/**
 * This function goes over each node and gives it proper coordinates, size and
 * color when required.
 */
function addMissingVisualizationData(graph: Graph): void {
  let coordinateIssues = 0;

  graph.forEachNode((nodeId: string) => {
    const { x, y, size, color } = graph.getNodeAttributes(nodeId);

    if (!isNumeric(x) || !isNumeric(y)) {
      const c = getRandomCoordinates(graph);
      graph.mergeNodeAttributes(nodeId, { x: c[0], y: c[1] });
      coordinateIssues++;
    }

    if (!isNumeric(size)) {
      graph.setNodeAttribute(nodeId, "size", 1);
    }

    if (color === undefined) {
      graph.setNodeAttribute(nodeId, "color", "#665");
    }
  });

  if (coordinateIssues > 0) {
    alert("Note: " + coordinateIssues + " nodes had coordinate issues. We carelessly fixed them.");
  }
}

/**
 * This function rescales the graph to fit the graphic space of the heatmap. It
 * also reverses the Y positions, to make it easier to work with.
 */
function rescaleGraphToGraphicSpace(graph: Graph, settings: Settings): void {
  // General barycenter resize
  let xBarycenter = 0;
  let yBarycenter = 0;
  let totalWeight = 0;
  let ratio: number;

  graph.forEachNode((nodeId: string) => {
    const attributes = graph.getNodeAttributes(nodeId);
    const { x } = attributes;
    let { size, y } = attributes;

    // "Flip" the node:
    graph.setNodeAttribute(nodeId, "y", (y = -y));

    // We use node size as weight (default to 1)
    if (!size) {
      graph.setNodeAttribute(nodeId, "size", (size = 1));
    }
    xBarycenter += size * x;
    yBarycenter += size * y;
    totalWeight += size;
  });
  xBarycenter /= totalWeight;
  yBarycenter /= totalWeight;

  let distMax = 0; // Maximal distance from barycenter
  graph.forEachNode((nodeId: string) => {
    const { x, y } = graph.getNodeAttributes(nodeId);
    const dist = Math.sqrt(Math.pow(x - xBarycenter, 2) + Math.pow(y - yBarycenter, 2));
    distMax = Math.max(distMax, dist);
  });

  ratio = (Math.min(settings.width, settings.height) - 2 * settings.offset) / (2 * distMax);

  // Initial resize
  const resize = () =>
    graph.forEachNode((nodeId: string) => {
      const { x, y, size } = graph.getNodeAttributes(nodeId);
      graph.mergeNodeAttributes(nodeId, {
        x: settings.width / 2 + (x - xBarycenter) * ratio,
        y: settings.height / 2 + (y - yBarycenter) * ratio,
        size: size * ratio,
      });
    });

  resize();

  // Additional zoom resize
  if (settings.zoomEnabled) {
    const zoomPoint = settings.zoomPoint as { x: number; y: number };
    xBarycenter = zoomPoint.x * settings.width;
    yBarycenter = zoomPoint.y * settings.height;
    ratio = 1 / (settings.zoomWindowSize as number);

    resize();
  }
}

/**
 * This function generates a black and white heatmap of a given graph.
 *
 * @param {Graph} inputGraph
 * @param {Settings} settings
 * @return {string} The data URL of the generated image.
 */
export function getHeatmap(inputGraph: Graph, settings: Settings): string {
  // Duplicate graph to avoid mutating the input graph:
  const graph = inputGraph.copy();

  graph.forEachNode((nodeId: string) => {
    // Set to zero to weight the heatmap by node size:
    graph.setNodeAttribute(nodeId, "heatmapScore", 1);
  });

  // Create the canvas
  const canvas: HTMLCanvasElement = document.createElement("canvas");
  canvas.width = settings.width;
  canvas.height = settings.height;
  const ctx = canvas.getContext("2d") as CanvasRenderingContext2D;

  // Fix missing coordinates and/or colors:
  addMissingVisualizationData(graph);

  // Change the coordinates of the network to fit the canvas space:
  rescaleGraphToGraphicSpace(graph, settings);

  // Compute heatmap values:
  const pixelValues = new Float32Array(settings.width * settings.height);

  // Init pixels:
  for (const i in pixelValues) {
    pixelValues[i] = 0;
  }

  // Values from nodes:
  const allowedNodes = settings.nodesWhiteList ? new Set(settings.nodesWhiteList) : null;
  graph.forEachNode((nodeId: string) => {
    if (allowedNodes && !allowedNodes.has(nodeId)) return;

    const n = graph.getNodeAttributes(nodeId);
    for (
      let x = Math.max(0, Math.floor(n.x - settings.spreading / 2));
      x <= Math.min(settings.width, Math.floor(n.x + settings.spreading / 2));
      x++
    ) {
      for (
        let y = Math.max(0, Math.floor(n.y - settings.spreading / 2));
        y <= Math.min(settings.height, Math.floor(n.y + settings.spreading / 2));
        y++
      ) {
        const d = Math.sqrt(Math.pow(n.x - x, 2) + Math.pow(n.y - y, 2));
        if (d < settings.spreading / 2) {
          // Compute value: d=0 -> 1, d=spreading/2 ->
          const value = n.heatmapScore * (1 - (2 * d) / settings.spreading);
          // Add value to the pixel
          const i = x + settings.width * y;
          pixelValues[i] = pixelValues[i] + value;
        }
      }
    }
  });

  let maxValue = -Infinity;
  for (const i in pixelValues) {
    maxValue = Math.max(pixelValues[i], maxValue);
  }

  // Paint heatmap:
  const imageData = ctx.getImageData(0, 0, settings.width, settings.height);
  const minColor = settings.min255Color || 0;
  const maxColor = settings.max255Color || 255;
  const pixels = imageData.data;
  for (let i = 0, pixelsCount = pixels.length; i < pixelsCount; i += 4) {
    let value = pixelValues[i / 4] / maxValue;
    if (settings.quantize) {
      const colorsSteps = settings.quantizationColors as number;
      value = Math.round((colorsSteps - 1) * value) / (colorsSteps - 1);
    }
    const singleChannelValue = Math.round((maxColor - minColor) * value + minColor);
    pixels[i] = singleChannelValue; // Red channel
    pixels[i + 1] = singleChannelValue; // Green channel
    pixels[i + 2] = singleChannelValue; // Blue channel
    pixels[i + 3] = 255; // Alpha channel
  }
  ctx.putImageData(imageData, 0, 0);

  return canvas.toDataURL();
}

export interface HeatmapLayer {
  canvas: HTMLCanvasElement;
  bounds: {
    minX: number;
    maxX: number;
    minY: number;
    maxY: number;
  };
}

/**
 * Pre-renders a quantized grayscale heatmap of `refs` nodes onto an offscreen canvas
 * in graph coordinate space, so it can be drawn behind Sigma via `graphToViewport`
 * with exact alignment at 60fps during pan and zoom.
 */
export function renderHeatmapLayer(
  graph: Graph,
  {
    maxDimension = 768,
    quantizationColors = 8,
    min255Color = 255,
    max255Color = 135,
    spreadRadiusRatio = 0.05,
  }: {
    maxDimension?: number;
    quantizationColors?: number;
    min255Color?: number;
    max255Color?: number;
    spreadRadiusRatio?: number;
  } = {},
): HeatmapLayer | null {
  const refPoints: { x: number; y: number }[] = [];
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;

  graph.forEachNode((_, attrs) => {
    if (
      attrs.dataType === "refs" &&
      typeof attrs.x === "number" &&
      typeof attrs.y === "number" &&
      isFinite(attrs.x) &&
      isFinite(attrs.y)
    ) {
      refPoints.push({ x: attrs.x, y: attrs.y });
      if (attrs.x < minX) minX = attrs.x;
      if (attrs.x > maxX) maxX = attrs.x;
      if (attrs.y < minY) minY = attrs.y;
      if (attrs.y > maxY) maxY = attrs.y;
    }
  });

  if (refPoints.length === 0) return null;

  const rawSpan = Math.max(maxX - minX, maxY - minY) || 1;
  const spreadRadiusGraph = rawSpan * spreadRadiusRatio;
  const bounds = {
    minX: minX - spreadRadiusGraph,
    maxX: maxX + spreadRadiusGraph,
    minY: minY - spreadRadiusGraph,
    maxY: maxY + spreadRadiusGraph,
  };

  const boundsWidth = bounds.maxX - bounds.minX;
  const boundsHeight = bounds.maxY - bounds.minY;
  const scale = maxDimension / Math.max(boundsWidth, boundsHeight);
  const width = Math.max(1, Math.round(boundsWidth * scale));
  const height = Math.max(1, Math.round(boundsHeight * scale));
  const spreadRadiusPx = Math.max(1, spreadRadiusGraph * scale);

  // Bin points onto integer pixel cells so co-located refs stamp the kernel once:
  const cellCounts = new Uint32Array(width * height);
  const occupiedIndices: number[] = [];
  const xScale = (width - 1) / boundsWidth;
  const yScale = (height - 1) / boundsHeight;
  for (let p = 0; p < refPoints.length; p++) {
    const px = Math.min(width - 1, Math.max(0, Math.round((refPoints[p].x - bounds.minX) * xScale)));
    const py = Math.min(height - 1, Math.max(0, Math.round((bounds.maxY - refPoints[p].y) * yScale)));
    const idx = py * width + px;
    if (cellCounts[idx] === 0) occupiedIndices.push(idx);
    cellCounts[idx]++;
  }

  // Precompute the circular cone kernel and per-row horizontal spans once (no Math.sqrt in stamp loop):
  const rCeil = Math.ceil(spreadRadiusPx);
  const kernelSize = 2 * rCeil + 1;
  const kernel = new Float32Array(kernelSize * kernelSize);
  const rowXStart = new Int32Array(kernelSize);
  const rowXEnd = new Int32Array(kernelSize);
  const rSq = spreadRadiusPx * spreadRadiusPx;

  for (let ky = -rCeil; ky <= rCeil; ky++) {
    const rowIdx = ky + rCeil;
    let firstX = rCeil + 1;
    let lastX = -rCeil - 1;
    for (let kx = -rCeil; kx <= rCeil; kx++) {
      const dSq = kx * kx + ky * ky;
      if (dSq < rSq) {
        kernel[rowIdx * kernelSize + (kx + rCeil)] = 1 - Math.sqrt(dSq) / spreadRadiusPx;
        if (kx < firstX) firstX = kx;
        if (kx > lastX) lastX = kx;
      }
    }
    rowXStart[rowIdx] = firstX;
    rowXEnd[rowIdx] = lastX;
  }

  const pixelValues = new Float32Array(width * height);
  for (let i = 0; i < occupiedIndices.length; i++) {
    const cellIdx = occupiedIndices[i];
    const weight = cellCounts[cellIdx];
    const cy = Math.floor(cellIdx / width);
    const cx = cellIdx - cy * width;

    const kyMin = Math.max(-rCeil, -cy);
    const kyMax = Math.min(rCeil, height - 1 - cy);
    for (let ky = kyMin; ky <= kyMax; ky++) {
      const kRowIdx = ky + rCeil;
      const kxMin = Math.max(rowXStart[kRowIdx], -cx);
      const kxMax = Math.min(rowXEnd[kRowIdx], width - 1 - cx);
      if (kxMin > kxMax) continue;

      const destRowOffset = (cy + ky) * width + cx;
      const kernelRowOffset = kRowIdx * kernelSize + rCeil;
      for (let kx = kxMin; kx <= kxMax; kx++) {
        pixelValues[destRowOffset + kx] += weight * kernel[kernelRowOffset + kx];
      }
    }
  }

  let maxValue = 0;
  for (let i = 0; i < pixelValues.length; i++) {
    if (pixelValues[i] > maxValue) maxValue = pixelValues[i];
  }
  if (maxValue <= 0) return null;

  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  const imageData = ctx.createImageData(width, height);
  const pixels = imageData.data;
  const steps = Math.max(1, quantizationColors - 1);

  for (let i = 0; i < pixelValues.length; i++) {
    const raw = pixelValues[i] / maxValue;
    const value = Math.round(steps * raw) / steps;
    const idx = i * 4;
    if (value <= 0) {
      pixels[idx + 3] = 0;
    } else {
      const shade = Math.round((max255Color - min255Color) * value + min255Color);
      pixels[idx] = shade;
      pixels[idx + 1] = shade;
      pixels[idx + 2] = shade;
      pixels[idx + 3] = 255;
    }
  }

  ctx.putImageData(imageData, 0, 0);
  return { canvas, bounds };
}
