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
    dotClass: "bg-loop ring-loop/25",
    dotColorClass: "bg-loop",
    iconBgClass: "bg-loop/15 text-loop border-loop/30",
    activeCardClass: "border-loop/50 bg-loop/5",
    activePillClass: "border-loop/60 bg-loop/15 text-loop",
  };
  const implementerStyle: RoleVisualMeta = {
    Icon: Code2,
    dotClass: "bg-info ring-info/25",
    dotColorClass: "bg-info",
    iconBgClass: "bg-info/15 text-info border-info/30",
    activeCardClass: "border-info/50 bg-info/5",
    activePillClass: "border-info/60 bg-info/15 text-info",
  };
  const testerStyle: RoleVisualMeta = {
    Icon: ShieldCheck,
    dotClass: "bg-success ring-success/25",
    dotColorClass: "bg-success",
    iconBgClass: "bg-success/15 text-success border-success/30",
    activeCardClass: "border-success/50 bg-success/5",
    activePillClass: "border-success/60 bg-success/15 text-success",
  };
  const reviewerStyle: RoleVisualMeta = {
    Icon: ScanSearch,
    dotClass: "bg-warning ring-warning/25",
    dotColorClass: "bg-warning",
    iconBgClass: "bg-warning/15 text-warning border-warning/30",
    activeCardClass: "border-warning/50 bg-warning/5",
    activePillClass: "border-warning/60 bg-warning/15 text-warning",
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
