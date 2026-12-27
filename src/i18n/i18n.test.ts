import { afterEach, beforeEach, describe, expect, it } from "vitest";
import i18n, {
  I18N_NAMESPACES,
  LANGUAGE_STORAGE_KEY,
  getLanguagePreference,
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

  it("loads all namespaces for en and zh-CN with full key parity and matching placeholders", () => {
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
    ]);

    for (const ns of I18N_NAMESPACES) {
      const enCatalog = resources.en[ns] as unknown as JsonObject;
      const zhCatalog = resources["zh-CN"][ns] as unknown as JsonObject;

      const enEntries = flattenKeys(enCatalog);
      const zhEntries = flattenKeys(zhCatalog);

      expect(enEntries.size).toBeGreaterThan(0);
      expect(zhEntries.size).toBeGreaterThan(0);

      for (const [key, enValue] of enEntries.entries()) {
        expect(
          zhEntries.has(key),
          `zh-CN/${ns}.json is missing key "${key}" present in en/${ns}.json`,
        ).toBe(true);

        const zhValue = zhEntries.get(key)!;
        expect(
          zhValue.trim().length,
          `zh-CN/${ns}.json has empty translation for "${key}"`,
        ).toBeGreaterThan(0);
        expect(
          extractPlaceholders(zhValue),
          `Placeholder mismatch for ${ns}:${key} (en: "${enValue}", zh-CN: "${zhValue}")`,
        ).toEqual(extractPlaceholders(enValue));
      }

      for (const [key] of zhEntries.entries()) {
        expect(
          enEntries.has(key),
          `zh-CN/${ns}.json contains unknown key "${key}" not present in en/${ns}.json`,
        ).toBe(true);
      }
    }
  });

  it("resolves system locales cleanly (zh* -> zh-CN, others -> en)", () => {
    expect(resolveSystemLocale("zh")).toBe("zh-CN");
    expect(resolveSystemLocale("zh-CN")).toBe("zh-CN");
    expect(resolveSystemLocale("zh-Hans-CN")).toBe("zh-CN");
    expect(resolveSystemLocale("zh-TW")).toBe("zh-CN");
    expect(resolveSystemLocale("en-US")).toBe("en");
    expect(resolveSystemLocale("fr-FR")).toBe("en");
    expect(resolveSystemLocale("")).toBe("en");
    expect(resolveSystemLocale(null)).toBe("en");

    expect(resolveLocale("auto", "zh-CN")).toBe("zh-CN");
    expect(resolveLocale("auto", "en-GB")).toBe("en");
    expect(resolveLocale("en", "zh-CN")).toBe("en");
    expect(resolveLocale("zh-CN", "en-US")).toBe("zh-CN");
  });

  it("switches between en, zh-CN, and auto while persisting and updating document.documentElement.lang", async () => {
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

    const resolvedAutoZh = await setLanguagePreference("auto", "zh-CN");
    expect(resolvedAutoZh).toBe("zh-CN");
    expect(i18n.language).toBe("zh-CN");
    expect(document.documentElement.lang).toBe("zh-CN");
    expect(getLanguagePreference()).toBe("auto");
    expect(window.localStorage.getItem(LANGUAGE_STORAGE_KEY)).toBe("auto");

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

  it("falls back cleanly to English when a key is missing in zh-CN", async () => {
    i18n.addResource("en", "common", "__testFallbackOnly__", "English fallback text");
    try {
      await setLanguagePreference("zh-CN");
      expect(i18n.language).toBe("zh-CN");
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      expect(i18n.t("__testFallbackOnly__" as any)).toBe("English fallback text");
    } finally {
      const bundle = i18n.getResourceBundle("en", "common") as Record<string, unknown>;
      delete bundle.__testFallbackOnly__;
    }
  });
});
