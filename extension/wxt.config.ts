import { defineConfig } from "wxt";
import path from "node:path";

const DEFAULT_API_BASE_URL = "https://api.anytoolai.store";

function getApiHostPermission(): string {
  try {
    const apiBaseUrl = process.env.VITE_API_BASE_URL ?? DEFAULT_API_BASE_URL;
    return `${new URL(apiBaseUrl).origin}/*`;
  } catch {
    return `${new URL(DEFAULT_API_BASE_URL).origin}/*`;
  }
}

export default defineConfig({
  srcDir: ".",
  modules: ["@wxt-dev/module-react"],
  vite: () => ({
    resolve: {
      alias: {
        "@shared": path.resolve(__dirname, "shared"),
        "@adapters": path.resolve(__dirname, "adapters"),
      },
    },
  }),
  manifest: (env) => ({
    name: "PromptOptimizer",
    ...(env.browser !== "firefox" ? { minimum_chrome_version: "116" } : {}),
    description: "Improve your AI prompts with one click",
    icons: {
      "16": "icon-16.png",
      "32": "icon-32.png",
      "48": "icon-48.png",
      "128": "icon-128.png",
    },
    permissions: ["identity", "storage", "activeTab", "sidePanel", "contextMenus", "alarms"],
    host_permissions: [
      getApiHostPermission(),
      "https://chatgpt.com/*",
      "https://claude.ai/*",
      "https://www.perplexity.ai/*",
      "https://groq.com/*",
      "https://chat.deepseek.com/*",
    ],
    commands: {
      "improve-active-field": {
        suggested_key: {
          default: "Ctrl+Shift+I",
          mac: "Command+Shift+I",
        },
        description: "Improve the active input field",
      },
    },
    side_panel: {
      default_path: "sidepanel.html",
    },
    ...(env.browser === "firefox"
      ? {
          browser_specific_settings: {
            gecko: {
              strict_min_version: "115.0",
              data_collection_permissions: {
                optional: ["technicalAndInteraction", "personallyIdentifyingInfo"],
              },
            },
          },
        }
      : {}),
  }),
  webExt: {
    startUrls: ["https://chatgpt.com"],
  },
});
