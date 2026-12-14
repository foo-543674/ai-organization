import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { createApiClient } from "./api-client";
import { App } from "./app";

const container = document.getElementById("root");
if (container === null) throw new Error("#root element is missing from index.html");

createRoot(container).render(
  <StrictMode>
    <App api={createApiClient(window.fetch.bind(window))} />
  </StrictMode>,
);
