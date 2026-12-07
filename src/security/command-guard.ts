import os from "node:os";
import path from "node:path";
import { AppError } from "../errors.js";

const BLOCKED_COMMAND_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  {
    pattern: /\brm\s+[^\n]*-[a-zA-Z]*r[a-zA-Z]*f[^\n]*\s+\/(\s|$)/,
    reason: "Refusing to run destructive rm -rf /",
  },
  {
    pattern: /\brm\s+[^\n]*-[a-zA-Z]*f[a-zA-Z]*r[^\n]*\s+\/(\s|$)/,
    reason: "Refusing to run destructive rm -fr /",
  },
  {
    pattern: /\brm\s+[^\n]*-[a-zA-Z]*r[a-zA-Z]*f[^\n]*\s+~(\/|\s|$)/,
    reason: "Refusing to run destructive rm -rf ~",
  },
  {
    pattern: /\brm\s+[^\n]*-[a-zA-Z]*f[a-zA-Z]*r[^\n]*\s+~(\/|\s|$)/,
    reason: "Refusing to run destructive rm -fr ~",
  },
  {
    pattern: /:\(\)\s*\{\s*:\|:\s*&\s*\}\s*;\s*:/,
    reason: "Refusing to run fork bomb",
  },
  {
    pattern: /\bmkfs(\.\w+)?\b/,
    reason: "Refusing to run disk format command (mkfs)",
  },
  {
    pattern: /\bdd\s+[^\n]*\bof=\/dev\/(disk|rdisk|sd|nvme)/,
    reason: "Refusing raw disk write via dd",
  },
  // Windows destructive guardrails
  {
    pattern: /\b(rd|rmdir)\s+[^\n]*\/s[^\n]*\/q[^\n]*\s+[a-zA-Z]:\\(\s|$)/i,
    reason: "Refusing recursive drive deletion (rd/rmdir /s /q <drive>:\\)",
  },
  {
    pattern: /\bRemove-Item\b[^\n]*-Recurse[^\n]*-Force[^\n]*\s+[a-zA-Z]:\\(\s|$)/i,
    reason: "Refusing recursive drive deletion (Remove-Item -Recurse -Force <drive>:\\)",
  },
  {
    pattern: /\bformat\s+[a-zA-Z]:(\s|$)/i,
    reason: "Refusing disk format command (format <drive>:)",
  },
];

export function checkCommandSafety(command: string): void {
  for (const rule of BLOCKED_COMMAND_PATTERNS) {
    if (rule.pattern.test(command)) {
      throw new AppError("COMMAND_BLOCKED", `Command blocked by safety guardrail: ${rule.reason}`);
    }
  }
}

export function buildFallbackPath(
  currentPath = process.env.PATH ?? "",
  platform: NodeJS.Platform = process.platform
): string {
  const delimiter = platform === "win32" ? ";" : ":";
  const existing = currentPath.split(delimiter).filter(Boolean);
  const fallbacks =
    platform === "win32"
      ? [path.join(os.homedir(), ".local", "bin")]
      : ["/opt/homebrew/bin", "/usr/local/bin", path.join(os.homedir(), ".local", "bin")];

  const seen = new Set(platform === "win32" ? existing.map((e) => e.toLowerCase()) : existing);
  const merged = [...existing];
  for (const dir of fallbacks) {
    const key = platform === "win32" ? dir.toLowerCase() : dir;
    if (!seen.has(key)) {
      seen.add(key);
      merged.push(dir);
    }
  }
  return merged.join(delimiter);
}

export function buildSafeEnv(extraEnv?: Record<string, string>): NodeJS.ProcessEnv {
  return {
    ...process.env,
    ...(extraEnv ?? {}),
    PATH: buildFallbackPath(extraEnv?.PATH ?? process.env.PATH ?? ""),
    CI: "true",
    PAGER: "cat",
    GIT_PAGER: "cat",
    GIT_TERMINAL_PROMPT: "0",
  };
}
