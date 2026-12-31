#!/usr/bin/env node
// Repairs pnpm installs broken by worktrees sharing node_modules via junction/symlink.
// Wired into dev/tauri/build/test so a corrupted root install self-heals before Vite or tsc starts.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(SCRIPT_PATH), "..");

function lstatOrNull(target) {
  try {
    return fs.lstatSync(target);
  } catch {
    return null;
  }
}

function pathExists(target) {
  try {
    fs.statSync(target);
    return true;
  } catch {
    return false;
  }
}

function removeLink(target) {
  try {
    fs.unlinkSync(target);
  } catch {
    try {
      fs.rmdirSync(target);
    } catch {
      // Best-effort: pnpm install will replace the link if it still exists.
    }
  }
}

function brokenPackageDir(pkgDir) {
  const st = lstatOrNull(pkgDir);
  if (!st || st.isSymbolicLink() || !st.isDirectory()) return false;
  return fs.readdirSync(pkgDir).length === 0 || !fs.existsSync(path.join(pkgDir, "package.json"));
}

function summarize(items) {
  return items.length > 4 ? `${items.slice(0, 4).join(", ")}, … (+${items.length - 4})` : items.join(", ");
}

/**
 * `.pnpm/<entry>/node_modules/` holds the entry's own materialized package.
 * A package dir with no files (or no package.json) is a leftover from pnpm
 * pruning/re-linking through a shared worktree junction.
 */
export function findCorruptPnpmEntries(root) {
  const storeDir = path.join(root, "node_modules", ".pnpm");
  const corrupt = [];
  if (!fs.existsSync(storeDir)) return corrupt;

  for (const entry of fs.readdirSync(storeDir)) {
    if (entry.startsWith(".") || entry === "node_modules") continue;
    const entryModules = path.join(storeDir, entry, "node_modules");
    const modulesStat = lstatOrNull(entryModules);
    if (!modulesStat || modulesStat.isSymbolicLink() || !modulesStat.isDirectory()) continue;

    let broken = false;
    for (const child of fs.readdirSync(entryModules)) {
      if (child.startsWith(".")) continue;
      const childPath = path.join(entryModules, child);
      const childStat = lstatOrNull(childPath);
      if (!childStat) continue;
      if (child.startsWith("@")) {
        if (childStat.isSymbolicLink() || !childStat.isDirectory()) continue;
        for (const pkg of fs.readdirSync(childPath)) {
          if (brokenPackageDir(path.join(childPath, pkg))) {
            broken = true;
            break;
          }
        }
      } else if (brokenPackageDir(childPath)) {
        broken = true;
      }
      if (broken) break;
    }
    if (broken) corrupt.push(entry);
  }
  return corrupt;
}

/** Top-level dependency links pointing at a missing target (e.g. a deleted worktree path). */
export function findDanglingTopLevelLinks(root) {
  const nodeModules = path.join(root, "node_modules");
  const dangling = [];
  const stats = lstatOrNull(nodeModules);
  if (!stats || !stats.isDirectory()) return dangling;

  for (const name of fs.readdirSync(nodeModules)) {
    if (name.startsWith(".")) continue;
    const full = path.join(nodeModules, name);
    const entryStat = lstatOrNull(full);
    if (!entryStat) continue;
    if (entryStat.isSymbolicLink()) {
      if (!pathExists(full)) dangling.push(name);
    } else if (name.startsWith("@") && entryStat.isDirectory()) {
      for (const pkg of fs.readdirSync(full)) {
        const pkgPath = path.join(full, pkg);
        const pkgStat = lstatOrNull(pkgPath);
        if (pkgStat?.isSymbolicLink() && !pathExists(pkgPath)) dangling.push(`${name}/${pkg}`);
      }
    }
  }
  return dangling;
}

