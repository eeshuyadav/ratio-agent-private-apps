import "@ant-design/v5-patch-for-react-19";
import { OrionProvider } from "@primathonos/orion";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import "./index.css";

const root = document.getElementById("root");
if (!root) throw new Error("#root element not found");

createRoot(root).render(
  <StrictMode>
    <OrionProvider>
      <App />
    </OrionProvider>
  </StrictMode>,
);
