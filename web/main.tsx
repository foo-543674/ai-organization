import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { createApiClient } from "./api-client";
import { App } from "./app";

const container = document.getElementById("root");
if (container === null) throw new Error("#root element is missing from index.html");

// NOTE: provisional until the screen container holds the owner credential.
const key = new URLSearchParams(location.hash.slice(1)).get("key");
if (key !== null) {
  history.replaceState(null, "", location.pathname + location.search);
  sessionStorage.setItem("ownerKey", key);
}
createRoot(container).render(
  <StrictMode>
    <App
      api={createApiClient(
        window.fetch.bind(window),
        sessionStorage.getItem("ownerKey") ?? undefined,
      )}
    />
  </StrictMode>,
);
