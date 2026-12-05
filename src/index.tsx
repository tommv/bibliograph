import "@ajusa/lit/src/lit.css";
import React from "react";
import { createRoot } from "react-dom/client";

import "./base.css";
import App from "./components/App";

createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
