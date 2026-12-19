import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import TitleBar from "./TitleBar";

const snapListeners: Record<string, () => void> = {};

const mockIsTauri = vi.hoisted(() => ({ value: true }));
const mockWindowState = vi.hoisted(() => ({
  maximized: false,
  resizeListeners: new Set<() => void>(),
  minimize: vi.fn(),
  toggleMaximize: vi.fn(),
  close: vi.fn(),
}));

vi.mock("../backend", () => ({
  isTauriEnv: () => mockIsTauri.value,
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn((event: string, cb: () => void) => {
    snapListeners[event] = cb;
    return Promise.resolve(() => {
      delete snapListeners[event];
    });
  }),
}));

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    minimize: mockWindowState.minimize,
    toggleMaximize: mockWindowState.toggleMaximize,
    close: mockWindowState.close,
    isMaximized: vi.fn(() => Promise.resolve(mockWindowState.maximized)),
    onResized: vi.fn((cb: () => void) => {
      mockWindowState.resizeListeners.add(cb);
      return Promise.resolve(() => {
        mockWindowState.resizeListeners.delete(cb);
      });
    }),
  }),
}));

describe("TitleBar", () => {
  beforeEach(() => {
    mockIsTauri.value = true;
    mockWindowState.maximized = false;
    mockWindowState.resizeListeners.clear();
    mockWindowState.minimize.mockReset();
    mockWindowState.toggleMaximize.mockReset().mockImplementation(async () => {
      mockWindowState.maximized = !mockWindowState.maximized;
    });
    mockWindowState.close.mockReset();
  });

  it("renders centered search, layout controls, sidebar toggle, and snap-layout maximize button", async () => {
    const user = userEvent.setup();
    const onToggleSidebar = vi.fn();
    const onOpenCommandPalette = vi.fn();
    const onChangeLayoutMode = vi.fn();

    render(
      <TitleBar
        layoutMode="single"
        onToggleSidebar={onToggleSidebar}
        onOpenCommandPalette={onOpenCommandPalette}
        onChangeLayoutMode={onChangeLayoutMode}
      />,
    );

    await user.click(screen.getByRole("button", { name: "Command palette" }));
    expect(onOpenCommandPalette).toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Split view" }));
    expect(onChangeLayoutMode).toHaveBeenCalledWith("split");

    await user.click(screen.getByRole("button", { name: "Toggle sidebar" }));
    expect(onToggleSidebar).toHaveBeenCalled();

    const sidebarBtn = screen.getByRole("button", { name: "Toggle sidebar" });
    expect(sidebarBtn).toHaveAttribute("aria-pressed", "false");
    expect(sidebarBtn).toHaveAttribute("title", "Show sidebar");
    expect(
      sidebarBtn.querySelector('[data-sidebar-icon-state="closed"]'),
    ).toBeInTheDocument();

    const minBtn = screen.getByRole("button", { name: "Minimize window" });
    const maxBtn = screen.getByRole("button", { name: "Maximize window" });
    const closeBtn = screen.getByRole("button", { name: "Close window" });
    expect(maxBtn).toHaveAttribute("id", "titlebar-maximize-btn");
    expect(minBtn).toHaveClass("cursor-pointer");
    expect(maxBtn).toHaveClass("cursor-pointer");
    expect(closeBtn).toHaveClass("cursor-pointer");

    await waitFor(() => {
      expect(snapListeners["tauri-snap://snap/mouseenter"]).toBeDefined();
      expect(snapListeners["tauri-snap://snap/mouseleave"]).toBeDefined();
    });

    act(() => {
      snapListeners["tauri-snap://snap/mouseenter"]();
    });
    expect(maxBtn).toHaveClass("bg-accent", "text-foreground");

    act(() => {
      snapListeners["tauri-snap://snap/mouseleave"]();
    });
    expect(maxBtn).not.toHaveClass("bg-accent");
  });

  it("renders update notification button in chrome when an update is available", async () => {
    const user = userEvent.setup();
    const onInstallUpdate = vi.fn();
    const updateInfo = {
      version: "0.2.0",
      currentVersion: "0.1.1",
      install: vi.fn(),
    };

    const { rerender } = render(
      <TitleBar
        availableUpdate={updateInfo}
        onInstallUpdate={onInstallUpdate}
      />,
    );

    const updateBtn = screen.getByRole("button", {
      name: "Install update v0.2.0",
    });
    expect(updateBtn).toHaveTextContent("Update v0.2.0");
    await user.click(updateBtn);
    expect(onInstallUpdate).toHaveBeenCalledTimes(1);

    rerender(
      <TitleBar
        availableUpdate={updateInfo}
        isInstallingUpdate={true}
        updateProgress={45}
        onInstallUpdate={onInstallUpdate}
      />,
    );
    expect(
      screen.getByRole("button", { name: "Install update v0.2.0" }),
    ).toBeDisabled();
    expect(
      screen.getByRole("button", { name: "Install update v0.2.0" }),
    ).toHaveTextContent("Updating… 45%");
  });

  it("renders the web install button as muted secondary chrome", async () => {
    const user = userEvent.setup();
    mockIsTauri.value = false;
    const onInstallPwa = vi.fn();

    render(<TitleBar canInstallPwa onInstallPwa={onInstallPwa} />);

    const installBtn = screen.getByRole("button", {
      name: "Install Helix app",
    });
    // Muted chrome styling — the primary blue tint is reserved for updates
    expect(installBtn).toHaveClass("text-muted-foreground");
    expect(installBtn.className).not.toContain("text-primary");

    await user.click(installBtn);
    expect(onInstallPwa).toHaveBeenCalledTimes(1);
  });

  it("uses touch-friendly mobile sizing and compact search label on small screens", () => {
    render(
      <TitleBar
        onToggleSidebar={vi.fn()}
        onOpenCommandPalette={vi.fn()}
      />,
    );

    const toggleBtn = screen.getByRole("button", { name: "Toggle sidebar" });
    expect(toggleBtn.className).toContain("h-9");
    expect(toggleBtn.className).toContain("w-9");
    expect(toggleBtn.className).toContain("md:h-7");

    const paletteBtn = screen.getByRole("button", { name: "Command palette" });
    expect(paletteBtn.className).toContain("h-9");
    expect(paletteBtn).toHaveTextContent("Search…");
    expect(paletteBtn).toHaveTextContent("Search projects, chats, or commands…");
  });

  it("marks the entire titlebar as a deep Tauri drag region without shadowing inner nodes", () => {
    const { container } = render(
      <TitleBar
        onToggleSidebar={vi.fn()}
        onOpenCommandPalette={vi.fn()}
        onChangeLayoutMode={vi.fn()}
      />,
    );

    const root = container.firstElementChild as HTMLElement | null;
    expect(root).not.toBeNull();
    expect(root).toHaveAttribute("data-tauri-drag-region", "deep");

    // Inner elements must not carry a bare data-tauri-drag-region ("true" / ""),
    // which would shadow "deep" in Tauri's drag.js and block dragging on child
    // elements like the Helix logo and title text.
    const innerDragRegions = root!.querySelectorAll("[data-tauri-drag-region]");
    expect(innerDragRegions.length).toBe(0);

    // Interactive buttons must not carry data-tauri-drag-region so clicks work normally.
    for (const btn of screen.getAllByRole("button")) {
      expect(btn).not.toHaveAttribute("data-tauri-drag-region");
    }
  });

  it("renders icon-only Helix app icon with tooltip and no visible wordmark", () => {
    render(<TitleBar onToggleSidebar={vi.fn()} />);

    const brand = screen.getByTitle("Helix");
    const img = screen.getByRole("img", { name: "Helix" });
    expect(brand).toContainElement(img);
    expect(img).toHaveAttribute("src", "/icon-192.png");
    expect(screen.queryByRole("heading", { name: "Helix" })).not.toBeInTheDocument();
  });

  it("displays Command shortcut hint on macOS and Ctrl elsewhere", () => {
    const originalPlatform = navigator.platform;
    try {
      Object.defineProperty(navigator, "platform", {
        value: "MacIntel",
        configurable: true,
      });
      const { rerender } = render(
        <TitleBar onOpenCommandPalette={vi.fn()} />,
      );
      expect(screen.getByText("⌘K")).toBeInTheDocument();

      Object.defineProperty(navigator, "platform", {
        value: "Linux x86_64",
        configurable: true,
      });
      rerender(<TitleBar onOpenCommandPalette={vi.fn()} />);
      expect(screen.getByText("Ctrl+K")).toBeInTheDocument();
    } finally {
      Object.defineProperty(navigator, "platform", {
        value: originalPlatform,
        configurable: true,
      });
    }
  });

  it("reflects open and closed sidebar state on the top-left sidebar toggle icon", () => {
    const { rerender } = render(
      <TitleBar sidebarOpen={false} onToggleSidebar={vi.fn()} />,
    );
    const btn = screen.getByRole("button", { name: "Toggle sidebar" });
    expect(btn).toHaveAttribute("aria-pressed", "false");
    expect(btn).toHaveAttribute("title", "Show sidebar");
    expect(
      btn.querySelector('[data-sidebar-icon-state="closed"]'),
    ).toBeInTheDocument();

    rerender(<TitleBar sidebarOpen={true} onToggleSidebar={vi.fn()} />);
    expect(btn).toHaveAttribute("aria-pressed", "true");
    expect(btn).toHaveAttribute("title", "Hide sidebar");
    expect(
      btn.querySelector('[data-sidebar-icon-state="open"]'),
    ).toBeInTheDocument();
  });

  it("places the Helix logo menu before the sidebar toggle and triggers menu actions + update check", async () => {
    const user = userEvent.setup();
    const onNewQuickChat = vi.fn();
    const onNewProject = vi.fn();
    const onOpenSettings = vi.fn();
    const onOpenBackends = vi.fn();
    const onToggleDarkMode = vi.fn();
    const onCheckForUpdates = vi.fn().mockResolvedValue(null);
    const onQuitApp = vi.fn();

    render(
      <TitleBar
        sidebarOpen={true}
        onToggleSidebar={vi.fn()}
        onNewQuickChat={onNewQuickChat}
        onNewProject={onNewProject}
        onOpenSettings={onOpenSettings}
        onOpenBackends={onOpenBackends}
        activeBackendLabel="Local"
        darkMode={true}
        onToggleDarkMode={onToggleDarkMode}
        onCheckForUpdates={onCheckForUpdates}
        onQuitApp={onQuitApp}
      />,
    );

    const logoMenuBtn = screen.getByRole("button", { name: "Helix menu" });
    const sidebarToggleBtn = screen.getByRole("button", {
      name: "Toggle sidebar",
    });
    // Logo menu appears before the sidebar toggle button in DOM order
    expect(
      Boolean(
        logoMenuBtn.compareDocumentPosition(sidebarToggleBtn) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ),
    ).toBe(true);

    await user.click(logoMenuBtn);
    const menu = screen.getByRole("menu", { name: "Helix menu" });
    expect(menu).toBeInTheDocument();
    expect(
      screen.queryByRole("menuitem", { name: /Orchestrate a Team/i }),
    ).not.toBeInTheDocument();
    expect(screen.getByText(/Version /i)).toBeInTheDocument();

    // Check for Updates transitions to "Up to date" when no update is available
    await user.click(
      screen.getByRole("menuitem", { name: /Check for Updates/i }),
    );
    await waitFor(() => {
      expect(onCheckForUpdates).toHaveBeenCalledTimes(1);
      expect(
        screen.getByRole("menuitem", { name: /Up to date/i }),
      ).toBeInTheDocument();
    });

    // Clicking New Quick Chat triggers callback and closes menu
    await user.click(
      screen.getByRole("menuitem", { name: /New Quick Chat/i }),
    );
    expect(onNewQuickChat).toHaveBeenCalledTimes(1);
    expect(
      screen.queryByRole("menu", { name: "Helix menu" }),
    ).not.toBeInTheDocument();

    // Reopen and trigger Quit Helix
    await user.click(logoMenuBtn);
    await user.click(screen.getByRole("menuitem", { name: /Quit Helix/i }));
    expect(onQuitApp).toHaveBeenCalledTimes(1);
  });

  it("updates maximize button icon and labels when toggled or resized", async () => {
    const user = userEvent.setup();
    render(<TitleBar />);

    const maxBtn = screen.getByRole("button", { name: "Maximize window" });
    expect(maxBtn).toHaveAttribute("title", "Maximize");
    expect(
      maxBtn.querySelector('[data-window-maximize-state="maximize"]'),
    ).toBeInTheDocument();

    // Clicking maximize toggles to maximized and shows the Restore Down icon
    await user.click(maxBtn);
    expect(mockWindowState.toggleMaximize).toHaveBeenCalledTimes(1);

    await waitFor(() => {
      const restoreBtn = screen.getByRole("button", { name: "Restore window" });
      expect(restoreBtn).toHaveAttribute("title", "Restore");
      expect(
        restoreBtn.querySelector('[data-window-maximize-state="restore"]'),
      ).toBeInTheDocument();
    });

    // External OS unmaximize / snap resize restores the single-square Maximize icon
    mockWindowState.maximized = false;
    act(() => {
      for (const listener of mockWindowState.resizeListeners) {
        listener();
      }
    });

    await waitFor(() => {
      const unmaxBtn = screen.getByRole("button", { name: "Maximize window" });
      expect(unmaxBtn).toHaveAttribute("title", "Maximize");
      expect(
        unmaxBtn.querySelector('[data-window-maximize-state="maximize"]'),
      ).toBeInTheDocument();
    });
  });

  it("renders the Restore icon immediately when the window starts maximized", async () => {
    mockWindowState.maximized = true;
    render(<TitleBar />);

    await waitFor(() => {
      const restoreBtn = screen.getByRole("button", { name: "Restore window" });
      expect(restoreBtn).toHaveAttribute("title", "Restore");
      expect(
        restoreBtn.querySelector('[data-window-maximize-state="restore"]'),
      ).toBeInTheDocument();
    });
  });

  it("renders compact Live Voice toggle button with live state indicators", async () => {
    const user = userEvent.setup();
    const onToggleVoiceLive = vi.fn();

    const { rerender } = render(
      <TitleBar
        voiceLiveState="idle"
        onToggleVoiceLive={onToggleVoiceLive}
      />,
    );

    const btn = screen.getByRole("button", { name: "Toggle Live Voice" });
    expect(btn).toHaveAttribute("aria-pressed", "false");
    expect(btn).toHaveAttribute("data-voice-live-state", "idle");
    expect(btn).not.toHaveAttribute("data-tauri-drag-region");

    await user.click(btn);
    expect(onToggleVoiceLive).toHaveBeenCalledTimes(1);

    rerender(
      <TitleBar
        voiceLiveState="listening"
        voiceLiveMuted={false}
        onToggleVoiceLive={onToggleVoiceLive}
      />,
    );
    expect(btn).toHaveAttribute("aria-pressed", "true");
    expect(btn).toHaveAttribute("data-voice-live-state", "listening");

    rerender(
      <TitleBar
        voiceLiveState="speaking"
        onToggleVoiceLive={onToggleVoiceLive}
      />,
    );
    expect(btn).toHaveAttribute("aria-pressed", "true");
    expect(btn).toHaveTextContent("Speaking");

    rerender(
      <TitleBar
        voiceLiveState="sleeping"
        onToggleVoiceLive={onToggleVoiceLive}
      />,
    );
    expect(btn).toHaveAttribute("aria-pressed", "false");
    expect(btn).toHaveTextContent("Sleeping");
  });

  it("hides Live Voice toggle button in top bar when voiceLiveEnabled is false", () => {
    const onToggleVoiceLive = vi.fn();

    render(
      <TitleBar
        voiceLiveEnabled={false}
        voiceLiveState="idle"
        onToggleVoiceLive={onToggleVoiceLive}
      />,
    );

    expect(
      screen.queryByRole("button", { name: "Toggle Live Voice" }),
    ).not.toBeInTheDocument();
  });
});