function runPnpmInstall(root) {
  const installArgs = ["install", "--frozen-lockfile"];
  const execPath = process.env.npm_execpath;
  if (execPath && /\.[cm]?js$/i.test(execPath) && fs.existsSync(execPath)) {
    return spawnSync(process.execPath, [execPath, ...installArgs], { cwd: root, stdio: "inherit" });
  }
  return spawnSync("pnpm", installArgs, {
    cwd: root,
    stdio: "inherit",
    shell: process.platform === "win32",
  });
}

export function ensureNodeModules({
  root = REPO_ROOT,
  log = (message) => console.error(`[ensure-node-modules] ${message}`),
  runInstall = runPnpmInstall,
} = {}) {
  const nodeModules = path.join(root, "node_modules");
  const stats = lstatOrNull(nodeModules);
  if (!stats) return { ok: true, repaired: false };

  if (stats.isSymbolicLink()) {
    let target = "unknown target";
    try {
      target = fs.readlinkSync(nodeModules);
    } catch {
      // Keep placeholder target.
    }
    log(`node_modules is a symlink/junction -> ${target}`);
    log("Worktrees must own node_modules; shared junctions let a worktree's pnpm install corrupt the root install.");
    const removeCmd = process.platform === "win32" ? "cmd /c rmdir node_modules" : "rm node_modules";
    log(`Fix: ${removeCmd}, then run pnpm install --frozen-lockfile`);
    return { ok: false, repaired: false, reason: "shared-junction" };
  }
  if (!stats.isDirectory()) return { ok: true, repaired: false };

  const corruptEntries = findCorruptPnpmEntries(root);
  const danglingLinks = findDanglingTopLevelLinks(root);
  const hasVirtualStore = fs.existsSync(path.join(nodeModules, ".pnpm"));
  const missingBin = !fs.existsSync(path.join(nodeModules, ".bin"));
  if (corruptEntries.length === 0 && danglingLinks.length === 0 && !(hasVirtualStore && missingBin)) {
    return { ok: true, repaired: false };
  }

  if (corruptEntries.length > 0) {
    log(`Removing ${corruptEntries.length} corrupt package dir(s): ${summarize(corruptEntries)}`);
    for (const entry of corruptEntries) {
      fs.rmSync(path.join(nodeModules, ".pnpm", entry), { recursive: true, force: true });
    }
  }
  if (danglingLinks.length > 0) {
    log(`Removing ${danglingLinks.length} dangling node_modules link(s): ${summarize(danglingLinks)}`);
    for (const rel of danglingLinks) {
      removeLink(path.join(nodeModules, ...rel.split("/")));
    }
  }
  if (hasVirtualStore && missingBin) log("Recreating node_modules/.bin");

  log("Running pnpm install --frozen-lockfile...");
  const result = runInstall(root);
  if (!result || result.status !== 0) {
    const detail = result?.error?.message ?? (result?.status != null ? `exit ${result.status}` : "spawn failed");
    log(`pnpm install failed (${detail})`);
    return { ok: false, repaired: true, reason: "install-failed" };
  }

  const remainingEntries = findCorruptPnpmEntries(root);
  const remainingLinks = findDanglingTopLevelLinks(root);
  if (remainingEntries.length > 0 || remainingLinks.length > 0) {
    log(`Install still broken: ${remainingEntries.length} corrupt package dir(s), ${remainingLinks.length} dangling link(s)`);
    return { ok: false, repaired: true, reason: "still-broken" };
  }
  log("Repaired node_modules");
  return { ok: true, repaired: true };
}

function isDirectInvocation() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    const invoked = fs.realpathSync(path.resolve(entry));
    const self = fs.realpathSync(SCRIPT_PATH);
    return process.platform === "win32"
      ? invoked.toLowerCase() === self.toLowerCase()
      : invoked === self;
  } catch {
    return false;
  }
}

if (isDirectInvocation()) {
  const result = ensureNodeModules();
  if (!result.ok) process.exit(1);
}
