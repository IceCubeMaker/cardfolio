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

// Offline app shell (production only, so Vite dev stays uncached).
if (import.meta.env.PROD && "serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("sw.js").catch(() => {
      /* not a secure context or unsupported browser: the app still works */
    });
  });
  // A new service worker taking control means a fresh bundle is waiting:
  // reload once so stale PWAs never linger on old code.
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    try {
      if (!sessionStorage.getItem("cf-sw-reloaded")) {
        sessionStorage.setItem("cf-sw-reloaded", "1");
        window.location.reload();
      }
    } catch {
      window.location.reload();
    }
  });
}
