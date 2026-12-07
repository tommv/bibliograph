import Graph from "graphology";
import { keys, sortBy } from "lodash";
import { Component, RefObject, createRef } from "react";
import { FaDotCircle, FaSearchMinus, FaSearchPlus, FaUndo } from "react-icons/fa";
import {
  FaArrowUpRightFromSquare,
  FaArrowsLeftRight,
  FaDownload,
  FaFire,
  FaRotateRight,
  FaTags,
} from "react-icons/fa6";
import Sigma from "sigma";

import { DEFAULT_METADATA_COLOR, FIELDS_META, LABEL_FONT_FAMILY, LABEL_FONT_WEIGHT } from "../lib/consts";
import { HeatmapLayer, renderHeatmapLayer } from "../lib/getHeatmap";
import { prepareLabelAdjustItems, stepLabelAdjust } from "../lib/labelAdjust";
import { saveHTML } from "../lib/saveHTML";
import { ExportOptions, saveGEXF, savePDF, savePNG, saveSVG } from "../lib/saveHelpers";
import { saveAllZip } from "../lib/saveZip";
import { CustomFieldTypes, DataSource, FIELD_IDS, FieldIndices, FiltersType } from "../lib/types";
import {
  HoverPaddedNodeCircleProgram,
  drawNodeHover,
  drawNodeLabel,
  getEdgeOpacity,
  getSigmaLabelSettings,
} from "../lib/utils";
import "./Viz.css";

interface PropsType {
  graph: Graph;
  indices?: FieldIndices;
  filters: FiltersType;
  customFields: CustomFieldTypes;
  source?: DataSource;
  extractedAt?: Date;
  onGoBack?: () => void;
  standalone?: boolean;
  initialLabelDensityLevel?: number;
  initialLabelSizeLevel?: number;
  initialHiddenPartitions?: string[];
  initialShowHeatmap?: boolean;
}
interface StateType {
  labelDensityLevel: number;
  labelSizeLevel: number;
  hiddenPartitions: Set<string>;
  showHeatmap: boolean;
  isAdjustingLabels: boolean;
  isExportingZip: boolean;
}

const DURATION = 200;
const DEFAULT_LABEL_DENSITY_LEVEL = 50;
const DEFAULT_LABEL_SIZE_LEVEL = 100;
const LABEL_ADJUST_DURATION_MS = 2000;
const LARGE_EDGE_COUNT_THRESHOLD = 5000;
const LARGE_NODE_COUNT_THRESHOLD = 3000;
const LABEL_DENSITY_DEBOUNCE_MS = 80;
// Sigma's default zoom factor is 1.5; cube-rooting makes 3 clicks equal 1 default step:
const ZOOM_FACTOR = Math.pow(1.5, 1 / 3);

class Viz extends Component<PropsType, StateType> {
  domRoot: RefObject<HTMLDivElement> = createRef<HTMLDivElement>();
  heatmapRoot: RefObject<HTMLCanvasElement> = createRef<HTMLCanvasElement>();
  sigma?: Sigma;
  heatmapLayer: HeatmapLayer | null = null;
  labelAdjustRafId: number | null = null;
  labelAdjustMovedAny = false;
  labelAdjustRefsMoved = false;
  labelDensityTimer: number | null = null;
  labelSizeScale: number = (this.props.initialLabelSizeLevel ?? DEFAULT_LABEL_SIZE_LEVEL) / 100;
  nodesByPartition: Map<string, string[]> = new Map();
  countsByType: Map<string, number> = new Map();
  unindexedPartitions: Set<string> = new Set(this.props.initialHiddenPartitions ?? []);
  state: StateType = {
    labelDensityLevel: this.props.initialLabelDensityLevel ?? DEFAULT_LABEL_DENSITY_LEVEL,
    labelSizeLevel: this.props.initialLabelSizeLevel ?? DEFAULT_LABEL_SIZE_LEVEL,
    hiddenPartitions: new Set<string>(this.props.initialHiddenPartitions ?? []),
    showHeatmap: this.props.initialShowHeatmap ?? false,
    isAdjustingLabels: false,
    isExportingZip: false,
  };

  constructor(props: PropsType) {
    super(props);
    this.indexGraphPartitions(props.graph);
  }

