import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "../api";
import * as backend from "../backend";
import { openExternalUrl } from "./openExternalUrl";

vi.mock("../api", () => ({
  openExternalBrowserUrl: vi.fn(),
}));

vi.mock("../backend", () => ({
  isTauriEnv: vi.fn(),
}));

describe("openExternalUrl", () => {
  let openSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.openExternalBrowserUrl).mockResolvedValue(undefined);
    openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
  });

  afterEach(() => {
    openSpy.mockRestore();
  });

  it("uses openExternalBrowserUrl in Tauri Desktop without calling window.open", () => {
    vi.mocked(backend.isTauriEnv).mockReturnValue(true);

    openExternalUrl("  https://github.com/toolsmith-dev/helix/pull/120  ");

    expect(api.openExternalBrowserUrl).toHaveBeenCalledTimes(1);
    expect(api.openExternalBrowserUrl).toHaveBeenCalledWith(
      "https://github.com/toolsmith-dev/helix/pull/120",
    );
    expect(openSpy).not.toHaveBeenCalled();
  });

  it("falls back to window.open if openExternalBrowserUrl rejects in Tauri Desktop", async () => {
    vi.mocked(backend.isTauriEnv).mockReturnValue(true);
    vi.mocked(api.openExternalBrowserUrl).mockRejectedValueOnce(
      new Error("opener failed"),
    );
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    openExternalUrl("https://github.com/toolsmith-dev/helix/pull/120");

    await vi.waitFor(() => {
      expect(openSpy).toHaveBeenCalledWith(
        "https://github.com/toolsmith-dev/helix/pull/120",
        "_blank",
        "noopener,noreferrer",
      );
    });
    errSpy.mockRestore();
  });

  it("uses window.open in Web/Mobile environments", () => {
    vi.mocked(backend.isTauriEnv).mockReturnValue(false);

    openExternalUrl("https://github.com/toolsmith-dev/helix/pull/120");

    expect(api.openExternalBrowserUrl).not.toHaveBeenCalled();
    expect(openSpy).toHaveBeenCalledWith(
      "https://github.com/toolsmith-dev/helix/pull/120",
      "_blank",
      "noopener,noreferrer",
    );
  });

  it("ignores empty or whitespace-only URLs", () => {
    vi.mocked(backend.isTauriEnv).mockReturnValue(true);

    openExternalUrl("   ");

    expect(api.openExternalBrowserUrl).not.toHaveBeenCalled();
    expect(openSpy).not.toHaveBeenCalled();
  });
});
