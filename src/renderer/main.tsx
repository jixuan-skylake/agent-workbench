/** Mount the only desktop UI entry. Electron exposes the bounded bridge before React runs. */
import { createRoot } from "react-dom/client";
import type { WorkbenchAPI } from "../shared/contracts.js";
import { App } from "./App.js";
import "./styles.css";

declare global {
  interface Window {
    workbench: WorkbenchAPI;
  }
}

createRoot(document.getElementById("app")!).render(<App />);
