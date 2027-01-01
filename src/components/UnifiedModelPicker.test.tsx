import { describe, expect, it, vi, beforeEach } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import UnifiedModelPicker from "./UnifiedModelPicker";
import type { AgentConnection, SessionConfigOption } from "../types";

const agents: AgentConnection[] = [
  {
    id: "ag-1",
    name: "Antigravity",
    transport: "stdio",
    config: "{}",
    is_default: true,
    default_config_options: "{}",
    created_at: "",
  },
  {
    id: "ag-2",
    name: "Claude Code",
    transport: "stdio",
    config: "{}",
    is_default: false,
    default_config_options: "{}",
    created_at: "",
  },
];

const configOptions: SessionConfigOption[] = [
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: "gemini-4-neon",
    options: [
      { value: "gemini-4-neon", name: "Gemini 4 Neon", group: "Google" },
      { value: "claude-opus-5-5", name: "Opus 5.5", group: "Anthropic" },
    ],
  },
  {
    id: "thought_level",
    name: "Reasoning",
    category: "thought_level",
    type: "select",
    currentValue: "medium",
    options: [
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
    ],
  },
  {
    id: "mode",
    name: "Mode",
    type: "select",
    currentValue: "ask",
    options: [
      { value: "ask", name: "Ask" },
      { value: "accept_edits", name: "Accept edits" },
    ],
  },
];

