import { describe, expect, it, vi, beforeEach } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import VoiceSettingsPanel from "./VoiceSettingsPanel";
import * as api from "../api";
import * as backend from "../backend";
import type {
  VoiceLiveConfig,
  VoiceLiveKeyStatus,
  VoiceModelStatus,
} from "../types";

const defaultLiveConfig: VoiceLiveConfig = {
  enabled: false,
  provider: "gemini",
  model: "gemini-2.5-flash-native-audio-preview-09-2025",
  voice: "Puck",
  geminiSecretName: "GEMINI_API_KEY",
  openaiSecretName: "OPENAI_API_KEY",
  proactiveEvents: {
    permissions: true,
    questions: true,
    completions: true,
    errors: true,
    toolChatter: false,
  },
  idleTimeoutSeconds: 300,
  inputMode: "continuous",
};

const defaultKeyStatus: VoiceLiveKeyStatus = {
  gemini: {
    provider: "gemini",
    secretName: "GEMINI_API_KEY",
    configured: true,
    source: "secret_store",
  },
  openai: {
    provider: "openai",
    secretName: "OPENAI_API_KEY",
    configured: false,
    source: "none",
  },
};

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
    vi.spyOn(api, "getVoiceLiveConfig").mockResolvedValue(defaultLiveConfig);
    vi.spyOn(api, "getVoiceLiveKeyStatus").mockResolvedValue(defaultKeyStatus);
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

  it("loads and updates Live Voice Controller provider, key status, proactive events, input mode, and idle timeout", async () => {
    vi.spyOn(api, "getVoiceStatus").mockResolvedValue(installed);
    vi.spyOn(api, "getVoiceLiveConfig").mockResolvedValue(defaultLiveConfig);
    vi.spyOn(api, "getVoiceLiveKeyStatus").mockResolvedValue(defaultKeyStatus);
    const saveSpy = vi
      .spyOn(api, "saveVoiceLiveConfig")
      .mockImplementation(async (cfg) => cfg);
    const onVoiceLiveConfigChanged = vi.fn();

    render(
      <VoiceSettingsPanel
        onVoiceLiveConfigChanged={onVoiceLiveConfigChanged}
      />,
    );

    await waitFor(() => {
      expect(
        screen.getByText(/Key configured \(Helix Secrets\)/i),
      ).toBeInTheDocument();
    });

    // Disabled by default -> toggle Enable Live Voice Controller on
    const enableSwitch = screen.getByRole("switch", {
      name: "Enable Live Voice Controller",
    });
    expect(enableSwitch).toHaveAttribute("aria-checked", "false");
    expect(
      screen.getByText(/Live Voice Mode is disabled/i),
    ).toBeInTheDocument();

    fireEvent.click(enableSwitch);
    await waitFor(() => {
      expect(saveSpy).toHaveBeenCalledWith(
        expect.objectContaining({ enabled: true }),
      );
      expect(onVoiceLiveConfigChanged).toHaveBeenCalledWith(
        expect.objectContaining({ enabled: true }),
      );
      expect(enableSwitch).toHaveAttribute("aria-checked", "true");
    });

    // Switch provider to OpenAI -> updates model/voice defaults and shows missing key indicator
    const providerSelect = screen.getByLabelText("Live voice provider");
    fireEvent.change(providerSelect, { target: { value: "openai" } });

    await waitFor(() => {
      expect(saveSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          provider: "openai",
          model: "gpt-realtime",
          voice: "alloy",
        }),
      );
      expect(screen.getByText("API key missing")).toBeInTheDocument();
      expect(onVoiceLiveConfigChanged).toHaveBeenCalledWith(
        expect.objectContaining({ provider: "openai" }),
      );
    });

    // Change input mode to push_to_talk
    fireEvent.change(screen.getByLabelText("Live voice input mode"), {
      target: { value: "push_to_talk" },
    });
    await waitFor(() => {
      expect(saveSpy).toHaveBeenCalledWith(
        expect.objectContaining({ inputMode: "push_to_talk" }),
      );
    });

    // Toggle proactive event: Routine tool chatter
    const chatterSwitch = screen.getByRole("switch", {
      name: "Routine tool chatter",
    });
    expect(chatterSwitch).toHaveAttribute("aria-checked", "false");
    fireEvent.click(chatterSwitch);
    await waitFor(() => {
      expect(saveSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          proactiveEvents: expect.objectContaining({ toolChatter: true }),
        }),
      );
    });

    // Update idle timeout
    const timeoutInput = screen.getByLabelText("Idle auto-sleep timeout");
    fireEvent.change(timeoutInput, { target: { value: "600" } });
    fireEvent.blur(timeoutInput);
    await waitFor(() => {
      expect(saveSpy).toHaveBeenCalledWith(
        expect.objectContaining({ idleTimeoutSeconds: 600 }),
      );
    });
  });
});
