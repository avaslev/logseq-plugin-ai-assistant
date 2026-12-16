import "@logseq/libs";

import React from "react";
import * as ReactDOM from "react-dom/client";
import App from "./App";
import { cleanupAssistantUi } from "./chat";
import { requestPanelToggle } from "./panel";
import { initSettings, getSettings } from "./settings";
import { ensureSystemPromptPage } from "./skills";
import { syncThemeVars, watchThemeVars } from "./theme";
import "./index.css";

import { logseq as PL } from "../package.json";

// @ts-expect-error
const css = (t, ...args) => String.raw(t, ...args);

const pluginId = PL.id;

function main() {
  console.info(`#${pluginId}: MAIN`);

  // Logseq's theme variables live in the parent document and do not cross the
  // iframe boundary, so copy them before the first render and keep watching
  // for theme/accent changes.
  syncThemeVars();
  const stopThemeWatch = watchThemeVars();
  const themeHookOffs: Array<() => void> = [];
  const refreshTheme = (): void => syncThemeVars();
  try {
    const app = logseq.App as unknown as {
      onThemeModeChanged?: (cb: () => void) => (() => void) | void;
      onThemeChanged?: (cb: () => void) => (() => void) | void;
    };
    if (typeof app.onThemeModeChanged === "function") {
      const off = app.onThemeModeChanged(refreshTheme);
      if (typeof off === "function") themeHookOffs.push(off);
    }
    if (typeof app.onThemeChanged === "function") {
      const off = app.onThemeChanged(refreshTheme);
      if (typeof off === "function") themeHookOffs.push(off);
    }
  } catch (err) {
    console.warn("[ai-assistant] unable to subscribe to theme changes:", err);
  }

  const root = ReactDOM.createRoot(document.getElementById("app")!);

  root.render(
    <React.StrictMode>
      <App />
    </React.StrictMode>
  );

  initSettings();

  // Seed the user-editable system prompt page on first launch (F18).
  void ensureSystemPromptPage(getSettings().enableWriteTools).catch(
    console.error
  );

  const cleanupTheme = (): void => {
    stopThemeWatch();
    for (const off of themeHookOffs.splice(0)) {
      try {
        off();
      } catch {
        // hook is already gone
      }
    }
  };
  window.addEventListener("beforeunload", cleanupAssistantUi);
  window.addEventListener("beforeunload", cleanupTheme);
  logseq.beforeunload(async () => {
    cleanupAssistantUi();
    cleanupTheme();
  });

  function createModel() {
    return {
      open() {
        requestPanelToggle();
      },
    };
  }
  logseq.provideModel(createModel());

  const robotIconName = "ai-assistant-open";

  logseq.provideStyle(css`
    .${robotIconName} {
      opacity: 0.55;
      display: flex;
      align-items: center;
    }

    .${robotIconName}:hover {
      opacity: 0.9;
    }
  `);

  logseq.App.registerUIItem("toolbar", {
    key: robotIconName,
    template: `
    <a data-on-click="open" data-tooltip="AI Assistant">
        <div class="${robotIconName}">
            <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 8V4H8"/><rect width="16" height="12" x="4" y="8" rx="2"/><path d="M2 14h2"/><path d="M20 14h2"/><path d="M15 13v2"/><path d="M9 13v2"/></svg>
        </div>
    </a>
`,
  });
}

logseq.ready(main).catch(console.error);
