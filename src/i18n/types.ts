import type common from "../locales/en/common.json";
import type navigation from "../locales/en/navigation.json";
import type settings from "../locales/en/settings.json";
import type chat from "../locales/en/chat.json";

export interface I18nResources {
  common: typeof common;
  navigation: typeof navigation;
  settings: typeof settings;
  chat: typeof chat;
}

export type I18nNamespace = keyof I18nResources;

declare module "i18next" {
  interface CustomTypeOptions {
    defaultNS: "common";
    fallbackNS: "common";
    resources: I18nResources;
  }
}
