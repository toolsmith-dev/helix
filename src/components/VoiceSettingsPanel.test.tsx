import { describe, expect, it, vi, beforeEach } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import VoiceSettingsPanel from "./VoiceSettingsPanel";
import * as api from "../api";
import * as backend from "../backend";
import { DEFAULT_SETTINGS, loadSettings } from "../settings";
import type { VoiceModelStatus } from "../types";

const notInstalled: VoiceModelStatus = {
  modelId: "parakeet-tdt-0.6b-v3-int8",
  modelName: "NVIDIA Parakeet TDT 0.6B v3 (INT8)",
  installed: false,
  loaded: false,
  downloading: false,
  downloadedBytes: 0,
  totalBytes: 670_000_000,
  sizeOnDiskBytes: 0,
  modelDir: "C:/Users/test/AppData/helix/voice/models/parakeet-tdt-0.6b-v3-int8",
};

const installed: VoiceModelStatus = {
  ...notInstalled,
  installed: true,
  downloadedBytes: 670_000_000,
  sizeOnDiskBytes: 670_000_000,
};

describe("VoiceSettingsPanel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(backend, "backendListen").mockResolvedValue(() => {});
  });

  it("shows download button when not installed and triggers download", async () => {
    vi.spyOn(api, "getVoiceStatus").mockResolvedValue(notInstalled);
    const downloadSpy = vi
      .spyOn(api, "downloadVoiceModel")
      .mockResolvedValue(installed);

    render(<VoiceSettingsPanel />);

    await waitFor(() => {
      expect(screen.getByText("Not downloaded")).toBeInTheDocument();
    });

    fireEvent.click(
      screen.getByRole("button", { name: /Download Model/i }),
    );

    await waitFor(() => {
      expect(downloadSpy).toHaveBeenCalledTimes(1);
      expect(screen.getByText("Installed")).toBeInTheDocument();
    });
  });

  it("allows deleting an installed model with confirmation", async () => {
    vi.spyOn(api, "getVoiceStatus").mockResolvedValue(installed);
    const deleteSpy = vi
      .spyOn(api, "deleteVoiceModel")
      .mockResolvedValue(notInstalled);

    render(<VoiceSettingsPanel />);

    await waitFor(() => {
      expect(screen.getByText("Installed")).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: /Delete Model/i }));
    fireEvent.click(screen.getByRole("button", { name: /Confirm Delete/i }));

    await waitFor(() => {
      expect(deleteSpy).toHaveBeenCalledTimes(1);
      expect(screen.getByText("Not downloaded")).toBeInTheDocument();
    });
  });

  it("lists microphones, saves selected device, and resets/allows blocked microphone permission", async () => {
    localStorage.clear();
    vi.spyOn(api, "getVoiceStatus").mockResolvedValue(installed);
    vi.spyOn(backend, "isTauriEnv").mockReturnValue(true);
    const resetSpy = vi
      .spyOn(api, "resetMicrophonePermission")
      .mockResolvedValue(undefined);
    const stopTrack = vi.fn();

    Object.defineProperty(navigator, "permissions", {
      configurable: true,
      value: {
        query: vi.fn().mockResolvedValue({ state: "denied" }),
      },
    });
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        enumerateDevices: vi.fn().mockResolvedValue([
          { kind: "audioinput", deviceId: "mic-a", label: "USB Headset" },
          { kind: "audioinput", deviceId: "mic-b", label: "Studio Mic" },
        ]),
        getUserMedia: vi.fn().mockResolvedValue({
          getTracks: () => [{ stop: stopTrack }],
        }),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
    });

    render(<VoiceSettingsPanel />);

    await waitFor(() => {
      expect(screen.getByText("Blocked")).toBeInTheDocument();
      expect(
        screen.getByRole("option", { name: "Studio Mic" }),
      ).toBeInTheDocument();
    });

    // Switch microphone device
    const select = screen.getByLabelText("Microphone device");
    fireEvent.change(select, { target: { value: "mic-b" } });
    expect(localStorage.getItem("helix_voice_mic_device_id")).toBe("mic-b");

    // Click Reset & Allow Microphone
    fireEvent.click(
      screen.getByRole("button", { name: /Reset & Allow Microphone/i }),
    );

    await waitFor(() => {
      expect(resetSpy).toHaveBeenCalledWith(true);
      expect(stopTrack).toHaveBeenCalled();
      expect(screen.getByText("Allowed")).toBeInTheDocument();
    });
  });

  it("renders experimental live streaming toggle off by default and persists changes", async () => {
    vi.spyOn(api, "getVoiceStatus").mockResolvedValue({
      modelId: "parakeet-tdt-0.6b-v3-int8",
      modelName: "NVIDIA Parakeet TDT 0.6B v3 (INT8)",
      installed: true,
      loaded: false,
      downloading: false,
      downloadedBytes: 670_000_000,
      totalBytes: 670_000_000,
      sizeOnDiskBytes: 670_000_000,
      modelDir: "/tmp/parakeet",
    });

    const onUpdateSettings = vi.fn();
    render(
      <VoiceSettingsPanel
        settings={{
          ...((await import("../settings")).DEFAULT_SETTINGS),
          voiceLiveStreaming: false,
        }}
        onUpdateSettings={onUpdateSettings}
      />,
    );

    const toggle = screen.getByRole("switch", {
      name: /Live streaming transcription/i,
    });
    expect(toggle).toHaveAttribute("aria-checked", "false");
    expect(screen.getByText("Experimental")).toBeInTheDocument();

    fireEvent.click(toggle);
    expect(onUpdateSettings).toHaveBeenCalledWith({ voiceLiveStreaming: true });
  });

  it("renders the Parakeet startup preload toggle off by default and calls onUpdateSettings", async () => {
    vi.spyOn(api, "getVoiceStatus").mockResolvedValue(installed);
    const onUpdateSettings = vi.fn();
    render(
      <VoiceSettingsPanel
        settings={{ ...DEFAULT_SETTINGS, voicePrewarmModel: false }}
        onUpdateSettings={onUpdateSettings}
      />,
    );

    const toggle = screen.getByRole("switch", {
      name: /Preload NVIDIA Parakeet TDT 0.6B v3 \(INT8\) at startup/i,
    });
    expect(toggle).toHaveAttribute("aria-checked", "false");
    expect(
      screen.getByText(
        /Preloads the ~636 MB ONNX model into memory at app startup/i,
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/loads lazily on first dictation and unloads after 5 minutes idle/i),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/the switch is a no-op until it is installed/i),
    ).toBeInTheDocument();

    fireEvent.click(toggle);
    expect(onUpdateSettings).toHaveBeenCalledWith({ voicePrewarmModel: true });
  });

  it("persists the Parakeet startup preload toggle via settings storage when no update handler is provided", async () => {
    window.localStorage.clear();
    vi.spyOn(api, "getVoiceStatus").mockResolvedValue(installed);
    render(<VoiceSettingsPanel />);

    const toggle = screen.getByRole("switch", {
      name: /Preload NVIDIA Parakeet/i,
    });
    expect(toggle).toHaveAttribute("aria-checked", "false");

    fireEvent.click(toggle);
    expect(loadSettings().voicePrewarmModel).toBe(true);
    expect(toggle).toHaveAttribute("aria-checked", "true");

    fireEvent.click(toggle);
    expect(loadSettings().voicePrewarmModel).toBe(false);
    expect(toggle).toHaveAttribute("aria-checked", "false");
  });
});
