import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import "./styles.css";
import { getSnapshot, isDemoRequested } from "./lib/store";
import { seedDemo } from "./lib/demo";

// ?demo=1 fills an empty collection with sample cards so the UI can be shown
// without scanning. It never touches an existing collection.
if (isDemoRequested() && getSnapshot().items.length === 0) {
  try {
    seedDemo();
  } catch (err) {
    console.warn("Demo data could not be loaded", err);
  }
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