  indexGraphPartitions(graph: Graph): void {
    const nodesByPartition = new Map<string, string[]>();
    const countsByType = new Map<string, number>();
    graph.forEachNode((node, attrs) => {
      const dataType = typeof attrs.dataType === "string" ? attrs.dataType : "";
      if (!dataType) return;
      countsByType.set(dataType, (countsByType.get(dataType) || 0) + 1);
      const list = nodesByPartition.get(dataType);
      if (list) list.push(node);
      else nodesByPartition.set(dataType, [node]);
    });
    this.nodesByPartition = nodesByPartition;
    this.countsByType = countsByType;
  }

  clearLabelDensityTimer(): void {
    if (this.labelDensityTimer !== null) {
      window.clearTimeout(this.labelDensityTimer);
      this.labelDensityTimer = null;
    }
  }

  // React lifecycle:
  componentDidMount(): void {
    this.initSigma();
  }
  componentWillUnmount(): void {
    this.clearLabelDensityTimer();
    this.stopLabelAdjust(false);
    this.killSigma();
  }
  componentDidUpdate(prevProps: PropsType): void {
    if (prevProps.graph !== this.props.graph) {
      this.clearLabelDensityTimer();
      this.stopLabelAdjust(false);
      this.heatmapLayer = null;
      this.unindexedPartitions = new Set();
      this.indexGraphPartitions(this.props.graph);
      this.setState({ hiddenPartitions: new Set<string>(), showHeatmap: false, isAdjustingLabels: false }, () => {
        if (this.props.graph) {
          this.initSigma();
        } else {
          this.killSigma();
        }
      });
    }
  }

  // Sigma lifecycle:
  killSigma(): void {
    this.clearLabelDensityTimer();
    this.stopLabelAdjust(false);
    if (this.sigma) {
      this.sigma.kill();
      this.sigma = undefined;
    }
    this.drawHeatmapLayer();
  }
  initSigma(): void {
    if (!this.domRoot.current) return;
    if (this.sigma) this.killSigma();

    const edgeOpacity = getEdgeOpacity(this.props.graph.size);
    const isLargeEdgeGraph = this.props.graph.size > LARGE_EDGE_COUNT_THRESHOLD;
    const isLargeNodeGraph = this.props.graph.order > LARGE_NODE_COUNT_THRESHOLD;

    this.sigma = new Sigma(this.props.graph, this.domRoot.current, {
      labelFont: LABEL_FONT_FAMILY,
      labelWeight: LABEL_FONT_WEIGHT,
      stagePadding: 5,
      hideEdgesOnMove: isLargeEdgeGraph,
      hideLabelsOnMove: isLargeNodeGraph,
      nodeProgramClasses: {
        circle: HoverPaddedNodeCircleProgram,
      },
      defaultDrawNodeLabel: (context, data, settings) => drawNodeLabel(context, data, settings, this.labelSizeScale),
      defaultDrawNodeHover: drawNodeHover,
      defaultEdgeColor: `rgba(80, 80, 80, ${edgeOpacity.toFixed(3)})`,
      minEdgeThickness: 0.1,
      nodeReducer: (_node, data) => {
        if (data.dataType === "refs") {
          data.hidden = false;
          if (this.state.hiddenPartitions.has("refs")) {
            data.label = null;
          }
        } else {
          data.hidden = this.state.hiddenPartitions.has(data.dataType);
        }
        return data;
      },
      edgeReducer: (_edge, data) => {
        data.hidden = this.state.showHeatmap;
        data.size = (data.size || 1) * 0.3;
        return data;
      },
      ...getSigmaLabelSettings(this.state.labelDensityLevel),
    });

    this.sigma.on("afterRender", () => {
      this.drawHeatmapLayer();
    });

    if (typeof document !== "undefined" && document.fonts) {
      Promise.all([
        document.fonts.load(`${LABEL_FONT_WEIGHT} 14px ${LABEL_FONT_FAMILY}`),
        document.fonts.load(`400 14px ${LABEL_FONT_FAMILY}`),
        document.fonts.load(`700 14px ${LABEL_FONT_FAMILY}`),
      ]).then(() => {
        if (this.sigma) this.sigma.scheduleRender();
      });
    }
  }

