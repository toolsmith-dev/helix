import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ensureNodeModules, findCorruptPnpmEntries, findDanglingTopLevelLinks } from "./ensure-node-modules.mjs";

const tempRoots = [];
const silent = () => {};

function makeRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "helix-deps-"));
  tempRoots.push(root);
  return root;
}

function writePackageJson(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "{}\n");
}

function makeHealthyLayout(root) {
  writePackageJson(path.join(root, "node_modules/.pnpm/picocolors@1.1.1/node_modules/picocolors/package.json"));
  writePackageJson(path.join(root, "node_modules/.pnpm/tailwindcss@3.4.19/node_modules/tailwindcss/package.json"));
  fs.mkdirSync(path.join(root, "node_modules/.bin"), { recursive: true });
}

function removeNodeModulesLink(root) {
  const nm = path.join(root, "node_modules");
  const st = fs.existsSync(nm) ? fs.lstatSync(nm) : null;
  if (!st?.isSymbolicLink()) return;
  try {
    fs.unlinkSync(nm);
  } catch {
    fs.rmdirSync(nm);
  }
}

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    removeNodeModulesLink(root);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe("ensureNodeModules", () => {
  it("leaves a healthy pnpm install untouched", () => {
    const root = makeRoot();
    makeHealthyLayout(root);
    let installs = 0;
    const result = ensureNodeModules({
      root,
      log: silent,
      runInstall: () => {
        installs += 1;
        return { status: 0 };
      },
    });
    expect(result).toEqual({ ok: true, repaired: false });
    expect(installs).toBe(0);
    expect(findCorruptPnpmEntries(root)).toEqual([]);
    expect(findDanglingTopLevelLinks(root)).toEqual([]);
  });

  it("removes empty package dirs before running pnpm install", () => {
    const root = makeRoot();
    makeHealthyLayout(root);
    const picocolorsEntry = path.join(root, "node_modules/.pnpm/picocolors@1.1.1");
    fs.rmSync(path.join(picocolorsEntry, "node_modules/picocolors/package.json"));
    expect(findCorruptPnpmEntries(root)).toEqual(["picocolors@1.1.1"]);

    let entryRemovedBeforeInstall = false;
    const logs = [];
    const result = ensureNodeModules({
      root,
      log: (message) => logs.push(message),
      runInstall: (installRoot) => {
        entryRemovedBeforeInstall = !fs.existsSync(picocolorsEntry);
        writePackageJson(
          path.join(installRoot, "node_modules/.pnpm/picocolors@1.1.1/node_modules/picocolors/package.json"),
        );
        return { status: 0 };
      },
    });

    expect(entryRemovedBeforeInstall).toBe(true);
    expect(result).toEqual({ ok: true, repaired: true });
    expect(logs.some((line) => line.includes("picocolors@1.1.1"))).toBe(true);
    expect(logs).toContain("Repaired node_modules");
    expect(findCorruptPnpmEntries(root)).toEqual([]);
  });

  it("removes dangling top-level dependency links before installing", () => {
    const root = makeRoot();
    makeHealthyLayout(root);
    const deletedTarget = path.join(root, "deleted-worktree-deps");
    fs.mkdirSync(deletedTarget);
    const link = path.join(root, "node_modules/dangling-pkg");
    fs.symlinkSync(deletedTarget, link, process.platform === "win32" ? "junction" : "dir");
    fs.rmdirSync(deletedTarget);
    expect(findDanglingTopLevelLinks(root)).toEqual(["dangling-pkg"]);

    const result = ensureNodeModules({
      root,
      log: silent,
      runInstall: () => ({ status: 0 }),
    });

    expect(result).toEqual({ ok: true, repaired: true });
    expect(() => fs.lstatSync(link)).toThrow();
  });

  it("refuses to operate through a junctioned worktree node_modules", () => {
    const root = makeRoot();
    const sharedTarget = makeRoot();
    fs.mkdirSync(path.join(root, "node_modules"));
    fs.rmSync(path.join(root, "node_modules"), { recursive: true });
    fs.symlinkSync(
      sharedTarget,
      path.join(root, "node_modules"),
      process.platform === "win32" ? "junction" : "dir",
    );

    let installs = 0;
    const logs = [];
    const result = ensureNodeModules({
      root,
      log: (message) => logs.push(message),
      runInstall: () => {
        installs += 1;
        return { status: 0 };
      },
    });

    expect(result).toEqual({ ok: false, repaired: false, reason: "shared-junction" });
    expect(installs).toBe(0);
    expect(logs.some((line) => line.includes("pnpm install --frozen-lockfile"))).toBe(true);
  });

  it("fails when pnpm install cannot repair the install", () => {
    const root = makeRoot();
    makeHealthyLayout(root);
    fs.rmSync(path.join(root, "node_modules/.pnpm/picocolors@1.1.1/node_modules/picocolors/package.json"));

    const result = ensureNodeModules({
      root,
      log: silent,
      runInstall: () => ({ status: 1 }),
    });

    expect(result).toEqual({ ok: false, repaired: true, reason: "install-failed" });
  });
});
