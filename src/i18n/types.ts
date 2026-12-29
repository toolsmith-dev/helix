import type common from "../locales/en/common.json";
import type navigation from "../locales/en/navigation.json";
import type settings from "../locales/en/settings.json";
import type chat from "../locales/en/chat.json";
import type captain from "../locales/en/captain.json";
import type teamwork from "../locales/en/teamwork.json";
import type missionControl from "../locales/en/missionControl.json";
import type inbox from "../locales/en/inbox.json";
import type git from "../locales/en/git.json";
import type workspace from "../locales/en/workspace.json";
import type modals from "../locales/en/modals.json";
import type workflows from "../locales/en/workflows.json";

export interface I18nResources {
  common: typeof common;
  navigation: typeof navigation;
  settings: typeof settings;
  chat: typeof chat;
  captain: typeof captain;
  teamwork: typeof teamwork;
  missionControl: typeof missionControl;
  inbox: typeof inbox;
  git: typeof git;
  workspace: typeof workspace;
  modals: typeof modals;
  workflows: typeof workflows;
}

export type I18nNamespace = keyof I18nResources;

declare module "i18next" {
  interface CustomTypeOptions {
    defaultNS: "common";
    fallbackNS: "common";
    resources: I18nResources;
  }
}
