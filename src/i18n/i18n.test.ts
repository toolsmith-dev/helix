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

  it("loads all namespaces for en and zh-CN with valid zh-CN subset and matching placeholders", () => {
    for (const ns of I18N_NAMESPACES) {
      const enCatalog = resources.en[ns] as unknown as JsonObject;
      const zhCatalog = resources["zh-CN"][ns] as unknown as JsonObject;

      const enEntries = flattenKeys(enCatalog);
      const zhEntries = flattenKeys(zhCatalog);

      expect(enEntries.size).toBeGreaterThan(0);
      expect(zhEntries.size).toBeGreaterThan(0);

      for (const [key, zhValue] of zhEntries.entries()) {
        expect(
          enEntries.has(key),
          `zh-CN/${ns}.json contains unknown key "${key}" not present in en/${ns}.json`,
        ).toBe(true);

        const enValue = enEntries.get(key)!;
        expect(
          extractPlaceholders(zhValue),
          `Placeholder mismatch for ${ns}:${key} (en: "${enValue}", zh-CN: "${zhValue}")`,
        ).toEqual(extractPlaceholders(enValue));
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
