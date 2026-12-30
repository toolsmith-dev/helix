import { afterEach, beforeEach, describe, expect, it } from "vitest";
import i18n, {
  I18N_NAMESPACES,
  LANGUAGE_STORAGE_KEY,
  SUPPORTED_LOCALES,
  getLanguagePreference,
  getLocaleNativeName,
  loadLanguagePreference,
  resolveLocale,
  resolveSystemLocale,
  resources,
  setLanguagePreference,
} from "./index";

type JsonValue = string | number | boolean | null | JsonObject | JsonValue[];
interface JsonObject {
  [key: string]: JsonValue;
}

function flattenKeys(
  obj: JsonObject,
  prefix = "",
): Map<string, string> {
  const out = new Map<string, string>();
  for (const [key, value] of Object.entries(obj)) {
    const fullKey = prefix ? `${prefix}.${key}` : key;
    if (typeof value === "string") {
      out.set(fullKey, value);
    } else if (value && typeof value === "object" && !Array.isArray(value)) {
      for (const [nestedKey, nestedVal] of flattenKeys(value, fullKey)) {
        out.set(nestedKey, nestedVal);
      }
    }
  }
  return out;
}

function extractPlaceholders(template: string): string[] {
  const matches = template.matchAll(/\{\{\s*([^}\s]+)\s*\}\}/g);
  return Array.from(new Set(Array.from(matches, (m) => m[1]))).sort();
}

