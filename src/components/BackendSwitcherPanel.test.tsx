import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import BackendSwitcherPanel from "./BackendSwitcherPanel";
import * as backend from "../backend";
import * as api from "../api";

vi.mock("../api", () => ({
  getEmbeddedServerStatus: vi.fn(),
  setEmbeddedServerConfig: vi.fn(),
  generateEmbeddedPairingCode: vi.fn(),
  listEmbeddedPairedDevices: vi.fn(),
  revokeEmbeddedPairedDevice: vi.fn(),
}));

vi.mock("../backend", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../backend")>();
  return {
    ...actual,
    isTauriEnv: vi.fn(() => true),
    pairRemoteBackend: vi.fn(),
    listRemoteDevices: vi.fn(),
    generateRemotePairingCode: vi.fn(),
    revokeRemoteDevice: vi.fn(),
    renameRemoteDevice: vi.fn(),
    refreshRemoteBackendInfo: vi.fn(),
  };
});

describe("BackendSwitcherPanel", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
    vi.mocked(backend.listRemoteDevices).mockResolvedValue([]);
    vi.mocked(backend.refreshRemoteBackendInfo).mockResolvedValue(null);
    vi.mocked(api.getEmbeddedServerStatus).mockResolvedValue({
      enabled: false,
      running: false,
      host: "0.0.0.0",
      port: 7878,
      localUrl: "http://127.0.0.1:7878",
      lanUrl: "http://192.168.1.42:7878",
      error: null,
    });
    vi.mocked(api.listEmbeddedPairedDevices).mockResolvedValue([]);
  });

  it("pairs a remote server and triggers onBackendChanged", async () => {
    const user = userEvent.setup();
    const onBackendChanged = vi.fn();
    vi.mocked(backend.pairRemoteBackend).mockResolvedValue({
      id: "remote-1",
      name: "Linux Box",
      url: "http://10.0.0.5:7878",
      token: "tok",
      os: "linux",
    });

    render(
      <BackendSwitcherPanel
        onClose={vi.fn()}
        onBackendChanged={onBackendChanged}
      />,
    );

    expect(screen.getByText("Local (This machine)")).toBeInTheDocument();
    // Pairing form is not shown inline by default
    expect(
      screen.queryByPlaceholderText("Pairing code (e.g. ABCD-1234)"),
    ).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /Add Server/i }));

    await user.type(
      screen.getByPlaceholderText("Pairing code (e.g. ABCD-1234)"),
      "ABCD-1234",
    );
    await user.type(
      screen.getByPlaceholderText("Server label (optional)"),
      "Linux Box",
    );
    await user.click(screen.getByRole("button", { name: "Pair & Connect" }));

    await waitFor(() => {
      expect(backend.pairRemoteBackend).toHaveBeenCalledWith(
        "http://127.0.0.1:7878",
        "ABCD-1234",
        "Helix Desktop",
        "Linux Box",
      );
    });
    expect(onBackendChanged).toHaveBeenCalled();
  });

  it("generates and displays a pairing URL and QR code for the active remote backend", async () => {
    const user = userEvent.setup();
    localStorage.setItem(
      "helix_remote_backends",
      JSON.stringify([
        {
          id: "remote-1",
          name: "Linux Box",
          url: "http://100.64.0.10:7878",
          token: "tok",
          os: "linux",
        },
      ]),
    );
    localStorage.setItem("helix_active_backend", "remote-1");

    vi.mocked(backend.generateRemotePairingCode).mockResolvedValue({
      code: "ZXCV-5678",
      expiresAt: "2026-12-13T12:10:00Z",
      pairingUrl: "http://100.64.0.10:7878/?pair=ZXCV-5678",
      qrSvg: "<svg xmlns='http://www.w3.org/2000/svg'></svg>",
    });

    render(
      <BackendSwitcherPanel
        onClose={vi.fn()}
        onBackendChanged={vi.fn()}
      />,
    );

    await user.click(
      screen.getByRole("button", { name: "Generate pairing code" }),
    );

    await waitFor(() => {
      expect(screen.getByText("ZXCV-5678")).toBeInTheDocument();
      expect(screen.getByLabelText("Pairing URL")).toHaveValue(
        "http://100.64.0.10:7878/?pair=ZXCV-5678",
      );
      expect(screen.getByAltText("Pairing QR code")).toBeInTheDocument();
    });
  });

  it("enables the embedded remote access server, displays URLs, and generates a pairing QR code", async () => {
    const user = userEvent.setup();
    vi.mocked(api.setEmbeddedServerConfig).mockResolvedValue({
      enabled: true,
      running: true,
      host: "0.0.0.0",
      port: 7878,
      localUrl: "http://127.0.0.1:7878",
      lanUrl: "http://192.168.1.42:7878",
      error: null,
    });
    vi.mocked(api.generateEmbeddedPairingCode).mockResolvedValue({
      code: "QWER-9999",
      expiresAt: "2026-12-13T12:10:00Z",
      pairingUrl: "http://192.168.1.42:7878/?pair=QWER-9999",
      qrSvg: "<svg xmlns='http://www.w3.org/2000/svg'></svg>",
    });

    render(
      <BackendSwitcherPanel
        onClose={vi.fn()}
        onBackendChanged={vi.fn()}
      />,
    );

    const toggle = await screen.findByRole("switch", {
      name: "Enable remote access server",
    });
    await user.click(toggle);

    await waitFor(() => {
      expect(api.setEmbeddedServerConfig).toHaveBeenCalledWith(
        true,
        "0.0.0.0",
        7878,
      );
      expect(screen.getByText("http://127.0.0.1:7878")).toBeInTheDocument();
      expect(screen.getByText("http://192.168.1.42:7878")).toBeInTheDocument();
    });

    await user.click(
      screen.getByRole("button", { name: "Generate pairing code" }),
    );

    await waitFor(() => {
      expect(screen.getByText("QWER-9999")).toBeInTheDocument();
      expect(screen.getByLabelText("Embedded pairing URL")).toHaveValue(
        "http://192.168.1.42:7878/?pair=QWER-9999",
      );
      expect(
        screen.getByAltText("Embedded pairing QR code"),
      ).toBeInTheDocument();
    });
  });

  it("displays remote backend version badge and refreshes it from /api/health", async () => {
    const initialRemote: backend.RemoteBackend = {
      id: "remote-ver-1",
      name: "Build Server",
      url: "http://100.64.0.55:7878",
      token: "tok",
      os: "linux",
      version: "0.1.30",
    };
    localStorage.setItem(
      "helix_remote_backends",
      JSON.stringify([initialRemote]),
    );
    localStorage.setItem("helix_active_backend", "local");

    vi.mocked(backend.refreshRemoteBackendInfo).mockImplementation(async (b) => {
      const upgraded = { ...b, version: "0.2.1" };
      localStorage.setItem("helix_remote_backends", JSON.stringify([upgraded]));
      return upgraded;
    });

    render(
      <BackendSwitcherPanel
        onClose={vi.fn()}
        onBackendChanged={vi.fn()}
      />,
    );

    expect(await screen.findByText("v0.2.1")).toBeInTheDocument();
    expect(backend.refreshRemoteBackendInfo).toHaveBeenCalledWith(initialRemote);
  });

  it("rejects saving a remote server URL without http:// and never persists invalid config", async () => {
    const user = userEvent.setup();
    const onBackendChanged = vi.fn();

    render(
      <BackendSwitcherPanel
        onClose={vi.fn()}
        onBackendChanged={onBackendChanged}
      />,
    );

    await user.click(screen.getByRole("button", { name: /Add Server/i }));

    const urlInput = screen.getByLabelText("Server URL");
    await user.clear(urlInput);
    await user.type(urlInput, "192.168.1.50:7878");
    await user.type(
      screen.getByPlaceholderText("Pairing code (e.g. ABCD-1234)"),
      "ABCD-1234",
    );
    await user.click(screen.getByRole("button", { name: "Pair & Connect" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      /must start with http:\/\/ or https:\/\//i,
    );
    expect(backend.pairRemoteBackend).not.toHaveBeenCalled();
    expect(onBackendChanged).not.toHaveBeenCalled();
    expect(backend.listRemoteBackends()).toEqual([]);
  });

  it("survives corrupted persisted backend config without crashing and allows editing or deleting it", async () => {
    const user = userEvent.setup();
    const onBackendChanged = vi.fn();

    // Simulate an already-corrupted persisted server config missing http://
    localStorage.setItem(
      "helix_remote_backends",
      JSON.stringify([
        {
          id: "remote-broken",
          name: "Broken Box",
          url: "myserver:7878",
          token: "",
          version: 42,
        },
      ]),
    );
    localStorage.setItem("helix_active_backend", "remote-broken");

    // Even if listRemoteDevices were mocked to return a non-array object (the historical crash trigger),
    // the panel must not crash.
    vi.mocked(backend.listRemoteDevices).mockResolvedValue(
      {} as unknown as backend.PairedDeviceInfo[],
    );

    render(
      <BackendSwitcherPanel
        onClose={vi.fn()}
        onBackendChanged={onBackendChanged}
      />,
    );

    expect(
      screen.getByRole("dialog", { name: "Backends & Paired Devices" }),
    ).toBeInTheDocument();
    expect(screen.getByText("Broken Box")).toBeInTheDocument();
    expect(screen.getByText("Invalid URL")).toBeInTheDocument();
    expect(
      screen.getByText(/Active server configuration has an invalid URL/i),
    ).toBeInTheDocument();
    expect(backend.listRemoteDevices).not.toHaveBeenCalled();
    expect(backend.refreshRemoteBackendInfo).not.toHaveBeenCalled();

    // Edit modal validates before saving and lets the user fix the URL
    await user.click(screen.getByRole("button", { name: "Edit Broken Box" }));
    const editDialog = screen.getByRole("dialog", {
      name: "Edit remote Helix server",
    });
    expect(editDialog).toBeInTheDocument();

    const editUrlInput = within(editDialog).getByLabelText("Server URL");
    await user.clear(editUrlInput);
    await user.type(editUrlInput, "still-missing-scheme");
    await user.click(
      within(editDialog).getByRole("button", { name: "Save Changes" }),
    );

    expect(within(editDialog).getByRole("alert")).toHaveTextContent(
      /Server URL must start with http:\/\/ or https:\/\//i,
    );
    expect(backend.listRemoteBackends()[0].url).toBe("myserver:7878");

    // Now provide a valid http:// URL and save
    await user.clear(editUrlInput);
    await user.type(editUrlInput, "http://myserver:7878");
    await user.click(
      within(editDialog).getByRole("button", { name: "Save Changes" }),
    );

    await waitFor(() => {
      expect(backend.listRemoteBackends()[0].url).toBe("http://myserver:7878");
    });
    expect(onBackendChanged).toHaveBeenCalled();
    expect(screen.queryByText("Invalid URL")).not.toBeInTheDocument();

    // User can also delete the server entry cleanly
    await user.click(screen.getByRole("button", { name: "Remove Broken Box" }));
    expect(backend.listRemoteBackends()).toEqual([]);
  });

  it("renames a remote paired device", async () => {
    const user = userEvent.setup();
    localStorage.setItem(
      "helix_remote_backends",
      JSON.stringify([
        {
          id: "remote-1",
          name: "Linux Box",
          url: "http://100.64.0.10:7878",
          token: "tok",
          os: "linux",
        },
      ]),
    );
    localStorage.setItem("helix_active_backend", "remote-1");

    vi.mocked(backend.listRemoteDevices).mockResolvedValue([
      {
        id: "dev-1",
        device_id: "dev-abc",
        device_name: "Old Laptop",
        created_at: "2026-01-01T00:00:00Z",
        last_seen_at: "2026-01-02T00:00:00Z",
      },
    ]);
    vi.mocked(backend.renameRemoteDevice).mockResolvedValue({
      id: "dev-1",
      device_id: "dev-abc",
      device_name: "New Laptop Name",
      created_at: "2026-01-01T00:00:00Z",
      last_seen_at: "2026-01-02T00:00:00Z",
    });

    render(
      <BackendSwitcherPanel
        onClose={vi.fn()}
        onBackendChanged={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Old Laptop")).toBeInTheDocument();
    });

    // Click Rename on the remote paired device
    await user.click(
      screen.getByRole("button", { name: /Rename/i }),
    );

    // Type new name
    const input = screen.getByRole("textbox");
    await user.clear(input);
    await user.type(input, "New Laptop Name");

    // Press Enter to submit
    await user.keyboard("{Enter}");

    await waitFor(() => {
      expect(backend.renameRemoteDevice).toHaveBeenCalledWith(
        expect.objectContaining({ id: "remote-1" }),
        "dev-1",
        "New Laptop Name",
      );
    });
    expect(screen.getByText("New Laptop Name")).toBeInTheDocument();
  });

  it("cancels rename without calling the API", async () => {
    const user = userEvent.setup();
    localStorage.setItem(
      "helix_remote_backends",
      JSON.stringify([
        {
          id: "remote-1",
          name: "Linux Box",
          url: "http://100.64.0.10:7878",
          token: "tok",
          os: "linux",
        },
      ]),
    );
    localStorage.setItem("helix_active_backend", "remote-1");

    vi.mocked(backend.listRemoteDevices).mockResolvedValue([
      {
        id: "dev-1",
        device_id: "dev-abc",
        device_name: "Old Laptop",
        created_at: "2026-01-01T00:00:00Z",
        last_seen_at: "2026-01-02T00:00:00Z",
      },
    ]);
    vi.mocked(backend.renameRemoteDevice).mockResolvedValue({
      id: "dev-1",
      device_id: "dev-abc",
      device_name: "Old Laptop",
      created_at: "2026-01-01T00:00:00Z",
      last_seen_at: "2026-01-02T00:00:00Z",
    });

    render(
      <BackendSwitcherPanel
        onClose={vi.fn()}
        onBackendChanged={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Old Laptop")).toBeInTheDocument();
    });

    // Click Rename
    await user.click(screen.getByRole("button", { name: /Rename/i }));

    // Click Cancel (onMouseDown preventDefault should stop onBlur from firing)
    await user.click(screen.getByRole("button", { name: "Cancel" }));

    expect(backend.renameRemoteDevice).not.toHaveBeenCalled();
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(screen.getByText("Old Laptop")).toBeInTheDocument();
  });

  it("shows error when rename fails", async () => {
    const user = userEvent.setup();
    localStorage.setItem(
      "helix_remote_backends",
      JSON.stringify([
        {
          id: "remote-1",
          name: "Linux Box",
          url: "http://100.64.0.10:7878",
          token: "tok",
          os: "linux",
        },
      ]),
    );
    localStorage.setItem("helix_active_backend", "remote-1");

    vi.mocked(backend.listRemoteDevices).mockResolvedValue([
      {
        id: "dev-1",
        device_id: "dev-abc",
        device_name: "Old Laptop",
        created_at: "2026-01-01T00:00:00Z",
        last_seen_at: "2026-01-02T00:00:00Z",
      },
    ]);
    vi.mocked(backend.renameRemoteDevice).mockRejectedValue(
      new Error("Paired device not found"),
    );

    render(
      <BackendSwitcherPanel
        onClose={vi.fn()}
        onBackendChanged={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Old Laptop")).toBeInTheDocument();
    });

    // Click Rename
    await user.click(screen.getByRole("button", { name: /Rename/i }));

    // Type new name and submit
    const input = screen.getByRole("textbox");
    await user.clear(input);
    await user.type(input, "New Name");
    await user.keyboard("{Enter}");

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(
        /Paired device not found/i,
      );
    });
  });

  it("refreshes embedded paired devices immediately when clicking Done on the pairing code modal", async () => {
    const user = userEvent.setup();
    vi.mocked(api.getEmbeddedServerStatus).mockResolvedValue({
      enabled: true,
      running: true,
      host: "0.0.0.0",
      port: 7878,
      localUrl: "http://127.0.0.1:7878",
      lanUrl: "http://192.168.1.42:7878",
      error: null,
    });
    vi.mocked(api.listEmbeddedPairedDevices).mockResolvedValue([]);
    vi.mocked(api.generateEmbeddedPairingCode).mockResolvedValue({
      code: "PAIR-1111",
      expiresAt: "2026-12-29T12:10:00Z",
      pairingUrl: "http://192.168.1.42:7878/?pair=PAIR-1111",
      qrSvg: "<svg xmlns='http://www.w3.org/2000/svg'></svg>",
    });

    render(
      <BackendSwitcherPanel
        onClose={vi.fn()}
        onBackendChanged={vi.fn()}
      />,
    );

    expect(await screen.findByText("Paired devices (0)")).toBeInTheDocument();

    await user.click(
      screen.getByRole("button", { name: "Generate pairing code" }),
    );
    expect(await screen.findByText("PAIR-1111")).toBeInTheDocument();

    // Simulate a mobile device completing pairing while the modal is open
    vi.mocked(api.listEmbeddedPairedDevices).mockResolvedValue([
      {
        id: "emb-dev-1",
        device_id: "iphone-16-uuid",
        device_name: "iPhone 16",
        created_at: "2026-12-29T10:00:00Z",
        last_seen_at: "2026-12-29T10:00:00Z",
      },
    ]);

    const callsBeforeDone = vi.mocked(api.listEmbeddedPairedDevices).mock.calls
      .length;
    await user.click(screen.getByRole("button", { name: "Done" }));

    await waitFor(() => {
      expect(
        screen.queryByRole("dialog", { name: "Pairing code" }),
      ).not.toBeInTheDocument();
      expect(
        vi.mocked(api.listEmbeddedPairedDevices).mock.calls.length,
      ).toBeGreaterThan(callsBeforeDone);
      expect(screen.getByText("Paired devices (1)")).toBeInTheDocument();
      expect(screen.getByText("iPhone 16")).toBeInTheDocument();
    });
  });

  it("refreshes embedded paired devices when dismissing the pairing modal via X, Escape, or backdrop", async () => {
    const user = userEvent.setup();
    vi.mocked(api.getEmbeddedServerStatus).mockResolvedValue({
      enabled: true,
      running: true,
      host: "0.0.0.0",
      port: 7878,
      localUrl: "http://127.0.0.1:7878",
      lanUrl: "http://192.168.1.42:7878",
      error: null,
    });
    vi.mocked(api.listEmbeddedPairedDevices).mockResolvedValue([]);
    vi.mocked(api.generateEmbeddedPairingCode).mockResolvedValue({
      code: "PAIR-2222",
      expiresAt: "2026-12-29T12:10:00Z",
      pairingUrl: "http://192.168.1.42:7878/?pair=PAIR-2222",
      qrSvg: "<svg xmlns='http://www.w3.org/2000/svg'></svg>",
    });

    render(
      <BackendSwitcherPanel
        onClose={vi.fn()}
        onBackendChanged={vi.fn()}
      />,
    );

    expect(await screen.findByText("Paired devices (0)")).toBeInTheDocument();

    // 1. Dismiss via X button
    await user.click(
      screen.getByRole("button", { name: "Generate pairing code" }),
    );
    expect(await screen.findByText("PAIR-2222")).toBeInTheDocument();
    vi.mocked(api.listEmbeddedPairedDevices).mockResolvedValue([
      {
        id: "emb-x-1",
        device_id: "pixel-9-uuid",
        device_name: "Pixel 9",
        created_at: "2026-12-29T10:00:00Z",
        last_seen_at: "2026-12-29T10:00:00Z",
      },
    ]);
    await user.click(
      screen.getByRole("button", { name: "Close pairing code modal" }),
    );
    await waitFor(() => {
      expect(screen.getByText("Paired devices (1)")).toBeInTheDocument();
      expect(screen.getByText("Pixel 9")).toBeInTheDocument();
    });

    // 2. Dismiss via Escape key
    await user.click(
      screen.getByRole("button", { name: "Generate pairing code" }),
    );
    expect(await screen.findByText("PAIR-2222")).toBeInTheDocument();
    vi.mocked(api.listEmbeddedPairedDevices).mockResolvedValue([
      {
        id: "emb-x-1",
        device_id: "pixel-9-uuid",
        device_name: "Pixel 9",
        created_at: "2026-12-29T10:00:00Z",
        last_seen_at: "2026-12-29T10:00:00Z",
      },
      {
        id: "emb-esc-2",
        device_id: "ipad-uuid",
        device_name: "iPad Mini",
        created_at: "2026-12-29T10:01:00Z",
        last_seen_at: "2026-12-29T10:01:00Z",
      },
    ]);
    await user.keyboard("{Escape}");
    await waitFor(() => {
      expect(screen.getByText("Paired devices (2)")).toBeInTheDocument();
      expect(screen.getByText("iPad Mini")).toBeInTheDocument();
    });

    // 3. Dismiss via backdrop click
    await user.click(
      screen.getByRole("button", { name: "Generate pairing code" }),
    );
    const pairingDialog = await screen.findByRole("dialog", {
      name: "Pairing code",
    });
    vi.mocked(api.listEmbeddedPairedDevices).mockResolvedValue([
      {
        id: "emb-x-1",
        device_id: "pixel-9-uuid",
        device_name: "Pixel 9",
        created_at: "2026-12-29T10:00:00Z",
        last_seen_at: "2026-12-29T10:00:00Z",
      },
      {
        id: "emb-esc-2",
        device_id: "ipad-uuid",
        device_name: "iPad Mini",
        created_at: "2026-12-29T10:01:00Z",
        last_seen_at: "2026-12-29T10:01:00Z",
      },
      {
        id: "emb-bd-3",
        device_id: "macbook-uuid",
        device_name: "MacBook Air",
        created_at: "2026-12-29T10:02:00Z",
        last_seen_at: "2026-12-29T10:02:00Z",
      },
    ]);
    fireEvent.click(pairingDialog);
    await waitFor(() => {
      expect(screen.getByText("Paired devices (3)")).toBeInTheDocument();
      expect(screen.getByText("MacBook Air")).toBeInTheDocument();
    });
  });

  it("refreshes active remote backend paired devices when closing the pairing modal", async () => {
    const user = userEvent.setup();
    localStorage.setItem(
      "helix_remote_backends",
      JSON.stringify([
        {
          id: "remote-1",
          name: "Linux Box",
          url: "http://100.64.0.10:7878",
          token: "tok",
          os: "linux",
        },
      ]),
    );
    localStorage.setItem("helix_active_backend", "remote-1");

    vi.mocked(backend.listRemoteDevices).mockResolvedValue([]);
    vi.mocked(backend.generateRemotePairingCode).mockResolvedValue({
      code: "REM-4444",
      expiresAt: "2026-12-29T12:10:00Z",
      pairingUrl: "http://100.64.0.10:7878/?pair=REM-4444",
      qrSvg: "<svg xmlns='http://www.w3.org/2000/svg'></svg>",
    });

    render(
      <BackendSwitcherPanel
        onClose={vi.fn()}
        onBackendChanged={vi.fn()}
      />,
    );

    expect(
      await screen.findByText("No other paired devices listed for this server."),
    ).toBeInTheDocument();

    await user.click(
      screen.getByRole("button", { name: "Generate pairing code" }),
    );
    expect(await screen.findByText("REM-4444")).toBeInTheDocument();

    vi.mocked(backend.listRemoteDevices).mockResolvedValue([
      {
        id: "rem-dev-1",
        device_id: "phone-uuid",
        device_name: "Android Phone",
        created_at: "2026-12-29T10:00:00Z",
        last_seen_at: "2026-12-29T10:00:00Z",
      },
    ]);

    await user.click(screen.getByRole("button", { name: "Done" }));

    await waitFor(() => {
      expect(screen.getByText("Android Phone")).toBeInTheDocument();
    });
  });

  it("polls paired devices while the pairing modal is open, shows confirmation, and stops polling on close", async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(api.getEmbeddedServerStatus).mockResolvedValue({
        enabled: true,
        running: true,
        host: "0.0.0.0",
        port: 7878,
        localUrl: "http://127.0.0.1:7878",
        lanUrl: "http://192.168.1.42:7878",
        error: null,
      });
      vi.mocked(api.listEmbeddedPairedDevices).mockResolvedValue([]);
      vi.mocked(api.generateEmbeddedPairingCode).mockResolvedValue({
        code: "POLL-7777",
        expiresAt: "2026-12-29T12:10:00Z",
        pairingUrl: "http://192.168.1.42:7878/?pair=POLL-7777",
        qrSvg: "<svg xmlns='http://www.w3.org/2000/svg'></svg>",
      });

      render(
        <BackendSwitcherPanel
          onClose={vi.fn()}
          onBackendChanged={vi.fn()}
        />,
      );

      // Flush initial mount promises
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(screen.getByText("Paired devices (0)")).toBeInTheDocument();

      // Open pairing modal
      await act(async () => {
        fireEvent.click(
          screen.getByRole("button", { name: "Generate pairing code" }),
        );
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(screen.getByText("POLL-7777")).toBeInTheDocument();

      // Simulate a device pairing before the next poll tick
      vi.mocked(api.listEmbeddedPairedDevices).mockResolvedValue([
        {
          id: "polled-dev-1",
          device_id: "ipad-pro-uuid",
          device_name: "iPad Pro",
          created_at: "2026-12-29T10:05:00Z",
          last_seen_at: "2026-12-29T10:05:00Z",
        },
      ]);

      // Advance by 2s to trigger live poll
      await act(async () => {
        vi.advanceTimersByTime(2000);
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(screen.getByRole("status")).toHaveTextContent(
        "Device paired: iPad Pro",
      );
      expect(screen.getByText("Paired devices (1)")).toBeInTheDocument();
      expect(screen.getByText("iPad Pro")).toBeInTheDocument();

      // Close modal via Done -> triggers one final refresh and clears interval
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Done" }));
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(
        screen.queryByRole("dialog", { name: "Pairing code" }),
      ).not.toBeInTheDocument();

      const callsAfterClose = vi.mocked(api.listEmbeddedPairedDevices).mock
        .calls.length;

      // Advance timers further — no additional polling calls should occur
      await act(async () => {
        vi.advanceTimersByTime(8000);
        await Promise.resolve();
      });

      expect(
        vi.mocked(api.listEmbeddedPairedDevices).mock.calls.length,
      ).toBe(callsAfterClose);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not overlap slow poll requests and still applies the deferred response once resolved", async () => {
    vi.useFakeTimers();
    try {
      localStorage.setItem(
        "helix_remote_backends",
        JSON.stringify([
          {
            id: "remote-wan",
            name: "Tailscale Box",
            url: "http://100.64.0.99:7878",
            token: "tok",
            os: "linux",
          },
        ]),
      );
      localStorage.setItem("helix_active_backend", "remote-wan");

      vi.mocked(backend.listRemoteDevices).mockResolvedValueOnce([]);
      vi.mocked(backend.generateRemotePairingCode).mockResolvedValue({
        code: "SLOW-8888",
        expiresAt: "2026-12-29T12:10:00Z",
        pairingUrl: "http://100.64.0.99:7878/?pair=SLOW-8888",
        qrSvg: "<svg xmlns='http://www.w3.org/2000/svg'></svg>",
      });

      render(
        <BackendSwitcherPanel
          onClose={vi.fn()}
          onBackendChanged={vi.fn()}
        />,
      );

      // Flush initial mount load
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(backend.listRemoteDevices).toHaveBeenCalledTimes(1);

      // Set up a deferred response simulating a >2s WAN/Tailscale poll
      let resolveSlowPoll!: (devices: backend.PairedDeviceInfo[]) => void;
      const slowPollPromise = new Promise<backend.PairedDeviceInfo[]>(
        (resolve) => {
          resolveSlowPoll = resolve;
        },
      );
      vi.mocked(backend.listRemoteDevices).mockReturnValueOnce(slowPollPromise);

      // Open pairing modal
      await act(async () => {
        fireEvent.click(
          screen.getByRole("button", { name: "Generate pairing code" }),
        );
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(screen.getByText("SLOW-8888")).toBeInTheDocument();

      // Advance 2s -> fires the slow poll request
      await act(async () => {
        vi.advanceTimersByTime(2000);
        await Promise.resolve();
      });
      expect(backend.listRemoteDevices).toHaveBeenCalledTimes(2);

      // Advance another 6s while the slow poll is still pending -> must NOT overlap
      await act(async () => {
        vi.advanceTimersByTime(6000);
        await Promise.resolve();
      });
      expect(backend.listRemoteDevices).toHaveBeenCalledTimes(2);

      // Resolve the slow poll with the newly paired device
      const pairedDevice: backend.PairedDeviceInfo = {
        id: "wan-dev-1",
        device_id: "tailscale-phone-uuid",
        device_name: "Tailscale Phone",
        created_at: "2026-12-29T10:10:00Z",
        last_seen_at: "2026-12-29T10:10:00Z",
      };
      vi.mocked(backend.listRemoteDevices).mockResolvedValue([pairedDevice]);

      await act(async () => {
        resolveSlowPoll([pairedDevice]);
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      // Deferred response was NOT discarded by a newer reqId
      expect(screen.getByRole("status")).toHaveTextContent(
        "Device paired: Tailscale Phone",
      );
      expect(screen.getByText("Tailscale Phone")).toBeInTheDocument();

      // Next poll schedules 2s after settlement
      await act(async () => {
        vi.advanceTimersByTime(2000);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(backend.listRemoteDevices).toHaveBeenCalledTimes(3);

      // Closing modal stops further polling
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Done" }));
        await Promise.resolve();
        await Promise.resolve();
      });
      const callsAfterClose = vi.mocked(backend.listRemoteDevices).mock.calls
        .length;
      await act(async () => {
        vi.advanceTimersByTime(6000);
        await Promise.resolve();
      });
      expect(vi.mocked(backend.listRemoteDevices).mock.calls.length).toBe(
        callsAfterClose,
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("omits the redundant Active action button on the active backend card", () => {
    localStorage.setItem(
      "helix_remote_backends",
      JSON.stringify([
        {
          id: "r-active",
          name: "QA Mock",
          url: "http://127.0.0.1:5599",
          token: "t1",
          os: "windows",
        },
        {
          id: "r-idle",
          name: "Linux Box",
          url: "http://10.0.0.5:7878",
          token: "t2",
          os: "linux",
        },
      ]),
    );
    localStorage.setItem("helix_active_backend", "r-active");

    render(
      <BackendSwitcherPanel
        onClose={vi.fn()}
        onBackendChanged={vi.fn()}
      />,
    );

    // Active status pill remains; the duplicate disabled "Active" button is gone.
    expect(screen.getByText("Active")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /^Active$/i }),
    ).not.toBeInTheDocument();
    // Inactive remote and local cards still expose an enabled Switch action.
    expect(
      screen.getAllByRole("button", { name: /^Switch$/i }),
    ).toHaveLength(2);
  });
});
