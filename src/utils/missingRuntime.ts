export type MissingRuntimeKind = "nodejs" | "bun" | "uv";

export interface MissingRuntimeInfo {
  runtime: MissingRuntimeKind;
  command: string;
  runtimeLabel: string;
  downloadLabel: string;
  downloadUrl: string;
  supportsAutoInstall: boolean;
}

const MISSING_EXEC_PATTERNS = [
  "program not found",
  "no such file or directory",
  "cannot find the file",
  "os error 2",
  "enoent",
  "not recognized as an internal or external command",
];

function normalizeCommandStem(raw: string): string {
  const trimmed = raw.trim().replace(/[/\\]+$/, "");
  const base = trimmed.split(/[/\\]/).pop() ?? trimmed;
  return base.toLowerCase().replace(/\.(exe|cmd|bat|com|ps1)$/i, "");
}

function classifyRuntimeCommand(command: string): MissingRuntimeInfo | null {
  const stem = normalizeCommandStem(command);
  if (stem === "npx" || stem === "node" || stem === "npm") {
    return {
      runtime: "nodejs",
      command: stem,
      runtimeLabel: stem === "npx" ? "Node.js (`npx`)" : `Node.js (\`${stem}\`)`,
      downloadLabel: "Download Node.js LTS",
      downloadUrl: "https://nodejs.org/en/download",
      supportsAutoInstall: true,
    };
  }
  if (stem === "bun" || stem === "bunx") {
    return {
      runtime: "bun",
      command: stem,
      runtimeLabel: `Bun (\`${stem}\`)`,
      downloadLabel: "Install Bun",
      downloadUrl: "https://bun.sh/docs/installation",
      supportsAutoInstall: false,
    };
  }
  if (stem === "uvx" || stem === "uv") {
    return {
      runtime: "uv",
      command: stem,
      runtimeLabel: `uv (\`${stem}\`)`,
      downloadLabel: "Install uv",
      downloadUrl: "https://docs.astral.sh/uv/getting-started/installation/",
      supportsAutoInstall: false,
    };
  }
  return null;
}

/**
 * Detect whether a failed ACP agent spawn/test error is caused by a missing
 * runtime binary (`npx`, `node`, `npm`, `bun`, `uvx`).
 */
export function detectMissingRuntime(
  errorMessage: string,
  configJson?: string,
): MissingRuntimeInfo | null {
  const lower = errorMessage.toLowerCase();
  const looksMissing = MISSING_EXEC_PATTERNS.some((p) => lower.includes(p));
  if (!looksMissing) return null;

  const spawnMatch = errorMessage.match(
    /failed to spawn agent command '([^']+)'/i,
  );
  if (spawnMatch?.[1]) {
    return classifyRuntimeCommand(spawnMatch[1]);
  }

  // Fallback: inspect configured command if available
  if (configJson) {
    try {
      const parsed = JSON.parse(configJson) as Record<string, unknown>;
      if (typeof parsed.command === "string" && parsed.command.trim()) {
        const fromConfig = classifyRuntimeCommand(parsed.command);
        if (fromConfig) return fromConfig;
      }
    } catch {
      // ignore invalid JSON
    }
  }

  // Last resort: check quoted runtime names in error text
  for (const cmd of ["npx", "node", "npm", "bunx", "bun", "uvx", "uv"]) {
    if (
      lower.includes(`'${cmd}'`) ||
      lower.includes(`"${cmd}"`) ||
      lower.includes(`\`${cmd}\``)
    ) {
      return classifyRuntimeCommand(cmd);
    }
  }

  return null;
}

/** Returns true if a stdio preset config runs via `npx`. */
export function presetUsesNpx(config: Record<string, unknown>): boolean {
  if (typeof config.command !== "string") return false;
  return normalizeCommandStem(config.command) === "npx";
}
