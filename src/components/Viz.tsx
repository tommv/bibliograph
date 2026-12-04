import Graph from "graphology";
import { keys, sortBy } from "lodash";
import { Component, RefObject, createRef } from "react";
import { FaDotCircle, FaSearchMinus, FaSearchPlus, FaUndo } from "react-icons/fa";
import { FaArrowsLeftRight, FaDownload, FaFire, FaRotateRight } from "react-icons/fa6";
import Sigma from "sigma";

import { DEFAULT_METADATA_COLOR, FIELDS_META } from "../lib/consts";
import { HeatmapLayer, renderHeatmapLayer } from "../lib/getHeatmap";
import { ExportOptions, saveGEXF, savePDF, savePNG, saveSVG } from "../lib/saveHelpers";
import { CustomFieldTypes, DataSource, FIELD_IDS, FieldIndices, FiltersType } from "../lib/types";
import { drawNodeHover, drawNodeLabel, getSigmaLabelSettings } from "../lib/utils";
import "./Viz.css";

interface PropsType {
  graph: Graph;
  indices: FieldIndices;
  filters: FiltersType;
  customFields: CustomFieldTypes;
  source?: DataSource;
  extractedAt?: Date;
  onGoBack: () => void;
}
interface StateType {
  labelDensityLevel: number;
  hiddenPartitions: Set<string>;
  showHeatmap: boolean;
}

const DURATION = 200;
const DEFAULT_LABEL_DENSITY_LEVEL = 50;

class Viz extends Component<PropsType, StateType> {
  domRoot: RefObject<HTMLDivElement> = createRef<HTMLDivElement>();
  heatmapRoot: RefObject<HTMLCanvasElement> = createRef<HTMLCanvasElement>();
  sigma?: Sigma;
  heatmapLayer: HeatmapLayer | null = null;
  state: StateType = {
    labelDensityLevel: DEFAULT_LABEL_DENSITY_LEVEL,
    hiddenPartitions: new Set<string>(),
    showHeatmap: false,
  };

