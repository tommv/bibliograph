import "@ajusa/lit/src/lit.css";
import Graph from "graphology";
import React from "react";
import { createRoot } from "react-dom/client";

import "./base.css";
import "./components/App.css";
import Viz from "./components/Viz";
import "./lib/standaloneTypes";

const payload = window.__BIBLIOGRAPH_EXPORT__;
const rootEl = document.getElementById("root");

if (payload && rootEl) {
  const graph = new Graph();
  graph.import(payload.graph);
  graph.setAttribute("allVisibleFields", new Set(payload.allVisibleFields));

  createRoot(rootEl).render(
    <React.StrictMode>
      <div className="App">
        <Viz
          standalone
          graph={graph}
          filters={payload.filters}
          customFields={payload.customFields}
          source={payload.source}
          extractedAt={payload.extractedAt ? new Date(payload.extractedAt) : undefined}
          initialLabelDensityLevel={payload.initialState.labelDensityLevel}
          initialLabelSizeLevel={payload.initialState.labelSizeLevel}
          initialHiddenPartitions={payload.initialState.hiddenPartitions}
          initialShowHeatmap={payload.initialState.showHeatmap}
          initialShowGrid={payload.initialState.showGrid}
        />
      </div>
    </React.StrictMode>,
  );
}
