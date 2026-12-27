import { useState } from "react";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  ExternalLink,
  Loader2,
  RefreshCw,
} from "lucide-react";
import type { AgentRuntimePrereqs, InstallNodejsResult } from "../types";
import type { MissingRuntimeInfo } from "../utils/missingRuntime";
import { Button } from "./ui/button";

interface MissingRuntimeCalloutProps {
  agentName: string;
  info: MissingRuntimeInfo;
  prereqs: AgentRuntimePrereqs | null;
  isInstalling?: boolean;
  isTesting?: boolean;
  installResult?: InstallNodejsResult | null;
  rawError?: string | null;
  onInstallNodejs?: () => void;
  onReTest?: () => void;
}

export default function MissingRuntimeCallout({
  agentName,
  info,
  prereqs,
  isInstalling = false,
  isTesting = false,
  installResult = null,
  rawError = null,
  onInstallNodejs,
  onReTest,
}: MissingRuntimeCalloutProps) {
  const [copied, setCopied] = useState(false);
  const [showDetails, setShowDetails] = useState(false);

  const isNodejs = info.runtime === "nodejs";
  const canAutoInstall =
    isNodejs && Boolean(prereqs?.canAutoInstallNode) && Boolean(onInstallNodejs);

  const installCommand = isNodejs
    ? (prereqs?.installCommand ??
      (prereqs?.os === "macos"
        ? "brew install node"
        : prereqs?.os === "windows"
          ? "winget install OpenJS.NodeJS.LTS"
          : null))
    : null;

  const handleCopyCommand = async () => {
    if (!installCommand) return;
    try {
      await navigator.clipboard.writeText(installCommand);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      // ignore clipboard errors in restricted environments
    }
  };

  return (
    <div
      role="status"
      className="rounded-lg border border-amber-500/35 bg-amber-500/[0.07] dark:bg-amber-500/[0.09] px-3 py-2.5 space-y-2.5 text-xs"
    >
      <div className="flex items-start gap-2.5">
        <div className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-amber-500/15 text-amber-700 dark:text-amber-300">
          <AlertTriangle className="h-3.5 w-3.5" />
        </div>
        <div className="min-w-0 flex-1 space-y-0.5">
          <p className="font-semibold text-foreground leading-snug">
            {isNodejs ? (
              <>
                Node.js (
                <code className="font-mono text-[11px] rounded bg-muted/80 px-1 py-0.2">
                  {info.command}
                </code>
                ) is required to run {agentName}
              </>
            ) : (
              <>
                {info.runtimeLabel} is required to run {agentName}
              </>
            )}
          </p>
          <p className="text-[11px] text-muted-foreground leading-relaxed">
            {isNodejs
              ? `${agentName} runs via ${info.command}, which is bundled with Node.js LTS. Install Node.js below and Helix will detect it automatically.`
              : `${agentName} requires ${info.command} to be installed and available on your PATH.`}
          </p>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-1.5 pl-8">
        {canAutoInstall && (
          <Button
            type="button"
            size="xs"
            variant="default"
            disabled={isInstalling || isTesting}
            onClick={onInstallNodejs}
            className="h-7 px-2.5 text-[11px]"
          >
            {isInstalling ? (
              <Loader2 className="h-3 w-3 animate-spin" />
            ) : (
              <Download className="h-3 w-3" />
            )}
            {isInstalling ? "Installing Node.js LTS…" : "Install Node.js LTS"}
          </Button>
        )}

        <a
          href={info.downloadUrl}
          target="_blank"
          rel="noreferrer"
          className="inline-flex h-7 items-center gap-1.5 rounded-md border border-border bg-background/80 px-2.5 text-[11px] font-medium text-foreground hover:bg-accent hover:text-accent-foreground transition-colors"
        >
          <ExternalLink className="h-3 w-3" />
          {info.downloadLabel}
        </a>

        {installCommand && (
          <Button
            type="button"
            size="xs"
            variant="outline"
            title={installCommand}
            onClick={handleCopyCommand}
            className="h-7 px-2.5 text-[11px]"
          >
            {copied ? (
              <Check className="h-3 w-3 text-emerald-600 dark:text-emerald-400" />
            ) : (
              <Copy className="h-3 w-3" />
            )}
            {copied ? "Copied command" : "Copy install command"}
          </Button>
        )}

        {onReTest && (
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={isInstalling || isTesting}
            onClick={onReTest}
            className="h-7 px-2.5 text-[11px]"
          >
            {isTesting ? (
              <Loader2 className="h-3 w-3 animate-spin" />
            ) : (
              <RefreshCw className="h-3 w-3" />
            )}
            {isTesting ? "Testing…" : "Re-test"}
          </Button>
        )}
      </div>

      {installCommand && (
        <div className="pl-8">
          <code className="inline-block max-w-full truncate rounded bg-background/70 border border-border/60 px-2 py-0.5 text-[10px] font-mono text-muted-foreground">
            {installCommand}
          </code>
        </div>
      )}

      {installResult && (!installResult.ok || installResult.needsRestart) && (
        <div
          className={`ml-8 rounded-md border px-2.5 py-1.5 text-[11px] ${
            installResult.ok
              ? "border-amber-500/30 bg-amber-500/10 text-amber-800 dark:text-amber-200"
              : "border-destructive/30 bg-destructive/10 text-destructive"
          }`}
        >
          {installResult.message}
        </div>
      )}

      {rawError && (
        <div className="pl-8 pt-0.5">
          <button
            type="button"
            aria-expanded={showDetails}
            onClick={() => setShowDetails((v) => !v)}
            className="inline-flex items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground transition-colors"
          >
            {showDetails ? (
              <ChevronDown className="h-3 w-3" />
            ) : (
              <ChevronRight className="h-3 w-3" />
            )}
            {showDetails ? "Hide error details" : "Show error details"}
          </button>
          {showDetails && (
            <pre className="mt-1.5 max-h-28 overflow-auto rounded-md border border-border/60 bg-background/80 p-2 text-[10px] font-mono text-muted-foreground whitespace-pre-wrap break-all">
              {rawError}
            </pre>
          )}
        </div>
      )}
    </div>
  );
}