  // React lifecycle:
  componentDidMount(): void {
    this.initSigma();
  }
  componentWillUnmount(): void {
    this.killSigma();
  }
  componentDidUpdate(prevProps: PropsType): void {
    if (prevProps.graph !== this.props.graph) {
      this.heatmapLayer = null;
      this.setState({ hiddenPartitions: new Set<string>(), showHeatmap: false }, () => {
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
    if (this.sigma) {
      this.sigma.kill();
      this.sigma = undefined;
    }
    this.drawHeatmapLayer();
  }
  initSigma(): void {
    if (!this.domRoot.current) return;
    if (this.sigma) this.killSigma();

    this.sigma = new Sigma(this.props.graph, this.domRoot.current, {
      labelFont: "Nunito, sans-serif",
      stagePadding: 5,
      defaultDrawNodeLabel: drawNodeLabel,
      defaultDrawNodeHover: drawNodeHover,
      defaultEdgeColor: "rgba(80, 80, 80, 0.4)",
      minEdgeThickness: 0.1,
      nodeReducer: (_node, data) => ({
        ...data,
        hidden: this.state.hiddenPartitions.has(data.dataType),
      }),
      edgeReducer: (_edge, data) => ({
        ...data,
        hidden: this.state.showHeatmap,
        size: (data.size || 1) * 0.3,
      }),
      ...getSigmaLabelSettings(this.state.labelDensityLevel),
    });

    this.sigma.on("afterRender", () => {
      this.drawHeatmapLayer();
    });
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

    if (!sigma || !this.state.showHeatmap || this.state.hiddenPartitions.has("refs")) {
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
          this.sigma.refresh();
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
        if (this.sigma) {
          this.sigma.refresh();
        }
      },
    );
  }
  setLabelDensityLevel(level: number): void {
    this.setState({ labelDensityLevel: level });
    if (this.sigma) {
      this.sigma.setSettings(getSigmaLabelSettings(level));
    }
  }
  zoom(ratio?: number): void {
    if (!this.sigma) return;

    if (!ratio) {
      this.sigma.getCamera().animatedReset({ duration: DURATION });
    } else if (ratio > 0) {
      this.sigma.getCamera().animatedZoom({ duration: DURATION });
    } else if (ratio < 0) {
      this.sigma.getCamera().animatedUnzoom({ duration: DURATION });
    }
  }

  getExportOptions(): ExportOptions {
    return {
      hiddenPartitions: this.state.hiddenPartitions,
      showHeatmap: this.state.showHeatmap,
      labelDensityLevel: this.state.labelDensityLevel,
      filters: this.props.filters,
      customFields: this.props.customFields,
      source: this.props.source,
      extractedAt: this.props.extractedAt,
    };
  }

  render(): JSX.Element {
    const allVisibleFields = this.props.graph.getAttribute("allVisibleFields");
    console.log(this.props.graph.getAttribute("allVisibleFields"));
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
          <button className="btn right" onClick={this.props.onGoBack}>
            <FaUndo /> Go back to <strong>filters</strong> view
          </button>
        </div>

        <div className="sigma-wrapper">
          <canvas className="heatmap-canvas" ref={this.heatmapRoot} />
          <div className="sigma-container" ref={this.domRoot} />

          <div className="controls">
            <span className="btn-wrapper">
              <button className="btn" onClick={() => this.zoom(1)} title="Zoomer">
                <FaSearchPlus />
              </button>
            </span>
            <span className="btn-wrapper">
              <button className="btn" onClick={() => this.zoom(-1)} title="Unzoom">
                <FaSearchMinus />
              </button>
            </span>
            <span className="btn-wrapper">
              <button className="btn" onClick={() => this.zoom()} title="Zoom">
                <FaDotCircle />
              </button>
            </span>
            <span className="btn-wrapper">
              <button className="btn" onClick={() => this.rotateGraphClockwise(10)} title="Rotate 10° clockwise">
                <FaRotateRight />
              </button>
            </span>
            <span className="btn-wrapper">
              <button className="btn" onClick={() => this.mirrorGraphHorizontally()} title="Mirror horizontally">
                <FaArrowsLeftRight />
              </button>
            </span>
            <span className="btn-wrapper">
              <button
                className={`btn${this.state.showHeatmap ? " primary" : ""}`}
                onClick={() => this.toggleHeatmap()}
                aria-pressed={this.state.showHeatmap}
                title={this.state.showHeatmap ? "Show edges (hide heatmap)" : "Hide edges and show heatmap background"}
              >
                <FaFire />
              </button>
            </span>
          </div>
        </div>

        <div className="footer">
          <div className="label-density-control">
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
            <span className="label-density-value">{this.state.labelDensityLevel}%</span>
          </div>

          <div className="caption">
            {FIELD_IDS.filter((field) => allVisibleFields.has(`openAlex::${field}`)).map((field) => {
              const { color, label } = FIELDS_META[field];
              const isHidden = this.state.hiddenPartitions.has(field);
              return (
                <span
                  key={field}
                  className={`caption-item${isHidden ? " is-hidden" : ""}`}
                  role="button"
                  tabIndex={0}
                  aria-pressed={!isHidden}
                  title={isHidden ? `Show ${label}` : `Hide ${label}`}
                  onClick={() => this.togglePartition(field)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      this.togglePartition(field);
                    }
                  }}
                >
                  <span className="color-disc" style={{ background: color }} /> {label}
                </span>
              );
            })}
            {/* order of custom fields is important for colors that's why we sort */}
            {sortBy(keys(this.props.customFields)).map((customField, i) => {
              if (!allVisibleFields.has(`custom::${customField}`)) return null;
              const isHidden = this.state.hiddenPartitions.has(customField);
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