describe("i18n foundation", () => {
  beforeEach(async () => {
    window.localStorage.removeItem(LANGUAGE_STORAGE_KEY);
    await setLanguagePreference("en");
  });

  afterEach(async () => {
    window.localStorage.removeItem(LANGUAGE_STORAGE_KEY);
    await setLanguagePreference("en");
  });

  it("loads all 12 namespaces for all 5 locales with 100% key parity and matching placeholders", () => {
    expect(SUPPORTED_LOCALES).toEqual(["en", "zh-CN", "es", "de", "fr"]);
    expect(I18N_NAMESPACES).toEqual([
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
    ]);

    const nonEnglishLocales = SUPPORTED_LOCALES.filter((l) => l !== "en");

    for (const ns of I18N_NAMESPACES) {
      const enCatalog = resources.en[ns] as unknown as JsonObject;
      const enEntries = flattenKeys(enCatalog);
      expect(enEntries.size).toBeGreaterThan(0);

      for (const locale of nonEnglishLocales) {
        const localeCatalog = resources[locale][ns] as unknown as JsonObject;
        const localeEntries = flattenKeys(localeCatalog);

        expect(localeEntries.size).toBe(enEntries.size);

        for (const [key, enValue] of enEntries.entries()) {
          expect(
            localeEntries.has(key),
            `${locale}/${ns}.json is missing key "${key}" present in en/${ns}.json`,
          ).toBe(true);

          const localeValue = localeEntries.get(key)!;
          expect(
            localeValue.trim().length,
            `${locale}/${ns}.json has empty translation for "${key}"`,
          ).toBeGreaterThan(0);
          expect(
            extractPlaceholders(localeValue),
            `Placeholder mismatch for ${ns}:${key} (en: "${enValue}", ${locale}: "${localeValue}")`,
          ).toEqual(extractPlaceholders(enValue));
        }

        for (const [key] of localeEntries.entries()) {
          expect(
            enEntries.has(key),
            `${locale}/${ns}.json contains unknown key "${key}" not present in en/${ns}.json`,
          ).toBe(true);
        }
      }
    }
  });

  it("resolves system locales cleanly (zh* -> zh-CN, es* -> es, de* -> de, fr* -> fr, others -> en)", () => {
    expect(resolveSystemLocale("zh")).toBe("zh-CN");
    expect(resolveSystemLocale("zh-CN")).toBe("zh-CN");
    expect(resolveSystemLocale("zh-Hans-CN")).toBe("zh-CN");
    expect(resolveSystemLocale("zh-TW")).toBe("zh-CN");

    expect(resolveSystemLocale("es")).toBe("es");
    expect(resolveSystemLocale("es-ES")).toBe("es");
    expect(resolveSystemLocale("es-MX")).toBe("es");
    expect(resolveSystemLocale("ES-419")).toBe("es");

    expect(resolveSystemLocale("de")).toBe("de");
    expect(resolveSystemLocale("de-DE")).toBe("de");
    expect(resolveSystemLocale("de-AT")).toBe("de");
    expect(resolveSystemLocale("de-CH")).toBe("de");

    expect(resolveSystemLocale("fr")).toBe("fr");
    expect(resolveSystemLocale("fr-FR")).toBe("fr");
    expect(resolveSystemLocale("fr-CA")).toBe("fr");
    expect(resolveSystemLocale("FR-BE")).toBe("fr");

    expect(resolveSystemLocale("en-US")).toBe("en");
    expect(resolveSystemLocale("ja-JP")).toBe("en");
    expect(resolveSystemLocale("pt-BR")).toBe("en");
    expect(resolveSystemLocale("")).toBe("en");
    expect(resolveSystemLocale(null)).toBe("en");

    expect(resolveLocale("auto", "zh-CN")).toBe("zh-CN");
    expect(resolveLocale("auto", "es-MX")).toBe("es");
    expect(resolveLocale("auto", "de-DE")).toBe("de");
    expect(resolveLocale("auto", "fr-FR")).toBe("fr");
    expect(resolveLocale("auto", "en-GB")).toBe("en");

    expect(resolveLocale("en", "zh-CN")).toBe("en");
    expect(resolveLocale("zh-CN", "en-US")).toBe("zh-CN");
    expect(resolveLocale("es", "en-US")).toBe("es");
    expect(resolveLocale("de", "en-US")).toBe("de");
    expect(resolveLocale("fr", "en-US")).toBe("fr");

    expect(getLocaleNativeName("en")).toBe("English");
    expect(getLocaleNativeName("zh-CN")).toBe("简体中文");
    expect(getLocaleNativeName("es")).toBe("Español");
    expect(getLocaleNativeName("de")).toBe("Deutsch");
    expect(getLocaleNativeName("fr")).toBe("Français");
  });

  it("switches live across en, zh-CN, es, de, fr, and auto while persisting and updating document.documentElement.lang", async () => {
    const resolvedZh = await setLanguagePreference("zh-CN");
    expect(resolvedZh).toBe("zh-CN");
    expect(i18n.language).toBe("zh-CN");
    expect(document.documentElement.lang).toBe("zh-CN");
    expect(getLanguagePreference()).toBe("zh-CN");
    expect(loadLanguagePreference()).toBe("zh-CN");
    expect(window.localStorage.getItem(LANGUAGE_STORAGE_KEY)).toBe("zh-CN");
    expect(i18n.t("settings:title")).toBe("设置");
    expect(i18n.t("captain:workstreams.title")).toBe("活跃工作流");
    expect(i18n.t("teamwork:presetModal.titleCreate")).toBe("新建团队预设");
    expect(i18n.t("missionControl:header.title")).toBe("任务控制台");
    expect(i18n.t("inbox:header.title")).toBe("收件箱");
    expect(i18n.t("git:pullRequests.header.title")).toBe("拉取请求");
    expect(i18n.t("git:diffReview.commit.commit")).toBe("提交");
    expect(i18n.t("settings:automations.title")).toBe("自动化与 Webhook");
    expect(i18n.t("workspace:screen.controls.takeControl")).toBe("接管控制");
    expect(i18n.t("workspace:files.contextMenu.showInFileExplorer")).toBe(
      "在文件资源管理器中显示",
    );
    expect(i18n.t("modals:firstRun.title")).toBe("设置 Helix");
    expect(i18n.t("modals:projectCreate.title")).toBe("创建项目");
    expect(i18n.t("chat:composer.stop")).toBe("停止");
    expect(i18n.t("chat:workingStatus.thinking")).toBe("正在思考…");
    expect(i18n.t("workflows:picker.tabs.workflows")).toBe("工作流");

    const resolvedEs = await setLanguagePreference("es");
    expect(resolvedEs).toBe("es");
    expect(i18n.language).toBe("es");
    expect(document.documentElement.lang).toBe("es");
    expect(getLanguagePreference()).toBe("es");
    expect(window.localStorage.getItem(LANGUAGE_STORAGE_KEY)).toBe("es");
    expect(i18n.t("settings:title")).toBe("Configuración");
    expect(i18n.t("captain:workstreams.title")).toBe("Flujos de trabajo activos");
    expect(i18n.t("inbox:header.title")).toBe("Bandeja de entrada");
    expect(i18n.t("modals:firstRun.title")).toBe("Configurar Helix");
    expect(i18n.t("chat:composer.stop")).toBe("Detener");
    expect(i18n.t("chat:workingStatus.working")).toBe("Trabajando…");
    expect(i18n.t("workflows:picker.tabs.workflows")).toBe("Flujos");

    const resolvedDe = await setLanguagePreference("de");
    expect(resolvedDe).toBe("de");
    expect(i18n.language).toBe("de");
    expect(document.documentElement.lang).toBe("de");
    expect(getLanguagePreference()).toBe("de");
    expect(window.localStorage.getItem(LANGUAGE_STORAGE_KEY)).toBe("de");
    expect(i18n.t("settings:title")).toBe("Einstellungen");
    expect(i18n.t("captain:workstreams.title")).toBe("Aktive Workstreams");
    expect(i18n.t("inbox:header.title")).toBe("Posteingang");
    expect(i18n.t("modals:firstRun.title")).toBe("Helix einrichten");
    expect(i18n.t("chat:composer.stop")).toBe("Stopp");
    expect(i18n.t("chat:workingStatus.responding")).toBe("Antwortet…");
    expect(i18n.t("workflows:picker.tabs.workflows")).toBe("Workflows");

    const resolvedFr = await setLanguagePreference("fr");
    expect(resolvedFr).toBe("fr");
    expect(i18n.language).toBe("fr");
    expect(document.documentElement.lang).toBe("fr");
    expect(getLanguagePreference()).toBe("fr");
    expect(window.localStorage.getItem(LANGUAGE_STORAGE_KEY)).toBe("fr");
    expect(i18n.t("settings:title")).toBe("Paramètres");
    expect(i18n.t("captain:workstreams.title")).toBe("Flux de travail actifs");
    expect(i18n.t("inbox:header.title")).toBe("Boîte de réception");
    expect(i18n.t("modals:firstRun.title")).toBe("Configurer Helix");
    expect(i18n.t("chat:composer.stop")).toBe("Arrêter");
    expect(i18n.t("chat:workingStatus.runningTool")).toBe("Exécution de l'outil…");
    expect(i18n.t("workflows:picker.tabs.workflows")).toBe("Workflows");

    const resolvedAutoZh = await setLanguagePreference("auto", "zh-CN");
    expect(resolvedAutoZh).toBe("zh-CN");
    expect(i18n.language).toBe("zh-CN");
    expect(document.documentElement.lang).toBe("zh-CN");
    expect(getLanguagePreference()).toBe("auto");
    expect(window.localStorage.getItem(LANGUAGE_STORAGE_KEY)).toBe("auto");

    const resolvedAutoEs = await setLanguagePreference("auto", "es-ES");
    expect(resolvedAutoEs).toBe("es");
    expect(i18n.language).toBe("es");
    expect(document.documentElement.lang).toBe("es");

    const resolvedAutoDe = await setLanguagePreference("auto", "de-DE");
    expect(resolvedAutoDe).toBe("de");
    expect(i18n.language).toBe("de");
    expect(document.documentElement.lang).toBe("de");

    const resolvedAutoFr = await setLanguagePreference("auto", "fr-FR");
    expect(resolvedAutoFr).toBe("fr");
    expect(i18n.language).toBe("fr");
    expect(document.documentElement.lang).toBe("fr");

    const resolvedAutoEn = await setLanguagePreference("auto", "en-US");
    expect(resolvedAutoEn).toBe("en");
    expect(i18n.language).toBe("en");
    expect(document.documentElement.lang).toBe("en");
    expect(i18n.t("settings:title")).toBe("Settings");

    const resolvedEn = await setLanguagePreference("en");
    expect(resolvedEn).toBe("en");
    expect(i18n.language).toBe("en");
    expect(document.documentElement.lang).toBe("en");
    expect(getLanguagePreference()).toBe("en");
  });

  it("provides fallback settings and skip-reason copy in all five locales", () => {
    const locales = ["en", "zh-CN", "es", "de", "fr"] as const;
    const skipReasonKeys = [
      "autoFallbackDisabled",
      "sessionFallbackDisabled",
      "noChainForAgent",
      "triggerDisabled",
      "failureNotClassified",
      "remoteWorkerSession",
      "handoffFailed",
      "candidatesExhausted",
    ];
    const chatFallbackKeys = [
      "skippedChip",
      "skippedChipWithDetail",
      "skippedTooltip",
      "skippedTooltipWithDetail",
      "disabledChip",
      "disabledTooltip",
    ];
    const settingsFallbackKeys = [
      "chainHeading",
      "statusActive",
      "statusInertWithReason",
      "inertReasonFallbackOff",
      "inertReasonNoTriggers",
      "inertReasonAgentUnavailable",
      "missingTargetWarning",
      "unknownAgent",
      "autoEnabledNotice",
      "autoEnabledNoticeDismiss",
      "sourceAgentLabel",
      "sourceAgentHint",
      "targetAgentLabel",
      "targetAgentHint",
      "targetModelLabel",
    ];

    for (const locale of locales) {
      const chat = resources[locale].chat as unknown as JsonObject;
      const chatFallback = chat.fallback as JsonObject;
      const skipReasons = chatFallback.skipReasons as JsonObject;
      for (const key of chatFallbackKeys) {
        expect(
          typeof chatFallback[key],
          `${locale}/chat.json fallback.${key}`,
        ).toBe("string");
        expect(
          (chatFallback[key] as string).trim().length,
          `${locale}/chat.json fallback.${key} is empty`,
        ).toBeGreaterThan(0);
      }
      for (const key of skipReasonKeys) {
        expect(
          typeof skipReasons[key],
          `${locale}/chat.json fallback.skipReasons.${key}`,
        ).toBe("string");
        expect(
          (skipReasons[key] as string).trim().length,
          `${locale}/chat.json fallback.skipReasons.${key} is empty`,
        ).toBeGreaterThan(0);
      }

      const settings = resources[locale].settings as unknown as JsonObject;
      const settingsChat = settings.chat as JsonObject;
      const modelFallback = settingsChat.modelFallback as JsonObject;
      for (const key of settingsFallbackKeys) {
        expect(
          typeof modelFallback[key],
          `${locale}/settings.json chat.modelFallback.${key}`,
        ).toBe("string");
        expect(
          (modelFallback[key] as string).trim().length,
          `${locale}/settings.json chat.modelFallback.${key} is empty`,
        ).toBeGreaterThan(0);
      }
      expect(
        typeof (modelFallback.triggers as JsonObject).providerUnavailable,
        `${locale}/settings.json chat.modelFallback.triggers.providerUnavailable`,
      ).toBe("string");
    }
  });

  it("falls back cleanly to English when a key is missing in non-English locales", async () => {
    i18n.addResource("en", "common", "__testFallbackOnly__", "English fallback text");
    try {
      for (const locale of ["zh-CN", "es", "de", "fr"] as const) {
        await setLanguagePreference(locale);
        expect(i18n.language).toBe(locale);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        expect(i18n.t("__testFallbackOnly__" as any)).toBe("English fallback text");
      }
    } finally {
      const bundle = i18n.getResourceBundle("en", "common") as Record<string, unknown>;
      delete bundle.__testFallbackOnly__;
    }
  });
});
