import {
  Bot,
  Code2,
  Compass,
  ScanSearch,
  ShieldCheck,
} from "lucide-react";

export interface RoleVisualMeta {
  Icon: typeof Compass;
  dotClass: string;
  dotColorClass: string;
  iconBgClass: string;
  activeCardClass: string;
  activePillClass: string;
}

export function getRoleVisualMeta(roleKey: string): RoleVisualMeta {
  const key = roleKey.toLowerCase();
  const plannerStyle: RoleVisualMeta = {
    Icon: Compass,
    dotClass: "bg-violet-500 ring-violet-500/25",
    dotColorClass: "bg-violet-500",
    iconBgClass:
      "bg-violet-500/15 text-violet-600 dark:text-violet-400 border-violet-500/30",
    activeCardClass: "border-violet-500/50 bg-violet-500/5",
    activePillClass:
      "border-violet-500/60 bg-violet-500/15 text-violet-700 dark:text-violet-300",
  };
  const implementerStyle: RoleVisualMeta = {
    Icon: Code2,
    dotClass: "bg-sky-500 ring-sky-500/25",
    dotColorClass: "bg-sky-500",
    iconBgClass:
      "bg-sky-500/15 text-sky-600 dark:text-sky-400 border-sky-500/30",
    activeCardClass: "border-sky-500/50 bg-sky-500/5",
    activePillClass:
      "border-sky-500/60 bg-sky-500/15 text-sky-700 dark:text-sky-300",
  };
  const testerStyle: RoleVisualMeta = {
    Icon: ShieldCheck,
    dotClass: "bg-emerald-500 ring-emerald-500/25",
    dotColorClass: "bg-emerald-500",
    iconBgClass:
      "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border-emerald-500/30",
    activeCardClass: "border-emerald-500/50 bg-emerald-500/5",
    activePillClass:
      "border-emerald-500/60 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
  };
  const reviewerStyle: RoleVisualMeta = {
    Icon: ScanSearch,
    dotClass: "bg-amber-500 ring-amber-500/25",
    dotColorClass: "bg-amber-500",
    iconBgClass:
      "bg-amber-500/15 text-amber-600 dark:text-amber-400 border-amber-500/30",
    activeCardClass: "border-amber-500/50 bg-amber-500/5",
    activePillClass:
      "border-amber-500/60 bg-amber-500/15 text-amber-700 dark:text-amber-300",
  };

  switch (key) {
    case "planner":
      return plannerStyle;
    case "implementer":
      return implementerStyle;
    case "tester":
      return testerStyle;
    case "reviewer":
      return reviewerStyle;
    default:
      if (/plan|architect|producer|design/.test(key)) return plannerStyle;
      if (/test|qa|playtest|verify/.test(key)) return testerStyle;
      if (/review|audit|critic/.test(key)) return reviewerStyle;
      if (/implement|engineer|dev|code|gameplay|system/.test(key)) {
        return implementerStyle;
      }
      return {
        Icon: Bot,
        dotClass: "bg-primary ring-primary/25",
        dotColorClass: "bg-primary",
        iconBgClass: "bg-primary/15 text-primary border-primary/30",
        activeCardClass: "border-primary/50 bg-primary/5",
        activePillClass: "border-primary/60 bg-primary/15 text-primary",
      };
  }
}
