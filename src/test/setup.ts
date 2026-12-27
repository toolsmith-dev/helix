import "@testing-library/jest-dom/vitest";
import { cleanup } from "@testing-library/react";
import { afterEach } from "vitest";
import i18n, { applyDocumentLang } from "../i18n";

afterEach(async () => {
  cleanup();
  if (i18n.language !== "en") {
    await i18n.changeLanguage("en");
  }
  if (
    typeof document !== "undefined" &&
    document.documentElement &&
    document.documentElement.lang !== "en"
  ) {
    applyDocumentLang("en");
  }
});

if (
  typeof window !== "undefined" &&
  window.HTMLElement &&
  !window.HTMLElement.prototype.scrollIntoView
) {
  window.HTMLElement.prototype.scrollIntoView = () => {};
}
