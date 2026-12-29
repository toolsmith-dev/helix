import { useSyncExternalStore } from "react";
import i18n from "i18next";
import { initReactI18next } from "react-i18next";

import enCommon from "../locales/en/common.json";
import enNavigation from "../locales/en/navigation.json";
import enSettings from "../locales/en/settings.json";
import enChat from "../locales/en/chat.json";
import enCaptain from "../locales/en/captain.json";
import enTeamwork from "../locales/en/teamwork.json";
import enMissionControl from "../locales/en/missionControl.json";
import enInbox from "../locales/en/inbox.json";
import enGit from "../locales/en/git.json";
import enWorkspace from "../locales/en/workspace.json";
import enModals from "../locales/en/modals.json";
import enWorkflows from "../locales/en/workflows.json";

import zhCNCommon from "../locales/zh-CN/common.json";
import zhCNNavigation from "../locales/zh-CN/navigation.json";
import zhCNSettings from "../locales/zh-CN/settings.json";
import zhCNChat from "../locales/zh-CN/chat.json";
import zhCNCaptain from "../locales/zh-CN/captain.json";
import zhCNTeamwork from "../locales/zh-CN/teamwork.json";
import zhCNMissionControl from "../locales/zh-CN/missionControl.json";
import zhCNInbox from "../locales/zh-CN/inbox.json";
import zhCNGit from "../locales/zh-CN/git.json";
import zhCNWorkspace from "../locales/zh-CN/workspace.json";
import zhCNModals from "../locales/zh-CN/modals.json";
import zhCNWorkflows from "../locales/zh-CN/workflows.json";

import esCommon from "../locales/es/common.json";
import esNavigation from "../locales/es/navigation.json";
import esSettings from "../locales/es/settings.json";
import esChat from "../locales/es/chat.json";
import esCaptain from "../locales/es/captain.json";
import esTeamwork from "../locales/es/teamwork.json";
import esMissionControl from "../locales/es/missionControl.json";
import esInbox from "../locales/es/inbox.json";
import esGit from "../locales/es/git.json";
import esWorkspace from "../locales/es/workspace.json";
import esModals from "../locales/es/modals.json";
import esWorkflows from "../locales/es/workflows.json";

import deCommon from "../locales/de/common.json";
import deNavigation from "../locales/de/navigation.json";
import deSettings from "../locales/de/settings.json";
import deChat from "../locales/de/chat.json";
import deCaptain from "../locales/de/captain.json";
import deTeamwork from "../locales/de/teamwork.json";
import deMissionControl from "../locales/de/missionControl.json";
import deInbox from "../locales/de/inbox.json";
import deGit from "../locales/de/git.json";
import deWorkspace from "../locales/de/workspace.json";
import deModals from "../locales/de/modals.json";
import deWorkflows from "../locales/de/workflows.json";

import frCommon from "../locales/fr/common.json";
import frNavigation from "../locales/fr/navigation.json";
import frSettings from "../locales/fr/settings.json";
import frChat from "../locales/fr/chat.json";
import frCaptain from "../locales/fr/captain.json";
import frTeamwork from "../locales/fr/teamwork.json";
import frMissionControl from "../locales/fr/missionControl.json";
import frInbox from "../locales/fr/inbox.json";
import frGit from "../locales/fr/git.json";
import frWorkspace from "../locales/fr/workspace.json";
import frModals from "../locales/fr/modals.json";
import frWorkflows from "../locales/fr/workflows.json";

import type { I18nNamespace } from "./types";

export const LANGUAGE_STORAGE_KEY = "helix_language";

export const SUPPORTED_LOCALES = ["en", "zh-CN", "es", "de", "fr"] as const;
export type SupportedLocale = (typeof SUPPORTED_LOCALES)[number];
export type LanguagePreference = "auto" | SupportedLocale;

export const FALLBACK_LOCALE: SupportedLocale = "en";

export const I18N_NAMESPACES: readonly I18nNamespace[] = [
  "common",
  "navigation",
  "settings",
  "chat",
  "captain",
  "teamwork",
  "missionControl",
  "inbox",
  "git",
  "workspace",
  "modals",
  "workflows",
] as const;

export const resources = {
  en: {
    common: enCommon,
    navigation: enNavigation,
    settings: enSettings,
    chat: enChat,
    captain: enCaptain,
    teamwork: enTeamwork,
    missionControl: enMissionControl,
    inbox: enInbox,
    git: enGit,
    workspace: enWorkspace,
    modals: enModals,
    workflows: enWorkflows,
  },
  "zh-CN": {
    common: zhCNCommon,
    navigation: zhCNNavigation,
    settings: zhCNSettings,
    chat: zhCNChat,
    captain: zhCNCaptain,
    teamwork: zhCNTeamwork,
    missionControl: zhCNMissionControl,
    inbox: zhCNInbox,
    git: zhCNGit,
    workspace: zhCNWorkspace,
    modals: zhCNModals,
    workflows: zhCNWorkflows,
  },
  es: {
    common: esCommon,
    navigation: esNavigation,
    settings: esSettings,
    chat: esChat,
    captain: esCaptain,
    teamwork: esTeamwork,
    missionControl: esMissionControl,
    inbox: esInbox,
    git: esGit,
    workspace: esWorkspace,
    modals: esModals,
    workflows: esWorkflows,
  },
  de: {
    common: deCommon,
    navigation: deNavigation,
    settings: deSettings,
    chat: deChat,
    captain: deCaptain,
    teamwork: deTeamwork,
    missionControl: deMissionControl,
    inbox: deInbox,
    git: deGit,
    workspace: deWorkspace,
    modals: deModals,
    workflows: deWorkflows,
  },
  fr: {
    common: frCommon,
    navigation: frNavigation,
    settings: frSettings,
    chat: frChat,
    captain: frCaptain,
    teamwork: frTeamwork,
    missionControl: frMissionControl,
    inbox: frInbox,
    git: frGit,
    workspace: frWorkspace,
    modals: frModals,
    workflows: frWorkflows,
  },
} as const;

