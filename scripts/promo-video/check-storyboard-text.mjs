#!/usr/bin/env node
/**
 * Deterministic storyboard text check for Helix Feature Promo Videos.
 *
 * Fails (exit 1) when any string field in a storyboard JSON contains an
 * em-dash (U+2014), listing each offending field path. Used by the
 * feature-promo-video workflow after write_storyboard and before rendering.
 *
 * CLI:
 *   node scripts/promo-video/check-storyboard-text.mjs --storyboard <storyboard.json>
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { findEmDashFields } from "./promo-text.mjs";

export function parseArgs(argv) {
  const args = Array.isArray(argv) ? [...argv] : [];
  if (args[0] === "--") args.shift();
  const opts = { storyboard: null, help: false };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else if (arg === "--storyboard") {
      const value = args[i + 1];
      if (!value || value.startsWith("--")) {
        throw new Error("Missing value for --storyboard");
      }
      opts.storyboard = value;
      i += 1;
    } else if (arg.startsWith("--storyboard=")) {
      opts.storyboard = arg.slice("--storyboard=".length);
    } else if (!arg.startsWith("-") && !opts.storyboard) {
      opts.storyboard = arg;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

export function checkStoryboardText(storyboard) {
  const offenders = findEmDashFields(storyboard);
  return { ok: offenders.length === 0, offenders };
}

export function checkStoryboardFile(storyboardPath) {
  const resolved = path.resolve(storyboardPath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Storyboard file not found: ${resolved}`);
  }
  let storyboard;
  try {
    storyboard = JSON.parse(fs.readFileSync(resolved, "utf-8"));
  } catch (err) {
    throw new Error(`Invalid storyboard JSON at ${resolved}: ${err.message}`);
  }
  return checkStoryboardText(storyboard);
}

export function formatOffenders(offenders) {
  return offenders
    .map(({ path: fieldPath, value }) => `  - ${fieldPath}: ${JSON.stringify(value)}`)
    .join("\n");
}

export function storyboardTextCheckUsage() {
  return [
    "Usage:",
    "  node scripts/promo-video/check-storyboard-text.mjs --storyboard <storyboard.json>",
  ].join("\n");
}

export function runCli(
  argv,
  {
    log = (line) => console.log(line),
    error = (line) => console.error(line),
  } = {},
) {
  try {
    const opts = parseArgs(argv);
    if (opts.help) {
      log(storyboardTextCheckUsage());
      return 0;
    }
    if (!opts.storyboard) {
      error(`Missing --storyboard <path>\n${storyboardTextCheckUsage()}`);
      return 1;
    }
    const result = checkStoryboardFile(opts.storyboard);
    if (!result.ok) {
      error(
        "Storyboard contains em-dashes (U+2014); rewrite with commas, colons, periods, or plain hyphens:",
      );
      error(formatOffenders(result.offenders));
      return 1;
    }
    log("Storyboard text OK: no em-dashes (U+2014) found.");
    return 0;
  } catch (err) {
    error(`check-storyboard-text error: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}

function isMainModule() {
  if (!process.argv[1]) return false;
  return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
}

if (isMainModule()) {
  process.exitCode = runCli(process.argv.slice(2));
}
