import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  BrowserHistoryProvider,
  type BrowserHistoryController,
} from "../hooks/useBrowserNavigationHistory";
import TitleBar from "./TitleBar";
import AppTooltipLayer from "./AppTooltipLayer";
import CaptainSwitcher from "./CaptainSwitcher";
import type { Session } from "../types";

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
    expect(sidebarBtn).not.toHaveAttribute("title");
    expect(screen.getByRole("tooltip")).toHaveTextContent("Show sidebar");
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

  it("renders an update pill that opens an update popover without starting the update", async () => {
    const user = userEvent.setup();
    const onInstallUpdate = vi.fn();
    const updateInfo = {
      version: "0.2.0",
      currentVersion: "0.1.1",
      notes: "Highlights:\n- Faster startup\n- Fixed sync bug",
      install: vi.fn(),
    };

    render(
      <TitleBar
        availableUpdate={updateInfo}
        onInstallUpdate={onInstallUpdate}
      />,
    );

    const updateBtn = screen.getByRole("button", { name: "Update v0.2.0" });
    expect(updateBtn).toHaveTextContent("Update v0.2.0");
    expect(updateBtn).toHaveAttribute("aria-haspopup", "dialog");
    expect(updateBtn).toHaveAttribute("aria-expanded", "false");
    expect(updateBtn).toHaveAttribute(
      "title",
      "Helix v0.2.0 is available, click to update and restart",
    );
    expect(
      screen.queryByRole("dialog", { name: "Update available" }),
    ).not.toBeInTheDocument();

    await user.click(updateBtn);
    expect(onInstallUpdate).not.toHaveBeenCalled();
    expect(updateBtn).toHaveAttribute("aria-expanded", "true");
    expect(updateBtn).toHaveAttribute("aria-controls", "titlebar-update-popover");

    const popover = screen.getByRole("dialog", { name: "Update available" });
    expect(popover).toHaveAttribute("id", "titlebar-update-popover");
    expect(popover).toHaveAttribute("tabindex", "-1");
    expect(popover).toHaveFocus();
    expect(
      within(popover).getByText("Helix v0.2.0 is available"),
    ).toBeInTheDocument();
    expect(
      within(popover).queryByText("Release notes"),
    ).not.toBeInTheDocument();
    expect(
      within(popover).queryByTestId("titlebar-update-release-notes"),
    ).not.toBeInTheDocument();
    expect(
      within(popover).queryByText(/Highlights:/),
    ).not.toBeInTheDocument();
    expect(
      within(popover).getByRole("button", { name: "Update & Restart" }),
    ).toBeInTheDocument();
  });

  it("runs the existing update flow only from the popover's Update & Restart button", async () => {
    const user = userEvent.setup();
    const onInstallUpdate = vi.fn();
    const updateInfo = {
      version: "0.2.0",
      currentVersion: "0.1.1",
      notes: "Bug fixes",
      install: vi.fn(),
    };

    render(
      <TitleBar
        availableUpdate={updateInfo}
        onInstallUpdate={onInstallUpdate}
      />,
    );

    await user.click(screen.getByTestId("titlebar-update-pill"));
    expect(onInstallUpdate).not.toHaveBeenCalled();
    const popover = screen.getByRole("dialog", { name: "Update available" });
    await user.click(
      within(popover).getByRole("button", { name: "Update & Restart" }),
    );
    expect(onInstallUpdate).toHaveBeenCalledTimes(1);
    expect(
      screen.queryByRole("dialog", { name: "Update available" }),
    ).not.toBeInTheDocument();
  });

  it("closes the update popover via close button, Escape with focus restore, and outside click", async () => {
    const user = userEvent.setup();
    const updateInfo = {
      version: "0.2.0",
      currentVersion: "0.1.1",
      notes: "Bug fixes",
      install: vi.fn(),
    };

    render(
      <TitleBar
        availableUpdate={updateInfo}
        onInstallUpdate={vi.fn()}
      />,
    );

    const pill = screen.getByTestId("titlebar-update-pill");
    await user.click(pill);
    expect(screen.getByRole("dialog", { name: "Update available" })).toBeInTheDocument();
    await user.click(
      screen.getByRole("button", { name: "Close update details" }),
    );
    expect(
      screen.queryByRole("dialog", { name: "Update available" }),
    ).not.toBeInTheDocument();
    expect(pill).toHaveFocus();

    await user.click(pill);
    expect(screen.getByRole("dialog", { name: "Update available" })).toBeInTheDocument();
    await user.keyboard("{Escape}");
    expect(
      screen.queryByRole("dialog", { name: "Update available" }),
    ).not.toBeInTheDocument();
    expect(pill).toHaveFocus();

    await user.click(pill);
    expect(screen.getByRole("dialog", { name: "Update available" })).toBeInTheDocument();
    fireEvent.mouseDown(document.body);
    await waitFor(() => {
      expect(
        screen.queryByRole("dialog", { name: "Update available" }),
      ).not.toBeInTheDocument();
    });
  });

  it("shows install progress, stage labels, and retry details on the pill and popover", async () => {
    const user = userEvent.setup();
    const onInstallUpdate = vi.fn();
    const updateInfo = {
      version: "0.2.0",
      currentVersion: "0.1.1",
      notes: "Bug fixes",
      install: vi.fn(),
    };

    const { rerender } = render(
      <TitleBar
        availableUpdate={updateInfo}
        isInstallingUpdate={true}
        updateProgress={45}
        onInstallUpdate={onInstallUpdate}
      />,
    );
    const progressBtn = screen.getByRole("button", {
      name: "Updating… 45%",
    });
    expect(progressBtn).toBeDisabled();
    expect(progressBtn).toHaveTextContent("Updating… 45%");

    rerender(
      <TitleBar
        availableUpdate={updateInfo}
        isInstallingUpdate={true}
        updateProgress={100}
        updateStage="restarting"
        onInstallUpdate={onInstallUpdate}
      />,
    );
    const restartingBtn = screen.getByRole("button", {
      name: "Restarting…",
    });
    expect(restartingBtn).toBeDisabled();
    expect(restartingBtn).toHaveTextContent("Restarting…");
    expect(restartingBtn).toHaveAttribute("title", "Restarting Helix…");

    rerender(
      <TitleBar
        availableUpdate={updateInfo}
        updateError="network timeout"
        onInstallUpdate={onInstallUpdate}
      />,
    );
    const retryBtn = screen.getByRole("button", { name: "Update v0.2.0" });
    expect(retryBtn).toBeEnabled();
    expect(retryBtn).toHaveTextContent("Update v0.2.0");
    expect(retryBtn).toHaveAttribute(
      "title",
      "Helix v0.2.0 update failed: network timeout — click to view details and retry",
    );

    await user.click(retryBtn);
    const popover = screen.getByRole("dialog", { name: "Update available" });
    expect(within(popover).getByRole("alert")).toHaveTextContent(
      "network timeout",
    );
    await user.click(
      within(popover).getByRole("button", { name: "Update & Restart" }),
    );
    expect(onInstallUpdate).toHaveBeenCalledTimes(1);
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

  it("uses compact h-10 mobile bar with icon-only search button on small screens and full search bar on md+", () => {
    render(
      <TitleBar
        onToggleSidebar={vi.fn()}
        onOpenCommandPalette={vi.fn()}
      />,
    );

    const bar = screen.getByTestId("title-bar");
    expect(bar.className).toContain("h-11");
    expect(bar.className).toContain("md:h-10");

    const toggleBtn = screen.getByRole("button", { name: "Toggle sidebar" });
    expect(toggleBtn.className).toContain("h-10");
    expect(toggleBtn.className).toContain("w-10");
    expect(toggleBtn.className).toContain("md:h-7");

    const paletteBtn = screen.getByRole("button", { name: "Command palette" });
    expect(paletteBtn.className).toContain("h-10");
    expect(paletteBtn.className).toContain("w-10");
    expect(paletteBtn.className).toContain("md:w-[280px]");
    expect(paletteBtn).toHaveTextContent("Search projects, chats, or commands…");
    const labelSpan = screen.getByText("Search projects, chats, or commands…");
    expect(labelSpan.className).toContain("hidden");
    expect(labelSpan.className).toContain("md:inline");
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
    expect(btn).not.toHaveAttribute("title");
    expect(screen.getByRole("tooltip")).toHaveTextContent("Show sidebar");
    expect(
      btn.querySelector('[data-sidebar-icon-state="closed"]'),
    ).toBeInTheDocument();

    rerender(<TitleBar sidebarOpen={true} onToggleSidebar={vi.fn()} />);
    expect(btn).toHaveAttribute("aria-pressed", "true");
    expect(btn).not.toHaveAttribute("title");
    expect(screen.getByRole("tooltip")).toHaveTextContent("Hide sidebar");
    expect(
      btn.querySelector('[data-sidebar-icon-state="open"]'),
    ).toBeInTheDocument();
  });

  it("shows a single sidebar tooltip without AppTooltipLayer duplicating it", () => {
    vi.useFakeTimers();
    try {
      render(
        <>
          <TitleBar sidebarOpen={false} onToggleSidebar={vi.fn()} />
          <AppTooltipLayer />
        </>,
      );

      const btn = screen.getByRole("button", { name: "Toggle sidebar" });
      expect(btn).not.toHaveAttribute("title");
      expect(screen.getAllByRole("tooltip")).toHaveLength(1);
      expect(screen.getByRole("tooltip")).toHaveTextContent("Show sidebar");

      fireEvent.mouseEnter(btn);
      fireEvent.mouseOver(btn);
      act(() => {
        vi.advanceTimersByTime(200);
      });

      const tooltips = screen.getAllByRole("tooltip");
      expect(tooltips).toHaveLength(1);
      expect(tooltips[0]).toHaveTextContent("Show sidebar");
    } finally {
      vi.useRealTimers();
    }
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

  it("opens the Usage report from the Helix menu and closes the menu", async () => {
    const user = userEvent.setup();
    const onOpenUsageReport = vi.fn();

    render(<TitleBar onOpenUsageReport={onOpenUsageReport} />);

    await user.click(screen.getByRole("button", { name: "Helix menu" }));
    const menu = screen.getByRole("menu", { name: "Helix menu" });
    const usageItem = within(menu).getByRole("menuitem", { name: "Usage" });
    expect(usageItem.querySelector("svg")).toBeInTheDocument();

    await user.click(usageItem);
    expect(onOpenUsageReport).toHaveBeenCalledTimes(1);
    expect(
      screen.queryByRole("menu", { name: "Helix menu" }),
    ).not.toBeInTheDocument();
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

  it("renders Simple | Advanced segmented toggle and hides sidebar/tile controls in Simple Mode", async () => {
    const user = userEvent.setup();
    const onChangeUiMode = vi.fn();
    const onToggleSidebar = vi.fn();
    const onChangeLayoutMode = vi.fn();

    const { rerender } = render(
      <TitleBar
        uiMode="advanced"
        onChangeUiMode={onChangeUiMode}
        layoutMode="single"
        onChangeLayoutMode={onChangeLayoutMode}
        onToggleSidebar={onToggleSidebar}
      />,
    );

    expect(screen.getByTestId("ui-mode-toggle")).toBeInTheDocument();
    expect(screen.getByTestId("ui-mode-advanced")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.getByTestId("ui-mode-simple")).toHaveAttribute(
      "aria-pressed",
      "false",
    );
    expect(
      screen.getByRole("button", { name: "Toggle sidebar" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Split view" }),
    ).toBeInTheDocument();

    await user.click(screen.getByTestId("ui-mode-simple"));
    expect(onChangeUiMode).toHaveBeenCalledWith("simple");

    rerender(
      <TitleBar
        uiMode="simple"
        onChangeUiMode={onChangeUiMode}
        layoutMode="single"
        onChangeLayoutMode={onChangeLayoutMode}
        onToggleSidebar={onToggleSidebar}
      />,
    );

    expect(screen.getByTestId("ui-mode-simple")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.getByTestId("ui-mode-advanced")).toHaveAttribute(
      "aria-pressed",
      "false",
    );
    expect(
      screen.queryByRole("button", { name: "Toggle sidebar" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Split view" }),
    ).not.toBeInTheDocument();

    await user.click(screen.getByTestId("ui-mode-advanced"));
    expect(onChangeUiMode).toHaveBeenCalledWith("advanced");
  });

  it("renders a compact mobile mode switcher alongside the desktop segmented pill and toggles modes", async () => {
    const user = userEvent.setup();
    mockIsTauri.value = false;
    const onChangeUiMode = vi.fn();

    const { rerender } = render(
      <TitleBar
        uiMode="advanced"
        onChangeUiMode={onChangeUiMode}
        onToggleSidebar={vi.fn()}
        onOpenCommandPalette={vi.fn()}
        canInstallPwa
        onInstallPwa={vi.fn()}
      />,
    );

    const mobileToggle = screen.getByTestId("ui-mode-toggle-mobile");
    const desktopToggle = screen.getByTestId("ui-mode-toggle");

    // Mobile button is shown on < sm while desktop segmented pill is shown on sm+
    expect(mobileToggle.className).toContain("sm:hidden");
    expect(mobileToggle.className).toContain("h-10");
    expect(desktopToggle.className).toContain("hidden");
    expect(desktopToggle.className).toContain("sm:inline-flex");

    expect(mobileToggle).toHaveTextContent("Advanced");
    expect(mobileToggle).toHaveAttribute(
      "aria-label",
      "Advanced Mode — switch to Simple Mode",
    );
    expect(mobileToggle).toHaveAttribute("aria-pressed", "false");

    await user.click(mobileToggle);
    expect(onChangeUiMode).toHaveBeenCalledWith("simple");

    rerender(
      <TitleBar
        uiMode="simple"
        onChangeUiMode={onChangeUiMode}
        onToggleSidebar={vi.fn()}
        onOpenCommandPalette={vi.fn()}
        canInstallPwa
        onInstallPwa={vi.fn()}
      />,
    );

    const updatedMobileToggle = screen.getByTestId("ui-mode-toggle-mobile");
    expect(updatedMobileToggle).toHaveTextContent("Simple");
    expect(updatedMobileToggle).toHaveAttribute(
      "aria-label",
      "Simple Mode — switch to Advanced Mode",
    );
    expect(updatedMobileToggle).toHaveAttribute("aria-pressed", "true");

    await user.click(updatedMobileToggle);
    expect(onChangeUiMode).toHaveBeenCalledWith("advanced");
  });

  it("collapses install and update badge labels on mobile viewports to prevent overflow", () => {
    mockIsTauri.value = false;
    const updateInfo = {
      version: "0.2.0",
      currentVersion: "0.1.1",
      install: vi.fn(),
    };

    render(
      <TitleBar
        uiMode="advanced"
        onChangeUiMode={vi.fn()}
        onToggleSidebar={vi.fn()}
        onOpenCommandPalette={vi.fn()}
        canInstallPwa
        onInstallPwa={vi.fn()}
        availableUpdate={updateInfo}
        onInstallUpdate={vi.fn()}
      />,
    );

    const installBtn = screen.getByRole("button", { name: "Install Helix app" });
    expect(installBtn.className).toContain("w-10");
    expect(installBtn.className).toContain("sm:w-auto");
    expect(installBtn.querySelector("span")?.className).toContain("hidden");
    expect(installBtn.querySelector("span")?.className).toContain("sm:inline");

    const updateBtn = screen.getByRole("button", {
      name: "Update v0.2.0",
    });
    const updateLabelSpan = Array.from(updateBtn.querySelectorAll("span")).find(
      (el) => el.textContent?.includes("Update v0.2.0"),
    );
    expect(updateLabelSpan?.className).toContain("hidden");
    expect(updateLabelSpan?.className).toContain("sm:inline");
  });

  it("uses a balanced 3-column desktop grid to true-center the Search bar while keeping mobile flex layout", () => {
    render(
      <TitleBar
        uiMode="simple"
        onChangeUiMode={vi.fn()}
        onOpenCommandPalette={vi.fn()}
      />,
    );

    const root = screen.getByTestId("title-bar");
    // Mobile flex layout preserved below md
    expect(root.className).toContain("flex");
    expect(root.className).toContain("items-center");
    expect(root.className).toContain("justify-between");
    // Desktop 3-column grid locks the Search bar to the exact horizontal center
    expect(root.className).toContain("md:grid");
    expect(root.className).toContain("md:grid-cols-[1fr_auto_1fr]");

    const columns = Array.from(root.children) as HTMLElement[];
    expect(columns).toHaveLength(3);
    expect(columns[0].className).toContain("md:justify-self-start");
    expect(columns[1].className).toContain("md:justify-self-center");
    expect(columns[1].className).toContain("md:flex-none");
    expect(columns[2].className).toContain("md:justify-self-end");

    const paletteBtn = screen.getByRole("button", { name: "Command palette" });
    expect(columns[1]).toContainElement(paletteBtn);
    expect(paletteBtn.className).toContain("w-10");
    expect(paletteBtn.className).toContain("md:w-[280px]");
    expect(paletteBtn.className).toContain("lg:w-[380px]");
    expect(paletteBtn.className).toContain("xl:w-[420px]");
  });

  it("renders a single unified AppTooltipLayer tooltip on the Search bar without doubled native titles", async () => {
    const user = userEvent.setup();
    render(
      <>
        <TitleBar onOpenCommandPalette={vi.fn()} />
        <AppTooltipLayer />
      </>,
    );

    const paletteBtn = screen.getByRole("button", { name: "Command palette" });
    expect(paletteBtn).toHaveAttribute("title");

    await user.hover(paletteBtn);

    await waitFor(() => {
      const tooltips = screen.getAllByRole("tooltip");
      expect(tooltips).toHaveLength(1);
      expect(tooltips[0].textContent).toContain(
        "Search projects, chats, or commands",
      );
    });
    // Native title is stashed while AppTooltipLayer displays its tooltip
    expect(paletteBtn).not.toHaveAttribute("title");
  });

  it("renders a mobile-only current-tab trigger in Advanced Mode with clamped count and hides it in Simple Mode", async () => {
    const user = userEvent.setup();
    const onOpenMobileTabSwitcher = vi.fn();

    const { rerender } = render(
      <TitleBar
        uiMode="advanced"
        mobileActiveTabLabel="Workspace Captain"
        mobileOpenTabCount={4}
        onOpenMobileTabSwitcher={onOpenMobileTabSwitcher}
        onToggleSidebar={vi.fn()}
        onOpenCommandPalette={vi.fn()}
      />,
    );

    const trigger = screen.getByTestId("mobile-current-tab-trigger");
    expect(trigger.className).toContain("md:hidden");
    expect(trigger.className).toContain("h-11");
    expect(trigger.className).toContain("px-1.5");
    expect(trigger.className).toContain("gap-1 ");
    expect(trigger).toHaveTextContent("Workspace Captain");
    expect(screen.getByTestId("mobile-current-tab-count")).toHaveTextContent(
      "4",
    );

    await user.click(trigger);
    expect(onOpenMobileTabSwitcher).toHaveBeenCalledTimes(1);

    // Clamps count > 99 to 99+
    rerender(
      <TitleBar
        uiMode="advanced"
        mobileActiveTabLabel="Workspace Captain"
        mobileOpenTabCount={125}
        onOpenMobileTabSwitcher={onOpenMobileTabSwitcher}
        onToggleSidebar={vi.fn()}
        onOpenCommandPalette={vi.fn()}
      />,
    );
    expect(screen.getByTestId("mobile-current-tab-count")).toHaveTextContent(
      "99+",
    );

    // Hidden in Simple Mode
    rerender(
      <TitleBar
        uiMode="simple"
        mobileActiveTabLabel="Workspace Captain"
        mobileOpenTabCount={4}
        onOpenMobileTabSwitcher={onOpenMobileTabSwitcher}
        onToggleSidebar={vi.fn()}
        onOpenCommandPalette={vi.fn()}
      />,
    );
    expect(
      screen.queryByTestId("mobile-current-tab-trigger"),
    ).not.toBeInTheDocument();
  });

  it("portals the Helix app menu to document.body at z-[49] above session overlays and below modals, with Escape, outside-click, focusin, and history-back dismissal", async () => {
    const user = userEvent.setup();
    const onOpenSettings = vi.fn();
    const parentKeydownSpy = vi.fn();
    window.addEventListener("keydown", parentKeydownSpy);

    const registeredOverlays = new Map<string, () => void>();
    const historyController: BrowserHistoryController = {
      registerOverlay: vi.fn((id: string, onClose: () => void) => {
        registeredOverlays.set(id, onClose);
      }),
      updateOverlayCloseHandler: vi.fn((id: string, onClose: () => void) => {
        registeredOverlays.set(id, onClose);
      }),
      unregisterOverlay: vi.fn((id: string) => {
        registeredOverlays.delete(id);
      }),
      getActiveOverlayIds: () => Array.from(registeredOverlays.keys()),
      isApplyingPopState: () => false,
    };

    try {
      render(
        <BrowserHistoryProvider value={historyController}>
          <TitleBar
            uiMode="simple"
            onOpenSettings={onOpenSettings}
            onNewQuickChat={vi.fn()}
          />
          <div role="dialog" aria-label="External modal" className="fixed inset-0 z-50">
            <input aria-label="Modal input" />
          </div>
        </BrowserHistoryProvider>,
      );

      const titleBar = screen.getByTestId("title-bar");
      const logoMenuBtn = screen.getByRole("button", { name: "Helix menu" });
      vi.spyOn(logoMenuBtn, "getBoundingClientRect").mockReturnValue({
        top: 2,
        bottom: 42,
        left: 6,
        right: 46,
        width: 40,
        height: 40,
        x: 6,
        y: 2,
        toJSON: () => ({}),
      });

      await user.click(logoMenuBtn);
      const menu = screen.getByTestId("helix-app-menu");
      expect(menu).toHaveAttribute("role", "menu");
      // Must escape TitleBar's sticky z-40 stacking context into document.body
      // at z-[49]: strictly above z-[48] drawers and strictly below z-50+ modals
      expect(titleBar.contains(menu)).toBe(false);
      expect(menu.parentElement).toBe(document.body);
      expect(menu.className).toContain("fixed");
      expect(menu.className).toContain("z-[49]");
      expect(menu.style.position).toBe("fixed");
      expect(menu.style.top).toBe("48px");
      expect(menu.style.left).toBe("6px");
      expect(historyController.registerOverlay).toHaveBeenCalledWith(
        "titlebar:helix-menu",
        expect.any(Function),
      );

      // Mobile/browser Back closes the Helix menu via useHistoryOverlay
      act(() => {
        registeredOverlays.get("titlebar:helix-menu")?.();
      });
      expect(screen.queryByTestId("helix-app-menu")).not.toBeInTheDocument();

      // Reopen and verify Escape closes the menu without leaking to underlying bubble listeners
      await user.click(logoMenuBtn);
      expect(screen.getByTestId("helix-app-menu")).toBeInTheDocument();
      await user.keyboard("{Escape}");
      expect(screen.queryByTestId("helix-app-menu")).not.toBeInTheDocument();
      expect(document.activeElement).toBe(logoMenuBtn);
      expect(parentKeydownSpy).not.toHaveBeenCalled();

      // Moving focus into an external modal/element immediately dismisses the menu
      // so subsequent Escape reaches the external modal rather than being hijacked
      await user.click(logoMenuBtn);
      expect(screen.getByTestId("helix-app-menu")).toBeInTheDocument();
      const modalInput = screen.getByLabelText("Modal input");
      act(() => {
        modalInput.focus();
      });
      expect(screen.queryByTestId("helix-app-menu")).not.toBeInTheDocument();
      fireEvent.keyDown(modalInput, { key: "Escape" });
      expect(parentKeydownSpy).toHaveBeenCalledTimes(1);

      // Clicking outside dismisses the portaled menu
      await user.click(logoMenuBtn);
      expect(screen.getByTestId("helix-app-menu")).toBeInTheDocument();
      await user.click(document.body);
      expect(screen.queryByTestId("helix-app-menu")).not.toBeInTheDocument();

      // Clicking an item inside the portaled menu triggers the action and closes
      await user.click(logoMenuBtn);
      await user.click(screen.getByRole("menuitem", { name: /Settings/i }));
      expect(onOpenSettings).toHaveBeenCalledTimes(1);
      expect(screen.queryByTestId("helix-app-menu")).not.toBeInTheDocument();
    } finally {
      window.removeEventListener("keydown", parentKeydownSpy);
    }
  });

  it("hides keyboard shortcut glyphs in the Helix app menu on mobile/touch viewports", async () => {
    const user = userEvent.setup();
    render(
      <TitleBar
        uiMode="simple"
        onOpenSettings={vi.fn()}
        onNewQuickChat={vi.fn()}
      />,
    );

    const logoMenuBtn = screen.getByRole("button", { name: "Helix menu" });
    vi.spyOn(logoMenuBtn, "getBoundingClientRect").mockReturnValue({
      top: 2,
      bottom: 42,
      left: 6,
      right: 46,
      width: 40,
      height: 40,
      x: 6,
      y: 2,
      toJSON: () => ({}),
    });

    await user.click(logoMenuBtn);
    const menu = screen.getByTestId("helix-app-menu");

    for (const itemName of [/New Quick Chat/i, /^Settings/i]) {
      const item = within(menu).getByRole("menuitem", { name: itemName });
      const hint = item.querySelector("span.font-mono");
      expect(hint).not.toBeNull();
      // Responsive hiding keeps Ctrl glyphs desktop-only (hidden below md).
      expect(hint?.className).toContain("hidden");
      expect(hint?.className).toContain("md:inline");
    }
  });

  it("renders a Simple Mode Captain switcher slot inside the title bar without removing the command palette trigger", () => {
    const onOpenCommandPalette = vi.fn();
    render(
      <TitleBar
        uiMode="simple"
        onOpenCommandPalette={onOpenCommandPalette}
        simpleCaptainSwitcher={
          <button type="button" data-testid="captain-slot-trigger">
            Workspace Captain
          </button>
        }
      />,
    );

    const titleBar = screen.getByTestId("title-bar");
    const slot = screen.getByTestId("titlebar-simple-captain");
    expect(titleBar.contains(slot)).toBe(true);
    expect(within(slot).getByTestId("captain-slot-trigger")).toHaveTextContent(
      "Workspace Captain",
    );
    expect(
      screen.getByRole("button", { name: "Command palette" }),
    ).toBeInTheDocument();
  });

  it("omits the title bar Captain slot when no switcher is provided", () => {
    render(<TitleBar uiMode="simple" onOpenCommandPalette={vi.fn()} />);
    expect(screen.queryByTestId("titlebar-simple-captain")).toBeNull();
  });

  it("shows the unread status dot for the top variant Captain switcher in the title bar slot", () => {
    const captains: Session[] = [
      {
        id: "cap-a",
        project_id: null,
        title: "Workspace Captain",
        agent_connection_id: null,
        acp_session_id: null,
        session_kind: "captain",
        created_at: "2026-12-25T00:00:00Z",
        updated_at: "2026-12-25T13:45:00Z",
      },
      {
        id: "cap-b",
        project_id: null,
        title: "Workspace Captain 2",
        agent_connection_id: null,
        acp_session_id: null,
        session_kind: "captain",
        created_at: "2026-12-25T00:00:00Z",
        updated_at: "2026-12-25T10:00:00Z",
      },
    ];

    render(
      <TitleBar
        uiMode="simple"
        onOpenCommandPalette={vi.fn()}
        simpleCaptainSwitcher={
          <CaptainSwitcher
            variant="top"
            captainSessions={captains}
            activeCaptainSessionId="cap-a"
            projects={[]}
            unreadCaptainSessions={{ "cap-b": "milestone" }}
            onSelectCaptainSession={vi.fn()}
            onNewCaptainSession={vi.fn()}
          />
        }
      />,
    );

    const slot = screen.getByTestId("titlebar-simple-captain");
    const trigger = within(slot).getByTestId("simple-captain-switcher");
    expect(trigger).toHaveAttribute("data-captain-variant", "top");
    const dot = within(trigger).getByTestId(
      "simple-captain-switcher-unread-dot",
    );
    expect(dot).toHaveAttribute("data-unread-kind", "milestone");
    expect(dot.className).toContain("bg-emerald-500");
  });
});
