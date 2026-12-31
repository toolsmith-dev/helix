import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseArgs } from "./qa-screenshot.mjs";

describe("qa-screenshot parseArgs", () => {
  it("skips the standalone `--` separator forwarded by pnpm run", () => {
    const opts = parseArgs([
      "--",
      "--out",
      "qa-forwarded-out",
      "--theme",
      "dark",
      "--viewport",
      "390x844",
      "--wait-ms",
      "0",
    ]);

    expect(opts.outDir).toBe(path.resolve("qa-forwarded-out"));
    expect(opts.theme).toBe("dark");
    expect(opts.width).toBe(390);
    expect(opts.height).toBe(844);
    expect(opts.waitMs).toBe(0);
  });

  it("continues parsing flags after the separator and accepts --flag=value", () => {
    const opts = parseArgs([
      "--",
      "--out=qa-equals-out",
      "--theme=both",
      "--url",
      "http://127.0.0.1:4177",
    ]);

    expect(opts.outDir).toBe(path.resolve("qa-equals-out"));
    expect(opts.theme).toBe("both");
    expect(opts.url).toBe("http://127.0.0.1:4177");
  });

  it("still rejects unknown arguments after the separator", () => {
    expect(() => parseArgs(["--", "--bogus"])).toThrow(
      /Unknown argument: --bogus/,
    );
  });

  it("rejects invalid theme and viewport values", () => {
    expect(() => parseArgs(["--theme", "sepia"])).toThrow(
      /Invalid --theme "sepia"/,
    );
    expect(() => parseArgs(["--viewport", "390"])).toThrow(
      /Invalid --viewport "390"/,
    );
  });
});