export function isSupportedLocale(value: unknown): value is SupportedLocale {
  return (
    typeof value === "string" &&
    (SUPPORTED_LOCALES as readonly string[]).includes(value)
  );
}

export function isLanguagePreference(
  value: unknown,
): value is LanguagePreference {
  return value === "auto" || isSupportedLocale(value);
}

function getBrowserLanguage(): string | null {
  if (typeof navigator === "undefined") return null;
  if (Array.isArray(navigator.languages) && navigator.languages.length > 0) {
    const first = navigator.languages.find(
      (lang) => typeof lang === "string" && lang.trim().length > 0,
    );
    if (first) return first;
  }
  return typeof navigator.language === "string" ? navigator.language : null;
}

export function resolveSystemLocale(navLang?: string | null): SupportedLocale {
  const candidate = (navLang ?? getBrowserLanguage() ?? "").trim().toLowerCase();
  if (candidate.startsWith("zh")) {
    return "zh-CN";
  }
  if (candidate.startsWith("es")) {
    return "es";
  }
  if (candidate.startsWith("de")) {
    return "de";
  }
  if (candidate.startsWith("fr")) {
    return "fr";
  }
  return FALLBACK_LOCALE;
}

export function resolveLocale(
  preference: LanguagePreference,
  navLang?: string | null,
): SupportedLocale {
  if (preference === "auto") {
    return resolveSystemLocale(navLang);
  }
  return isSupportedLocale(preference) ? preference : FALLBACK_LOCALE;
}

export function loadLanguagePreference(): LanguagePreference {
  if (typeof window === "undefined") return "auto";
  try {
    const raw = window.localStorage.getItem(LANGUAGE_STORAGE_KEY);
    if (isLanguagePreference(raw)) {
      return raw;
    }
  } catch {
    // Ignore storage access errors in restricted environments
  }
  return "auto";
}

function persistLanguagePreference(preference: LanguagePreference): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(LANGUAGE_STORAGE_KEY, preference);
  } catch {
    // Ignore storage quota / privacy errors
  }
}

export function applyDocumentLang(locale: SupportedLocale): void {
  if (typeof document !== "undefined" && document.documentElement) {
    document.documentElement.lang = locale;
  }
}

let currentPreference: LanguagePreference = loadLanguagePreference();
const preferenceListeners = new Set<() => void>();

function notifyPreferenceListeners(): void {
  for (const listener of preferenceListeners) {
    listener();
  }
}

export function getLanguagePreference(): LanguagePreference {
  return currentPreference;
}

export function subscribeLanguagePreference(listener: () => void): () => void {
  preferenceListeners.add(listener);
  return () => {
    preferenceListeners.delete(listener);
  };
}

export function useLanguagePreference(): LanguagePreference {
  return useSyncExternalStore(
    subscribeLanguagePreference,
    getLanguagePreference,
    () => "auto",
  );
}

export async function setLanguagePreference(
  preference: LanguagePreference,
  navLang?: string | null,
): Promise<SupportedLocale> {
  const normalized: LanguagePreference = isLanguagePreference(preference)
    ? preference
    : "auto";
  currentPreference = normalized;
  persistLanguagePreference(normalized);
  const resolved = resolveLocale(normalized, navLang);
  await i18n.changeLanguage(resolved);
  applyDocumentLang(resolved);
  notifyPreferenceListeners();
  return resolved;
}

export function getLocaleNativeName(locale: SupportedLocale): string {
  switch (locale) {
    case "zh-CN":
      return "简体中文";
    case "es":
      return "Español";
    case "de":
      return "Deutsch";
    case "fr":
      return "Français";
    case "en":
    default:
      return "English";
  }
}

const initialLocale = resolveLocale(currentPreference);

if (!i18n.isInitialized) {
  void i18n.use(initReactI18next).init({
    resources,
    lng: initialLocale,
    fallbackLng: FALLBACK_LOCALE,
    supportedLngs: [...SUPPORTED_LOCALES],
    ns: [...I18N_NAMESPACES],
    defaultNS: "common",
    fallbackNS: "common",
    interpolation: {
      escapeValue: false,
    },
    returnNull: false,
    returnEmptyString: false,
    initAsync: false,
    react: {
      useSuspense: false,
    },
  });
}

applyDocumentLang(initialLocale);

i18n.on("languageChanged", (lng) => {
  const resolved: SupportedLocale = isSupportedLocale(lng)
    ? lng
    : resolveSystemLocale(lng);
  applyDocumentLang(resolved);
});

export default i18n;
