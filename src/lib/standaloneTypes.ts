import { SerializedGraph } from "graphology-types";

import { CustomFieldTypes, DataSource, FiltersType } from "./types";

export interface StandaloneExportPayload {
  graph: SerializedGraph;
  allVisibleFields: string[];
  filters: FiltersType;
  customFields: CustomFieldTypes;
  source?: DataSource;
  extractedAt?: string;
  initialState: {
    labelDensityLevel: number;
    labelSizeLevel?: number;
    hiddenPartitions: string[];
    showHeatmap: boolean;
    showGrid?: boolean;
  };
}

declare global {
  interface Window {
    __BIBLIOGRAPH_EXPORT__?: StandaloneExportPayload;
  }
}