describe("UnifiedModelPicker", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it("displays active model and reasoning in compact trigger and opens multi-pane selector", () => {
    const onOpenChange = vi.fn();
    const onSelectAgent = vi.fn();
    const onChangeConfigOption = vi.fn();
    const onManageAgents = vi.fn();

    render(
      <UnifiedModelPicker
        agents={agents}
        selectedAgentId="ag-1"
        configOptions={configOptions}
        open={true}
        onOpenChange={onOpenChange}
        onSelectAgent={onSelectAgent}
        onChangeConfigOption={onChangeConfigOption}
        onManageAgents={onManageAgents}
      />,
    );

    const trigger = screen.getByRole("button", { name: "Model" });
    expect(trigger).toHaveTextContent("Gemini 4 Neon");
    expect(trigger).toHaveTextContent("Medium");
    expect(trigger).toHaveAttribute(
      "data-testid",
      "unified-model-picker-trigger",
    );
    expect(trigger.querySelector("svg.lucide-chevron-down")).toBeNull();

    // Left rail shows full agent names and switches agents
    expect(screen.getByText("Antigravity")).toBeInTheDocument();
    expect(screen.getByText("Claude Code")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Agent Claude Code" }));
    expect(onSelectAgent).toHaveBeenCalledWith("ag-2");

    // Middle pane search + group headers + model select
    expect(screen.getByText("Google")).toBeInTheDocument();
    expect(screen.getByText("Anthropic")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Search models"), {
      target: { value: "Opus" },
    });
    expect(
      screen.queryByRole("button", { name: "Gemini 4 Neon" }),
    ).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Opus 5.5" }));
    expect(onChangeConfigOption).toHaveBeenCalledWith("model", "claude-opus-5-5");

    // Right pane reasoning select
    fireEvent.click(screen.getByRole("button", { name: "High" }));
    expect(onChangeConfigOption).toHaveBeenCalledWith("thought_level", "high");

    // Footer extra mode option
    fireEvent.click(screen.getByRole("button", { name: "Accept edits" }));
    expect(onChangeConfigOption).toHaveBeenCalledWith("mode", "accept_edits");

    // Manage agents button
    fireEvent.click(screen.getByRole("button", { name: "Manage agents" }));
    expect(onManageAgents).toHaveBeenCalled();
  });

  it("supports starring models and filtering by favorites", () => {
    render(
      <UnifiedModelPicker
        agents={agents}
        selectedAgentId="ag-1"
        configOptions={configOptions}
        open={true}
        onOpenChange={vi.fn()}
        onSelectAgent={vi.fn()}
        onChangeConfigOption={vi.fn()}
        onManageAgents={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Star Opus 5.5" }));
    fireEvent.click(
      screen.getByRole("button", { name: "Filter favorite models" }),
    );
    expect(screen.getByRole("button", { name: "Opus 5.5" })).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Gemini 4 Neon" }),
    ).not.toBeInTheDocument();
  });

  it("closes on outside click and Escape key without closing on inside click", () => {
    const onOpenChange = vi.fn();
    render(
      <div>
        <button type="button">Outside target</button>
        <UnifiedModelPicker
          agents={agents}
          selectedAgentId="ag-1"
          configOptions={configOptions}
          open={true}
          onOpenChange={onOpenChange}
          onSelectAgent={vi.fn()}
          onChangeConfigOption={vi.fn()}
          onManageAgents={vi.fn()}
        />
      </div>,
    );

    // Clicking inside the dialog does not close it
    fireEvent.mouseDown(screen.getByLabelText("Search models"));
    expect(onOpenChange).not.toHaveBeenCalled();

    // Clicking outside closes it
    fireEvent.mouseDown(screen.getByRole("button", { name: "Outside target" }));
    expect(onOpenChange).toHaveBeenCalledWith(false);

    onOpenChange.mockClear();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("renders as a viewport-anchored mobile bottom sheet with close button and backdrop without auto-focusing search on phone screens", () => {
    const originalMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query === "(max-width: 767px)",
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));

    try {
      const onOpenChange = vi.fn();
      render(
        <UnifiedModelPicker
          agents={agents}
          selectedAgentId="ag-1"
          configOptions={configOptions}
          align="right"
          open={true}
          onOpenChange={onOpenChange}
          onSelectAgent={vi.fn()}
          onChangeConfigOption={vi.fn()}
          onManageAgents={vi.fn()}
        />,
      );

      const dialog = screen.getByRole("dialog", {
        name: "Agent and model selector",
      });
      expect(dialog.className).toContain("fixed");
      expect(dialog.className).toContain("inset-x-2");
      expect(dialog.className).toContain("bottom-2");
      expect(dialog.className).toContain("z-[70]");
      expect(dialog.parentElement).toBe(document.body);

      // Avoid popping up virtual keyboard on mobile open
      const searchInput = screen.getByLabelText("Search models");
      expect(document.activeElement).not.toBe(searchInput);

      // Mobile close button dismisses picker
      fireEvent.click(
        screen.getByRole("button", { name: "Close model selector" }),
      );
      expect(onOpenChange).toHaveBeenCalledWith(false);

      // Mobile backdrop tap dismisses picker
      onOpenChange.mockClear();
      fireEvent.click(screen.getByTestId("model-picker-backdrop"));
      expect(onOpenChange).toHaveBeenCalledWith(false);
    } finally {
      window.matchMedia = originalMatchMedia;
    }
  });

  it("auto-focuses search input on desktop viewports when opened", () => {
    const originalMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));

    try {
      render(
        <UnifiedModelPicker
          agents={agents}
          selectedAgentId="ag-1"
          configOptions={configOptions}
          open={true}
          onOpenChange={vi.fn()}
          onSelectAgent={vi.fn()}
          onChangeConfigOption={vi.fn()}
          onManageAgents={vi.fn()}
        />,
      );

      expect(document.activeElement).toBe(
        screen.getByLabelText("Search models"),
      );
    } finally {
      window.matchMedia = originalMatchMedia;
    }
  });

  it("keeps normal model click instant and supports opt-in handoff via secondary button and Shift+click", () => {
    const onOpenChange = vi.fn();
    const onChangeConfigOption = vi.fn();
    const onSwitchModelWithHandoff = vi.fn();

    render(
      <UnifiedModelPicker
        agents={agents}
        selectedAgentId="ag-1"
        configOptions={configOptions}
        open={true}
        onOpenChange={onOpenChange}
        onSelectAgent={vi.fn()}
        onChangeConfigOption={onChangeConfigOption}
        onSwitchModelWithHandoff={onSwitchModelWithHandoff}
        onManageAgents={vi.fn()}
      />,
    );

    // Active model does not show handoff button
    expect(
      screen.queryByRole("button", {
        name: "Switch to Gemini 4 Neon with handoff",
      }),
    ).not.toBeInTheDocument();

    // Normal click stays instant in-place
    fireEvent.click(screen.getByRole("button", { name: "Opus 5.5" }));
    expect(onChangeConfigOption).toHaveBeenCalledWith(
      "model",
      "claude-opus-5-5",
    );
    expect(onSwitchModelWithHandoff).not.toHaveBeenCalled();

    // Shift+click triggers opt-in handoff and closes picker
    onChangeConfigOption.mockClear();
    onOpenChange.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Opus 5.5" }), {
      shiftKey: true,
    });
    expect(onChangeConfigOption).not.toHaveBeenCalled();
    expect(onSwitchModelWithHandoff).toHaveBeenCalledWith(
      "model",
      "claude-opus-5-5",
      "Opus 5.5",
    );
    expect(onOpenChange).toHaveBeenCalledWith(false);

    // Secondary handoff action button triggers opt-in handoff and closes picker
    onSwitchModelWithHandoff.mockClear();
    onOpenChange.mockClear();
    fireEvent.click(
      screen.getByRole("button", { name: "Switch to Opus 5.5 with handoff" }),
    );
    expect(onSwitchModelWithHandoff).toHaveBeenCalledWith(
      "model",
      "claude-opus-5-5",
      "Opus 5.5",
    );
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("switches to remote worker probed agents and models with a Worker default fallback", () => {
    const onSelectAgent = vi.fn();
    const onChangeConfigOption = vi.fn();
    const remoteAgents = [
      {
        id: "rem-claude",
        name: "Remote Claude",
        transport: "stdio",
        isDefault: true,
      },
      {
        id: "rem-codex",
        name: "Remote Codex",
        transport: "stdio",
        isDefault: false,
      },
    ];

    const { container, rerender } = render(
      <UnifiedModelPicker
        agents={agents}
        selectedAgentId=""
        configOptions={[]}
        workerNodeName="Build Linux"
        remoteAgents={remoteAgents}
        open={true}
        onOpenChange={vi.fn()}
        onSelectAgent={onSelectAgent}
        onChangeConfigOption={onChangeConfigOption}
        onManageAgents={vi.fn()}
      />,
    );

    expect(container.querySelectorAll("select")).toHaveLength(0);

    // Trigger shows "Worker default" fallback instead of "Local only"
    const trigger = screen.getByRole("button", { name: "Select agent" });
    expect(trigger).toHaveTextContent("Worker default");
    expect(screen.queryByRole("button", { name: "Local only" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Worker default" })).toBeInTheDocument();

    // Probed remote agents appear in the left rail (not local agents)
    expect(screen.queryByRole("button", { name: "Agent Antigravity" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Agent Remote Claude" }));
    expect(onSelectAgent).toHaveBeenCalledWith("rem-claude");

    // Once a remote agent is selected with probed models, models are selectable
    rerender(
      <UnifiedModelPicker
        agents={agents}
        selectedAgentId="rem-claude"
        configOptions={configOptions}
        workerNodeName="Build Linux"
        remoteAgents={remoteAgents}
        open={true}
        onOpenChange={vi.fn()}
        onSelectAgent={onSelectAgent}
        onChangeConfigOption={onChangeConfigOption}
        onManageAgents={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Opus 5.5" }));
    expect(onChangeConfigOption).toHaveBeenCalledWith("model", "claude-opus-5-5");

    // Can fall back to Worker default
    fireEvent.click(screen.getByRole("button", { name: "Worker default" }));
    expect(onSelectAgent).toHaveBeenCalledWith("");
  });

  it("shows a remote worker probe error with retry and re-select affordance", () => {
    const onSelectAgent = vi.fn();
    const onRetryRemoteProbe = vi.fn();
    const remoteAgents = [
      {
        id: "rem-claude",
        name: "Remote Claude",
        transport: "stdio",
        isDefault: true,
      },
    ];

    render(
      <UnifiedModelPicker
        agents={agents}
        selectedAgentId="rem-claude"
        configOptions={[]}
        workerNodeName="Build Linux"
        remoteAgents={remoteAgents}
        remoteProbeError="Couldn't load models from Build Linux. Try again"
        remoteProbeRetryLabel="Retry"
        onRetryRemoteProbe={onRetryRemoteProbe}
        open={true}
        onOpenChange={vi.fn()}
        onSelectAgent={onSelectAgent}
        onChangeConfigOption={vi.fn()}
        onManageAgents={vi.fn()}
      />,
    );

    const error = screen.getByTestId("remote-model-probe-error");
    expect(error).toHaveTextContent(
      "Couldn't load models from Build Linux. Try again",
    );
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(onRetryRemoteProbe).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Agent Remote Claude" }));
    expect(onSelectAgent).toHaveBeenCalledWith("rem-claude");
  });

  it("renders embedded mode with non-collapsing mobile layout and horizontally scrollable agent strip", () => {
    const onOpenChange = vi.fn();
    const onChangeConfigOption = vi.fn();

    render(
      <UnifiedModelPicker
        embedded={true}
        agents={agents}
        selectedAgentId="ag-1"
        configOptions={configOptions}
        open={true}
        onOpenChange={onOpenChange}
        onSelectAgent={vi.fn()}
        onChangeConfigOption={onChangeConfigOption}
        onManageAgents={vi.fn()}
      />,
    );

    const embeddedRoot = screen.getByTestId("unified-model-picker-embedded");
    const agentStrip = screen.getByTestId("model-picker-agent-strip");
    const modelsPane = screen.getByTestId("model-picker-models-pane");
    const modelsList = screen.getByTestId("model-picker-models-list");

    expect(embeddedRoot.className).toContain("shrink-0");
    expect(embeddedRoot.className).not.toContain("overflow-hidden");
    expect(agentStrip.className).toContain("flex-nowrap");
    expect(agentStrip.className).toContain("overflow-x-auto");
    expect(agentStrip.className).toContain("sm:flex-wrap");
    expect(modelsPane.className).toContain("shrink-0");
    expect(modelsPane.className).toContain("min-h-[220px]");
    expect(modelsList.className).toContain("min-h-[168px]");

    // Selecting model & reasoning in embedded mode does not close the host dialog
    fireEvent.click(screen.getByRole("button", { name: "Opus 5.5" }));
    fireEvent.click(screen.getByRole("button", { name: "High" }));
    expect(onChangeConfigOption).toHaveBeenCalledWith("model", "claude-opus-5-5");
    expect(onChangeConfigOption).toHaveBeenCalledWith("thought_level", "high");
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it("clamps the right-aligned desktop popover inside the viewport at 1280 and keeps the mobile sheet layout at 390", () => {
    const originalMatchMedia = window.matchMedia;
    const originalInnerWidth = window.innerWidth;
    const originalInnerHeight = window.innerHeight;
    const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect");

    const mockMatchMedia = (mobile: boolean) => {
      window.matchMedia = vi.fn().mockImplementation((query: string) => ({
        matches: mobile ? query.includes("767px") : false,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      }));
    };

    try {
      mockMatchMedia(false);
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        writable: true,
        value: 1280,
      });
      Object.defineProperty(window, "innerHeight", {
        configurable: true,
        writable: true,
        value: 800,
      });

      // Trigger near the right edge: right=1275, popover width=640
      // Unclamped left=635, maxLeft=1280-12-640=628 -> clamped 628
      rectSpy.mockReturnValue({
        x: 1115,
        y: 700,
        left: 1115,
        top: 700,
        right: 1275,
        bottom: 728,
        width: 160,
        height: 28,
        toJSON: () => ({}),
      });

      const { rerender } = render(
        <UnifiedModelPicker
          agents={agents}
          selectedAgentId="ag-1"
          configOptions={configOptions}
          align="right"
          open={true}
          onOpenChange={vi.fn()}
          onSelectAgent={vi.fn()}
          onChangeConfigOption={vi.fn()}
          onManageAgents={vi.fn()}
        />,
      );

      let dialog = screen.getByRole("dialog", {
        name: "Agent and model selector",
      });
      expect(dialog.parentElement).toBe(document.body);
      expect(dialog.className).toContain("fixed");
      expect(dialog.style.left).toBe("628px");
      expect(dialog.style.top).toBe("312px");
      expect(dialog.style.width).toBe("640px");

      // At 390px the right-anchored picker still uses the fixed mobile sheet and
      // clears the desktop clamp so it stays inside the viewport edges.
      mockMatchMedia(true);
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        writable: true,
        value: 390,
      });
      rerender(
        <UnifiedModelPicker
          agents={agents}
          selectedAgentId="ag-1"
          configOptions={configOptions}
          align="right"
          open={true}
          onOpenChange={vi.fn()}
          onSelectAgent={vi.fn()}
          onChangeConfigOption={vi.fn()}
          onManageAgents={vi.fn()}
        />,
      );
      fireEvent(window, new Event("resize"));
      dialog = screen.getByRole("dialog", {
        name: "Agent and model selector",
      });
      expect(dialog.className).toContain("fixed");
      expect(dialog.className).toContain("inset-x-2");
      expect(dialog.style.left).toBe("");
      expect(dialog.style.transform).toBe("");
    } finally {
      rectSpy.mockRestore();
      window.matchMedia = originalMatchMedia;
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        writable: true,
        value: originalInnerWidth,
      });
      Object.defineProperty(window, "innerHeight", {
        configurable: true,
        writable: true,
        value: originalInnerHeight,
      });
    }
  });

  it("renders provider icons for agent rows and the active agent footer in the modal", () => {
    render(
      <UnifiedModelPicker
        agents={agents}
        selectedAgentId="ag-1"
        configOptions={configOptions}
        open={true}
        onOpenChange={vi.fn()}
        onSelectAgent={vi.fn()}
        onChangeConfigOption={vi.fn()}
        onManageAgents={vi.fn()}
      />,
    );

    const dialog = screen.getByRole("dialog", {
      name: "Agent and model selector",
    });
    const antigravityIcon = dialog.querySelector(
      'button[aria-label="Agent Antigravity"] img[data-agent-brand]',
    );
    expect(antigravityIcon).toBeInTheDocument();
    expect(antigravityIcon).toHaveAttribute("data-agent-brand", "antigravity");
    expect(antigravityIcon?.getAttribute("src")).toMatch(/antigravity/i);
    expect(antigravityIcon).toHaveAttribute("aria-hidden", "true");

    const claudeIcon = dialog.querySelector(
      'button[aria-label="Agent Claude Code"] img[data-agent-brand]',
    );
    expect(claudeIcon).toBeInTheDocument();
    expect(claudeIcon).toHaveAttribute("data-agent-brand", "claude-code");
    expect(claudeIcon?.getAttribute("src")).toMatch(/claude/i);

    // Active agent footer line also carries the provider icon.
    expect(
      dialog.querySelectorAll('img[data-agent-brand="antigravity"]'),
    ).toHaveLength(2);
  });

  it("anchors the portaled desktop popover within the viewport when near the right or left edge and on resize", () => {
    const originalMatchMedia = window.matchMedia;
    const originalInnerWidth = window.innerWidth;
    const originalInnerHeight = window.innerHeight;
    const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect");

    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));

    try {
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        writable: true,
        value: 1280,
      });
      Object.defineProperty(window, "innerHeight", {
        configurable: true,
        writable: true,
        value: 800,
      });

      // Trigger near right edge (e.g. right-docked CaptainPlanDrawer) with align="left"
      // Left=860, width=640 -> overflows right edge. Clamped left=1280-12-640=628
      rectSpy.mockReturnValue({
        x: 860,
        y: 700,
        left: 860,
        top: 700,
        right: 1020,
        bottom: 728,
        width: 160,
        height: 28,
        toJSON: () => ({}),
      });

      const { rerender } = render(
        <UnifiedModelPicker
          agents={agents}
          selectedAgentId="ag-1"
          configOptions={configOptions}
          align="left"
          open={true}
          onOpenChange={vi.fn()}
          onSelectAgent={vi.fn()}
          onChangeConfigOption={vi.fn()}
          onManageAgents={vi.fn()}
        />,
      );

      const dialog = screen.getByRole("dialog", {
        name: "Agent and model selector",
      });
      expect(dialog.parentElement).toBe(document.body);
      expect(dialog.style.left).toBe("628px");
      expect(dialog.style.top).toBe("312px");

      // Narrow desktop resize updates clamp dynamically (1024 - 12 - 640 = 372)
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        writable: true,
        value: 1024,
      });
      fireEvent(window, new Event("resize"));
      expect(dialog.style.left).toBe("372px");

      // Trigger near left edge with align="right"
      // Unclamped left = 180 - 640 = -460 -> clamped left = 12
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        writable: true,
        value: 1280,
      });
      rectSpy.mockReturnValue({
        x: 20,
        y: 700,
        left: 20,
        top: 700,
        right: 180,
        bottom: 728,
        width: 160,
        height: 28,
        toJSON: () => ({}),
      });

      rerender(
        <UnifiedModelPicker
          agents={agents}
          selectedAgentId="ag-1"
          configOptions={configOptions}
          align="right"
          open={true}
          onOpenChange={vi.fn()}
          onSelectAgent={vi.fn()}
          onChangeConfigOption={vi.fn()}
          onManageAgents={vi.fn()}
        />,
      );

      expect(
        screen.getByRole("dialog", { name: "Agent and model selector" }).style
          .left,
      ).toBe("12px");
    } finally {
      rectSpy.mockRestore();
      window.matchMedia = originalMatchMedia;
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        writable: true,
        value: originalInnerWidth,
      });
      Object.defineProperty(window, "innerHeight", {
        configurable: true,
        writable: true,
        value: originalInnerHeight,
      });
    }
  });

  it("portals a near-bottom picker outside overflow-hidden ancestors, flips upward, and clamps max-height inside the viewport", () => {
    const originalInnerWidth = window.innerWidth;
    const originalInnerHeight = window.innerHeight;
    const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect");
    try {
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        writable: true,
        value: 1024,
      });
      Object.defineProperty(window, "innerHeight", {
        configurable: true,
        writable: true,
        value: 300,
      });
      rectSpy.mockReturnValue({
        x: 300,
        y: 250,
        left: 300,
        top: 250,
        right: 420,
        bottom: 278,
        width: 120,
        height: 28,
        toJSON: () => ({}),
      });

      render(
        <div data-testid="clipping-container" style={{ overflow: "hidden" }}>
          <UnifiedModelPicker
            agents={agents}
            selectedAgentId="ag-1"
            configOptions={configOptions}
            open={true}
            onOpenChange={vi.fn()}
            onSelectAgent={vi.fn()}
            onChangeConfigOption={vi.fn()}
            onManageAgents={vi.fn()}
          />
        </div>,
      );

      const dialog = screen.getByRole("dialog", {
        name: "Agent and model selector",
      });
      const clippingContainer = screen.getByTestId("clipping-container");

      // Portaled to body so overflow-hidden pane ancestors cannot clip it.
      expect(dialog.parentElement).toBe(document.body);
      expect(clippingContainer.contains(dialog)).toBe(false);
      expect(dialog.className).toContain("fixed");
      expect(dialog.className).toContain("overflow-hidden");

      // No room below: flipped above the trigger, clamped to the viewport top.
      expect(dialog.style.left).toBe("300px");
      expect(dialog.style.top).toBe("12px");
      expect(dialog.style.width).toBe("640px");
      expect(dialog.style.maxHeight).toBe("230px");
      const top = Number.parseInt(dialog.style.top, 10);
      const maxHeight = Number.parseInt(dialog.style.maxHeight, 10);
      expect(top).toBeGreaterThanOrEqual(12);
      expect(top + maxHeight).toBeLessThanOrEqual(300 - 12);
      expect(top + maxHeight).toBeLessThanOrEqual(250 - 8);

      const modelsList = screen.getByTestId("model-picker-models-list");
      expect(dialog.contains(modelsList)).toBe(true);
      expect(modelsList.className).toContain("overflow-y-auto");
    } finally {
      rectSpy.mockRestore();
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        writable: true,
        value: originalInnerWidth,
      });
      Object.defineProperty(window, "innerHeight", {
        configurable: true,
        writable: true,
        value: originalInnerHeight,
      });
    }
  });

  it("keeps a right-anchored narrow desktop picker inside the viewport and outside narrow overflow-hidden panes", () => {
    const originalMatchMedia = window.matchMedia;
    const originalInnerWidth = window.innerWidth;
    const originalInnerHeight = window.innerHeight;
    const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect");
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));

    try {
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        writable: true,
        value: 768,
      });
      Object.defineProperty(window, "innerHeight", {
        configurable: true,
        writable: true,
        value: 600,
      });
      // Trigger at the right edge of a narrow overflow-hidden planner pane.
      rectSpy.mockReturnValue({
        x: 608,
        y: 480,
        left: 608,
        top: 480,
        right: 768,
        bottom: 508,
        width: 160,
        height: 28,
        toJSON: () => ({}),
      });

      render(
        <div
          data-testid="narrow-clipping-pane"
          style={{ width: 320, overflow: "hidden" }}
        >
          <UnifiedModelPicker
            agents={agents}
            selectedAgentId="ag-1"
            configOptions={configOptions}
            align="right"
            open={true}
            onOpenChange={vi.fn()}
            onSelectAgent={vi.fn()}
            onChangeConfigOption={vi.fn()}
            onManageAgents={vi.fn()}
          />
        </div>,
      );

      const dialog = screen.getByRole("dialog", {
        name: "Agent and model selector",
      });
      const pane = screen.getByTestId("narrow-clipping-pane");
      expect(dialog.parentElement).toBe(document.body);
      expect(pane.contains(dialog)).toBe(false);
      expect(dialog.className).toContain("fixed");
      expect(dialog.style.transform).toBe("");

      // Clamped to the viewport right margin (768 - 12 - 640 = 116), never
      // shifted left offscreen or clipped by the pane's overflow-hidden edge.
      expect(dialog.style.left).toBe("116px");
      expect(dialog.style.top).toBe("92px");
      expect(dialog.style.width).toBe("640px");
      expect(parseInt(dialog.style.left, 10)).toBeGreaterThanOrEqual(12);
      expect(parseInt(dialog.style.left, 10) + 640).toBeLessThanOrEqual(768 - 12);
      expect(dialog.contains(screen.getByTestId("model-picker-agent-strip"))).toBe(
        true,
      );
      expect(dialog.contains(screen.getByTestId("model-picker-models-pane"))).toBe(
        true,
      );
      expect(parseInt(dialog.style.top, 10)).toBeGreaterThanOrEqual(12);
    } finally {
      rectSpy.mockRestore();
      window.matchMedia = originalMatchMedia;
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        writable: true,
        value: originalInnerWidth,
      });
      Object.defineProperty(window, "innerHeight", {
        configurable: true,
        writable: true,
        value: originalInnerHeight,
      });
    }
  });

  it("re-anchors the open popover when the trigger or popover height changes without a window resize", () => {
    const originalMatchMedia = window.matchMedia;
    const originalInnerWidth = window.innerWidth;
    const originalInnerHeight = window.innerHeight;
    const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect");
    let popoverHeight = 380;
    const offsetHeightSpy = vi
      .spyOn(HTMLElement.prototype, "offsetHeight", "get")
      .mockImplementation(() => popoverHeight);
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));

    try {
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        writable: true,
        value: 1024,
      });
      Object.defineProperty(window, "innerHeight", {
        configurable: true,
        writable: true,
        value: 600,
      });
      rectSpy.mockReturnValue({
        x: 600,
        y: 500,
        left: 600,
        top: 500,
        right: 760,
        bottom: 528,
        width: 160,
        height: 28,
        toJSON: () => ({}),
      });

      const picker = (config: SessionConfigOption[]) => (
        <UnifiedModelPicker
          agents={agents}
          selectedAgentId="ag-1"
          configOptions={config}
          align="right"
          open={true}
          onOpenChange={vi.fn()}
          onSelectAgent={vi.fn()}
          onChangeConfigOption={vi.fn()}
          onManageAgents={vi.fn()}
        />
      );
      const { rerender } = render(picker(configOptions));
      let dialog = screen.getByRole("dialog", {
        name: "Agent and model selector",
      });
      expect(dialog.style.top).toBe("112px");

      // Async config probe grows content while open: clamp max-height and
      // flip to the top margin instead of overflowing upward.
      popoverHeight = 520;
      rerender(
        picker([
          ...configOptions,
          {
            id: "mode_extra",
            name: "Extra",
            type: "select",
            currentValue: "a",
            options: [
              { value: "a", name: "A" },
              { value: "b", name: "B" },
            ],
          },
        ]),
      );
      dialog = screen.getByRole("dialog", {
        name: "Agent and model selector",
      });
      expect(dialog.style.maxHeight).toBe("480px");
      expect(dialog.style.top).toBe("12px");
      expect(
        parseInt(dialog.style.top, 10) +
          parseInt(dialog.style.maxHeight, 10),
      ).toBeLessThanOrEqual(600 - 12);

      // Trigger moves up after a planner layout shift without a resize event.
      popoverHeight = 380;
      rectSpy.mockReturnValue({
        x: 600,
        y: 120,
        left: 600,
        top: 120,
        right: 760,
        bottom: 148,
        width: 160,
        height: 28,
        toJSON: () => ({}),
      });
      rerender(picker(configOptions));
      dialog = screen.getByRole("dialog", {
        name: "Agent and model selector",
      });
      expect(dialog.style.top).toBe("156px");
    } finally {
      offsetHeightSpy.mockRestore();
      rectSpy.mockRestore();
      window.matchMedia = originalMatchMedia;
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        writable: true,
        value: originalInnerWidth,
      });
      Object.defineProperty(window, "innerHeight", {
        configurable: true,
        writable: true,
        value: originalInnerHeight,
      });
    }
  });
});