  // Heatmap overlay:
  drawHeatmapLayer(): void {
    const canvas = this.heatmapRoot.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const sigma = this.sigma;
    const width = sigma ? sigma.getDimensions().width : canvas.clientWidth;
    const height = sigma ? sigma.getDimensions().height : canvas.clientHeight;
    const dpr = window.devicePixelRatio || 1;
    const pixelWidth = Math.max(1, Math.round(width * dpr));
    const pixelHeight = Math.max(1, Math.round(height * dpr));

    if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
      canvas.width = pixelWidth;
      canvas.height = pixelHeight;
    }

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);

    if (!sigma || !this.state.showHeatmap) {
      return;
    }

    if (!this.heatmapLayer) {
      this.heatmapLayer = renderHeatmapLayer(this.props.graph);
    }
    if (!this.heatmapLayer) return;

    const { canvas: offscreen, bounds } = this.heatmapLayer;
    const topLeft = sigma.graphToViewport({ x: bounds.minX, y: bounds.maxY });
    const bottomRight = sigma.graphToViewport({ x: bounds.maxX, y: bounds.minY });

    const drawW = bottomRight.x - topLeft.x;
    const drawH = bottomRight.y - topLeft.y;
    if (drawW > 0 && drawH > 0) {
      ctx.drawImage(offscreen, topLeft.x, topLeft.y, drawW, drawH);
    }
  }
  toggleHeatmap(): void {
    this.setState(
      (prevState) => ({ showHeatmap: !prevState.showHeatmap }),
      () => {
        if (this.sigma) {
          this.sigma.refresh({
            partialGraph: { edges: this.props.graph.edges() },
            skipIndexation: true,
            schedule: true,
          });
        }
        this.drawHeatmapLayer();
      },
    );
  }

  // Graph transforms:
  getGraphCenter(): { cx: number; cy: number } | null {
    const graph = this.props.graph;
    if (!graph.order) return null;

    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;

    graph.forEachNode((_, attrs) => {
      if (typeof attrs.x === "number" && typeof attrs.y === "number") {
        if (attrs.x < minX) minX = attrs.x;
        if (attrs.x > maxX) maxX = attrs.x;
        if (attrs.y < minY) minY = attrs.y;
        if (attrs.y > maxY) maxY = attrs.y;
      }
    });

    if (!isFinite(minX) || !isFinite(minY)) return null;
    return { cx: (minX + maxX) / 2, cy: (minY + maxY) / 2 };
  }
  transformGraphPositions(transform: (x: number, y: number, cx: number, cy: number) => { x: number; y: number }): void {
    const center = this.getGraphCenter();
    if (!center) return;

    // Invalidate cached heatmap before updating coordinates so next render recomputes it:
    this.heatmapLayer = null;

    this.props.graph.updateEachNodeAttributes(
      (_, attrs) => {
        if (typeof attrs.x !== "number" || typeof attrs.y !== "number") return attrs;
        const { x, y } = transform(attrs.x, attrs.y, center.cx, center.cy);
        return { ...attrs, x, y };
      },
      { attributes: ["x", "y"] },
    );
  }
  rotateGraphClockwise(degrees: number): void {
    const radians = (degrees * Math.PI) / 180;
    const cos = Math.cos(radians);
    const sin = Math.sin(radians);

    this.transformGraphPositions((x, y, cx, cy) => {
      const dx = x - cx;
      const dy = y - cy;
      return {
        x: cx + dx * cos + dy * sin,
        y: cy - dx * sin + dy * cos,
      };
    });
  }
  mirrorGraphHorizontally(): void {
    this.transformGraphPositions((x, y, cx) => ({
      x: 2 * cx - x,
      y,
    }));
  }

  // Label adjust:
  stopLabelAdjust(updateState = true): void {
    if (this.labelAdjustRafId !== null) {
      cancelAnimationFrame(this.labelAdjustRafId);
      this.labelAdjustRafId = null;
    }
    const movedAny = this.labelAdjustMovedAny;
    const refsMoved = this.labelAdjustRefsMoved;
    this.labelAdjustMovedAny = false;
    this.labelAdjustRefsMoved = false;

    if (updateState && refsMoved) {
      this.heatmapLayer = null;
    }
    if (updateState && movedAny && this.sigma) {
      this.sigma.scheduleRefresh();
    }
    if (updateState && this.state.isAdjustingLabels) {
      this.setState({ isAdjustingLabels: false });
    }
  }
  toggleLabelAdjust(): void {
    if (this.state.isAdjustingLabels) {
      this.stopLabelAdjust();
      return;
    }
    if (!this.sigma) return;

    const items = prepareLabelAdjustItems(this.props.graph, this.state.hiddenPartitions, this.labelSizeScale);
    if (items.length < 2) return;

    this.labelAdjustMovedAny = false;
    this.labelAdjustRefsMoved = false;
    this.setState({ isAdjustingLabels: true });
    const startTime = performance.now();
    let lastTime = startTime;

    const tick = (now: number): void => {
      if (!this.sigma || now - startTime >= LABEL_ADJUST_DURATION_MS) {
        this.stopLabelAdjust();
        return;
      }

      const dt = now - lastTime;
      lastTime = now;

      const { movedCount, refsMoved } = stepLabelAdjust(this.props.graph, this.sigma, items, dt, {
        skipEdges: this.state.showHeatmap,
      });
      if (movedCount > 0) {
        this.labelAdjustMovedAny = true;
      }
      if (refsMoved) {
        this.labelAdjustRefsMoved = true;
      }

      if (movedCount === 0) {
        this.stopLabelAdjust();
        return;
      }

      this.labelAdjustRafId = requestAnimationFrame(tick);
    };

    this.labelAdjustRafId = requestAnimationFrame(tick);
  }

  // Misc:
  togglePartition(partition: string): void {
    this.setState(
      (prevState) => {
        const hiddenPartitions = new Set(prevState.hiddenPartitions);
        if (hiddenPartitions.has(partition)) {
          hiddenPartitions.delete(partition);
        } else {
          hiddenPartitions.add(partition);
        }
        return { hiddenPartitions };
      },
      () => {
        if (!this.sigma) return;

        const affectedNodes = this.nodesByPartition.get(partition) || [];
        const affectedEdges = new Set<string>();
        // Toggling `refs` only hides/shows its labels, leaving ref nodes, edges, and heatmap intact:
        if (partition !== "refs" && !this.state.showHeatmap) {
          for (const node of affectedNodes) {
            this.props.graph.forEachEdge(node, (edge) => affectedEdges.add(edge));
          }
        }

        const needsIndexation = this.unindexedPartitions.has(partition) && !this.state.hiddenPartitions.has(partition);
        if (needsIndexation) {
          this.unindexedPartitions.delete(partition);
        }

        this.sigma.refresh({
          partialGraph: {
            nodes: affectedNodes,
            edges: Array.from(affectedEdges),
          },
          skipIndexation: !needsIndexation,
          schedule: true,
        });
      },
    );
  }
  setLabelDensityLevel(level: number): void {
    this.setState({ labelDensityLevel: level });
    if (!this.sigma) return;

    this.clearLabelDensityTimer();
    if (this.props.graph.size > LARGE_EDGE_COUNT_THRESHOLD) {
      this.labelDensityTimer = window.setTimeout(() => {
        this.labelDensityTimer = null;
        if (this.sigma) {
          this.sigma.setSettings(getSigmaLabelSettings(level));
        }
      }, LABEL_DENSITY_DEBOUNCE_MS);
    } else {
      this.sigma.setSettings(getSigmaLabelSettings(level));
    }
  }
  setLabelSizeLevel(level: number): void {
    this.labelSizeScale = level / 100;
    this.setState({ labelSizeLevel: level });
    if (this.sigma) {
      this.sigma.scheduleRender();
    }
  }
  zoom(ratio?: number): void {
    if (!this.sigma) return;

    if (!ratio) {
      this.sigma.getCamera().animatedReset({ duration: DURATION });
    } else if (ratio > 0) {
      this.sigma.getCamera().animatedZoom({ duration: DURATION, factor: ZOOM_FACTOR });
    } else if (ratio < 0) {
      this.sigma.getCamera().animatedUnzoom({ duration: DURATION, factor: ZOOM_FACTOR });
    }
  }

  getExportOptions(): ExportOptions {
    return {
      hiddenPartitions: this.state.hiddenPartitions,
      showHeatmap: this.state.showHeatmap,
      labelDensityLevel: this.state.labelDensityLevel,
      labelSizeLevel: this.state.labelSizeLevel,
      filters: this.props.filters,
      customFields: this.props.customFields,
      source: this.props.source,
      extractedAt: this.props.extractedAt,
    };
  }

  async exportZip(): Promise<void> {
    if (this.state.isExportingZip) return;
    this.setState({ isExportingZip: true });
    try {
      await saveAllZip(this.props.graph, "bibliograph-export.zip", this.getExportOptions());
    } finally {
      this.setState({ isExportingZip: false });
    }
  }

  render(): JSX.Element {
    const allVisibleFields = this.props.graph.getAttribute("allVisibleFields");
    const countsByType = this.countsByType;

    const formatCaptionDetails = (count: number, threshold: number | undefined, isRecords = false): string => {
      const thresholdText =
        typeof threshold === "number"
          ? isRecords
            ? `, ≥ ${threshold} ${threshold === 1 ? "citation" : "citations"}`
            : `, ≥ ${threshold}`
          : "";
      return ` (${count}${thresholdText})`;
    };
    return (
      <section className="Viz">
        <div className="features">
          <span className="download-label">Download the graph as you see it as</span>
          <button
            className="btn"
            onClick={() => saveGEXF(this.props.graph, "graph-export.gexf", this.getExportOptions())}
          >
            <FaDownload /> <strong>GEXF</strong>
          </button>
          <button
            className="btn"
            onClick={() => saveSVG(this.props.graph, "graph-export.svg", this.getExportOptions())}
          >
            <FaDownload /> <strong>SVG</strong>
          </button>
          <button
            className="btn"
            onClick={() => savePNG(this.props.graph, "graph-export.png", this.getExportOptions())}
          >
            <FaDownload /> <strong>PNG</strong>
          </button>
          <button
            className="btn"
            onClick={() => savePDF(this.props.graph, "graph-export.pdf", this.getExportOptions())}
          >
            <FaDownload /> <strong>PDF</strong>
          </button>
          <button
            className="btn"
            onClick={() => saveHTML(this.props.graph, "graph-export.html", this.getExportOptions())}
          >
            <FaDownload /> <strong>HTML</strong>
          </button>
          <button
            className="btn"
            disabled={this.state.isExportingZip}
            onClick={() => this.exportZip()}
            title="Download a ZIP folder containing GEXF, SVG, PNG, PDF, and HTML exports"
          >
            <FaDownload /> <strong>{this.state.isExportingZip ? "ZIP..." : "ZIP (ALL)"}</strong>
          </button>
          {this.props.standalone ? (
            <a className="btn right" href="https://bibliograph.it" target="_blank" rel="noopener noreferrer">
              <FaArrowUpRightFromSquare /> Use <strong>Bibliograph.it</strong> online
            </a>
          ) : (
            <button className="btn right" onClick={this.props.onGoBack}>
              <FaUndo /> Go back to <strong>filters</strong> view
            </button>
          )}
        </div>

        <div className="sigma-wrapper">
          <canvas className="heatmap-canvas" ref={this.heatmapRoot} />
          <div className="sigma-container" ref={this.domRoot} />

          <div className="controls">
            <span className="btn-wrapper" data-tooltip="Zoom in">
              <button className="btn" onClick={() => this.zoom(1)} aria-label="Zoom in">
                <FaSearchPlus />
              </button>
            </span>
            <span className="btn-wrapper" data-tooltip="Zoom out">
              <button className="btn" onClick={() => this.zoom(-1)} aria-label="Zoom out">
                <FaSearchMinus />
              </button>
            </span>
            <span className="btn-wrapper" data-tooltip="Reset view">
              <button className="btn" onClick={() => this.zoom()} aria-label="Reset view">
                <FaDotCircle />
              </button>
            </span>
            <span className="btn-wrapper" data-tooltip="Rotate 10° clockwise">
              <button className="btn" onClick={() => this.rotateGraphClockwise(10)} aria-label="Rotate 10° clockwise">
                <FaRotateRight />
              </button>
            </span>
            <span className="btn-wrapper" data-tooltip="Mirror horizontally">
              <button className="btn" onClick={() => this.mirrorGraphHorizontally()} aria-label="Mirror horizontally">
                <FaArrowsLeftRight />
              </button>
            </span>
            <span
              className="btn-wrapper"
              data-tooltip={this.state.showHeatmap ? "Show edges (hide heatmap)" : "Hide edges and show heatmap"}
            >
              <button
                className={`btn${this.state.showHeatmap ? " primary" : ""}`}
                onClick={() => this.toggleHeatmap()}
                aria-pressed={this.state.showHeatmap}
                aria-label={this.state.showHeatmap ? "Show edges (hide heatmap)" : "Hide edges and show heatmap"}
              >
                <FaFire />
              </button>
            </span>
            <span
              className="btn-wrapper"
              data-tooltip={this.state.isAdjustingLabels ? "Stop label adjust" : "Adjust overlapping labels (2s)"}
            >
              <button
                className={`btn${this.state.isAdjustingLabels ? " primary" : ""}`}
                onClick={() => this.toggleLabelAdjust()}
                aria-pressed={this.state.isAdjustingLabels}
                aria-label={this.state.isAdjustingLabels ? "Stop label adjust" : "Adjust overlapping labels (2s)"}
              >
                <FaTags />
              </button>
            </span>
          </div>
        </div>

        <div className="footer">
          <div className="label-controls">
            <div className="label-control">
              <label htmlFor="label-density-slider">
                <strong>Label density</strong>
              </label>
              <input
                id="label-density-slider"
                type="range"
                min={0}
                max={100}
                step={1}
                value={this.state.labelDensityLevel}
                onChange={(e) => this.setLabelDensityLevel(+e.target.value)}
              />
              <span className="label-control-value">{this.state.labelDensityLevel}%</span>
            </div>
            <div className="label-control">
              <label htmlFor="label-size-slider">
                <strong>Label size</strong>
              </label>
              <input
                id="label-size-slider"
                type="range"
                min={50}
                max={200}
                step={5}
                value={this.state.labelSizeLevel}
                onChange={(e) => this.setLabelSizeLevel(+e.target.value)}
              />
              <span className="label-control-value">{this.state.labelSizeLevel}%</span>
            </div>
          </div>

          <div className="caption">
            {FIELD_IDS.filter((field) => allVisibleFields.has(`openAlex::${field}`)).map((field) => {
              const count = countsByType.get(field) || 0;
              if (count === 0) return null;
              const { color, label } = FIELDS_META[field];
              const isHidden = this.state.hiddenPartitions.has(field);
              const details = formatCaptionDetails(count, this.props.filters.openAlex[field], field === "records");
              return (
                <span
                  key={field}
                  className={`caption-item${isHidden ? " is-hidden" : ""}`}
                  role="button"
                  tabIndex={0}
                  aria-pressed={!isHidden}
                  title={
                    field === "refs"
                      ? isHidden
                        ? `Show ${label} labels`
                        : `Hide ${label} labels`
                      : isHidden
                        ? `Show ${label}`
                        : `Hide ${label}`
                  }
                  onClick={() => this.togglePartition(field)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      this.togglePartition(field);
                    }
                  }}
                >
                  <span
                    className={`color-disc${field === "refs" ? " has-border" : ""}`}
                    style={{ background: color }}
                  />{" "}
                  {label}
                  <span className="caption-details">{details}</span>
                </span>
              );
            })}
            {/* order of custom fields is important for colors that's why we sort */}
            {sortBy(keys(this.props.customFields)).map((customField, i) => {
              if (!allVisibleFields.has(`custom::${customField}`)) return null;
              const count = countsByType.get(customField) || 0;
              if (count === 0) return null;
              const isHidden = this.state.hiddenPartitions.has(customField);
              const details = formatCaptionDetails(count, this.props.filters.custom[customField]);
              return (
                <span
                  key={customField}
                  className={`caption-item${isHidden ? " is-hidden" : ""}`}
                  role="button"
                  tabIndex={0}
                  aria-pressed={!isHidden}
                  title={isHidden ? `Show ${customField}` : `Hide ${customField}`}
                  onClick={() => this.togglePartition(customField)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      this.togglePartition(customField);
                    }
                  }}
                >
                  <span
                    className="color-disc"
                    style={{ background: i < DEFAULT_METADATA_COLOR.length ? DEFAULT_METADATA_COLOR[i] : "pink" }}
                  />{" "}
                  {customField}
                  <span className="caption-details">{details}</span>
                </span>
              );
            })}
            <div className="caption-hint">
              (click on the caption above to hide or display the different type of nodes)
            </div>
          </div>
        </div>
      </section>
    );
  }
}

export default Viz;
