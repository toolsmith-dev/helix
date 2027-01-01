/**
 * Shared text normalization for Helix Feature Promo Video content.
 *
 * Storyboard text, narration, captions, titles, closing text, and reports must
 * never contain em-dashes (U+2014). This module is the single source of truth
 * for replacing them (and en-dashes, U+2013) with plain ASCII hyphens before
 * text reaches TTS, rendered pixels, or review metadata, and for locating any
 * remaining em-dashes in a storyboard.
 */

export const EM_DASH = "\u2014";
export const EN_DASH = "\u2013";

const EM_DASH_RUN_RE = /(?:[ \t]*\u2014[ \t]*)+/g;
const EN_DASH_RE = /\u2013/g;

/**
 * Replace em-dash runs with a spaced plain hyphen and en-dashes with a plain
 * hyphen. Non-string values are returned unchanged.
 */
export function sanitizePromoText(value) {
  if (typeof value !== "string") return value;
  return value.replace(EM_DASH_RUN_RE, " - ").replace(EN_DASH_RE, "-");
}

/**
 * Walk a JSON value and return every string field containing an em-dash.
 * Paths use dot/bracket notation relative to the root (for example
 * `scenes[0].caption`).
 */
export function findEmDashFields(value, basePath = "") {
  const offenders = [];
  const visit = (node, fieldPath) => {
    if (typeof node === "string") {
      if (node.includes(EM_DASH)) {
        offenders.push({ path: fieldPath || "$", value: node });
      }
      return;
    }
    if (Array.isArray(node)) {
      node.forEach((item, index) => {
        visit(item, fieldPath ? `${fieldPath}[${index}]` : `[${index}]`);
      });
      return;
    }
    if (node && typeof node === "object") {
      for (const [key, child] of Object.entries(node)) {
        visit(child, fieldPath ? `${fieldPath}.${key}` : key);
      }
    }
  };
  visit(value, basePath);
  return offenders;
}
