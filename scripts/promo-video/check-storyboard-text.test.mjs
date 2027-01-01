import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  checkStoryboardFile,
  checkStoryboardText,
  formatOffenders,
  parseArgs,
  runCli,
} from "./check-storyboard-text.mjs";

const tempDirs = [];

function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "helix-promo-text-check-test-"));
  tempDirs.push(dir);
  return dir;
}

function writeStoryboard(dir, data) {
  const file = path.join(dir, "storyboard.json");
  fs.writeFileSync(file, JSON.stringify(data, null, 2), "utf-8");
  return file;
}

function captureCli(argv) {
  const logs = [];
  const errors = [];
  const code = runCli(argv, {
    log: (line) => logs.push(line),
    error: (line) => errors.push(line),
  });
  return { code, logs, errors };
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("check-storyboard-text parseArgs", () => {
  it("accepts --storyboard, the = form, a positional path, and skips standalone --", () => {
    expect(parseArgs(["--", "--storyboard", "a.json"]).storyboard).toBe("a.json");
    expect(parseArgs(["--storyboard=b.json"]).storyboard).toBe("b.json");
    expect(parseArgs(["c.json"]).storyboard).toBe("c.json");
    expect(parseArgs(["--help"]).help).toBe(true);
    expect(() => parseArgs(["--storyboard"])).toThrow(/Missing value/);
    expect(() => parseArgs(["--bogus"])).toThrow(/Unknown argument/);
  });
});

describe("check-storyboard-text CLI", () => {
  it("exits 0 on a clean storyboard", () => {
    const dir = makeTempDir();
    const file = writeStoryboard(dir, {
      title: "Helix Workflows: End to End",
      closingPhrase: "Come try the workflows now",
      intro: { narration: "Meet Helix - workflows." },
      scenes: [{ view: "Library", caption: "Ranges 4-20 are fine.", narration: "Clean." }],
      outro: { narration: "Try it today." },
    });
    const result = captureCli(["--storyboard", file]);
    expect(result.code).toBe(0);
    expect(result.logs).toEqual(["Storyboard text OK: no em-dashes (U+2014) found."]);
    expect(result.errors).toEqual([]);
  });

  it("exits non-zero and lists every offending field when em-dashes are present", () => {
    const dir = makeTempDir();
    const file = writeStoryboard(dir, {
      title: "Helix \u2014 Demo",
      closingPhrase: "Come try the workflows now",
      scenes: [
        { view: "Library", caption: "Browse \u2014 launch \u2014 monitor.", narration: "Clean." },
        { view: "Inbox", caption: "Clean.", narration: "Wait \u2014 there is more." },
      ],
      outro: { narration: "Clean." },
    });
    const result = captureCli(["--storyboard", file]);
    expect(result.code).toBe(1);
    expect(result.logs).toEqual([]);
    expect(result.errors[0]).toContain("em-dashes (U+2014)");
    expect(result.errors[0]).toContain("plain hyphens");
    expect(result.errors[1]).toContain("title");
    expect(result.errors[1]).toContain("scenes[0].caption");
    expect(result.errors[1]).toContain("scenes[1].narration");
    expect(result.errors[1]).not.toContain("closingPhrase");
  });

  it("fails clearly for missing files, invalid JSON, and a missing --storyboard", () => {
    const dir = makeTempDir();
    const missing = captureCli(["--storyboard", path.join(dir, "missing.json")]);
    expect(missing.code).toBe(1);
    expect(missing.errors[0]).toContain("check-storyboard-text error");
    expect(missing.errors[0]).toContain("not found");

    const badFile = path.join(dir, "bad.json");
    fs.writeFileSync(badFile, "{not json", "utf-8");
    const invalid = captureCli(["--storyboard", badFile]);
    expect(invalid.code).toBe(1);
    expect(invalid.errors[0]).toContain("Invalid storyboard JSON");

    const noArg = captureCli([]);
    expect(noArg.code).toBe(1);
    expect(noArg.errors[0]).toContain("Missing --storyboard");
  });

  it("exports checkStoryboardText, checkStoryboardFile, and formatOffenders", () => {
    const result = checkStoryboardText({
      title: "Clean",
      outro: { narration: "Done \u2014 finally." },
    });
    expect(result.ok).toBe(false);
    expect(result.offenders).toEqual([
      { path: "outro.narration", value: "Done \u2014 finally." },
    ]);
    expect(formatOffenders(result.offenders)).toBe(
      '  - outro.narration: "Done \u2014 finally."',
    );
    expect(checkStoryboardFile).toBeTypeOf("function");
  });
});
