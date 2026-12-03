import { AccountBoundary } from "@shared/account-boundary";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { PrivateSelectionNotice } from "./PrivateSelectionNotice";
import "./App.css";
import "./layout-toggle.css";
import { I18nProvider } from "@shared/i18n";

import { loadSelectionSession } from "@shared/selection";

async function loadPopup() {
  const selectionSession = await loadSelectionSession(window.location.search);
  return <App viewMode="popup" {...selectionSession} />;
}

function main() {
  const root = document.getElementById("root")!;
  if (new URLSearchParams(window.location.search).get("privateSelectionBlocked") === "1") {
    createRoot(root).render(
      <I18nProvider>
        <PrivateSelectionNotice />
      </I18nProvider>,
    );
    return;
  }
  createRoot(root).render(
    <I18nProvider>
      <AccountBoundary load={loadPopup} />
    </I18nProvider>,
  );
}

void main();
