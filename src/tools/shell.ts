import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { BoundedOutputBuffer } from "../runtime/log-stream.js";
import { killProcessGroup, spawnInProcessGroup } from "../runtime/process-group.js";
import { buildSafeEnv, checkCommandSafety } from "../security/command-guard.js";
import type { PathGuard } from "../security/path-guard.js";

export interface ShellSessionStore {
  getShellCwd(sessionId: string): string | null;
  setShellCwd(sessionId: string, cwd: string): void;
}

export interface ShellToolsContext {
  pathGuard: PathGuard;
  maxOutputChars: number;
  headRatio: number;
  sessionStore?: ShellSessionStore;
}

export interface ShellExecInput {
  command: string;
  cwd?: string;
  session_id?: string;
  timeout_ms?: number;
}

export interface ShellInvocation {
  bin: string;
  args: string[];
}

function detectPosixShellBinary(): string {
  for (const candidate of ["/bin/zsh", "/bin/bash", "/bin/sh"]) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return "/bin/sh";
}

function detectWindowsShellBinary(): string {
  const pwshCandidates = [
    path.join(process.env.ProgramFiles ?? "C:\\Program Files", "PowerShell", "7", "pwsh.exe"),
  ];
  for (const candidate of pwshCandidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return "powershell.exe";
}

export function buildShellInvocation(
  command: string,
  platform: NodeJS.Platform = process.platform
): ShellInvocation {
  if (platform === "win32") {
    const psScript = [
      "$ErrorActionPreference = 'Continue'",
      "try {",
      command,
      "} finally {",
      "  if ($env:__MCP_CWD_FILE) {",
      "    [System.IO.File]::WriteAllText($env:__MCP_CWD_FILE, (Get-Location).Path, [System.Text.Encoding]::UTF8)",
      "  }",
      "}",
    ].join("\n");
    return {
      bin: detectWindowsShellBinary(),
      args: ["-NoProfile", "-NonInteractive", "-Command", psScript],
    };
  }

  const wrappedScript = `trap 'printf "%s" "$PWD" > "$__MCP_CWD_FILE"' EXIT\n${command}`;
  return {
    bin: detectPosixShellBinary(),
    args: ["-c", wrappedScript],
  };
}

export class ShellRunner {
  private readonly sessionCwds = new Map<string, string>();

  constructor(private readonly ctx: ShellToolsContext) {}

  getSessionCwd(sessionId = "default"): string {
    const persisted = this.ctx.sessionStore?.getShellCwd(sessionId);
    if (persisted) return persisted;
    return this.sessionCwds.get(sessionId) ?? this.ctx.pathGuard.getPrimaryRoot();
  }

  async exec(input: ShellExecInput): Promise<string> {
    checkCommandSafety(input.command);

    const sessionId = (input.session_id ?? "default").trim() || "default";
    const initialCwd = input.cwd
      ? await this.ctx.pathGuard.resolve(input.cwd)
      : this.getSessionCwd(sessionId);

    const timeoutMs = Math.max(1_000, Math.min(input.timeout_ms ?? 30_000, 300_000));
    const cwdFile = path.join(os.tmpdir(), `gemini-use-cwd-${crypto.randomUUID()}`);

    await fsp.writeFile(cwdFile, "", { mode: 0o600 });

    const { bin, args } = buildShellInvocation(input.command);

    const stdoutBuf = new BoundedOutputBuffer(this.ctx.maxOutputChars, this.ctx.headRatio);
    const stderrBuf = new BoundedOutputBuffer(
      Math.max(4000, Math.floor(this.ctx.maxOutputChars * 0.5)),
      this.ctx.headRatio
    );
    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");

    try {
      const result = await new Promise<{ code: number | null; timedOut: boolean; error?: string }>(
        (resolve) => {
          const child = spawnInProcessGroup(bin, args, {
            cwd: initialCwd,
            env: buildSafeEnv({ __MCP_CWD_FILE: cwdFile }),
            stdio: ["ignore", "pipe", "pipe"],
          });

          let timedOut = false;
          const timer = setTimeout(() => {
            timedOut = true;
            if (child.pid !== undefined) {
              void killProcessGroup(child.pid, 2_000);
            } else {
              child.kill("SIGKILL");
            }
          }, timeoutMs);

          child.stdout?.on("data", (chunk: Buffer) => {
            stdoutBuf.append(stdoutDecoder.write(chunk));
          });

          child.stderr?.on("data", (chunk: Buffer) => {
            stderrBuf.append(stderrDecoder.write(chunk));
          });

          child.on("close", (code) => {
            clearTimeout(timer);
            stdoutBuf.append(stdoutDecoder.end());
            stderrBuf.append(stderrDecoder.end());
            resolve({ code, timedOut });
          });

          child.on("error", (err) => {
            clearTimeout(timer);
            resolve({ code: null, timedOut: false, error: err.message });
          });
        }
      );

      let finalCwd = initialCwd;
      let cwdNote = "";
      try {
        const recorded = (await fsp.readFile(cwdFile, "utf8")).trim();
        if (recorded) {
          try {
            finalCwd = await this.ctx.pathGuard.resolve(recorded);
          } catch {
            cwdNote = ` (kept previous cwd; "${recorded}" is outside allowed roots)`;
          }
        }
      } catch {
        // File missing or unreadable after forced kill; retain prior cwd
      }

      this.sessionCwds.set(sessionId, finalCwd);
      this.ctx.sessionStore?.setShellCwd(sessionId, finalCwd);

      const stdoutText = stdoutBuf.render();
      const stderrText = stderrBuf.render();

      const parts = [
        `session: ${sessionId}`,
        `cwd: ${finalCwd}${cwdNote}`,
        `exit_code: ${result.error ? `ERROR (${result.error})` : result.timedOut ? "TIMEOUT" : result.code ?? -1}`,
      ];

      if (stdoutText.trim()) parts.push(`--- stdout ---\n${stdoutText}`);
      if (stderrText.trim()) parts.push(`--- stderr ---\n${stderrText}`);
      if (!stdoutText.trim() && !stderrText.trim()) parts.push("(no output)");

      return parts.join("\n");
    } finally {
      await fsp.rm(cwdFile, { force: true }).catch(() => {});
    }
  }
}
