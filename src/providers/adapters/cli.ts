import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { promisify } from "node:util";
import type { ProviderManifest } from "../../config/schema.js";
import { AppError } from "../../errors.js";
import { killProcessGroup, spawnInProcessGroup } from "../../runtime/process-group.js";
import { buildSafeEnv } from "../../security/command-guard.js";
import { createOutputParser } from "../parsers/ndjson.js";
import type {
  AgentProviderAdapter,
  AgentRunRequest,
  NormalizedAgentEvent,
  RunningHandle,
} from "../types.js";

const execFileAsync = promisify(execFile);

export function renderCliArgs(manifest: ProviderManifest, req: AgentRunRequest): string[] {
  const extraArgs = req.extraArgs ?? [];
  for (const arg of extraArgs) {
    if (arg.includes("\0")) {
      throw new AppError("INVALID_INPUT", "extra_args must not contain NUL bytes.");
    }
  }

  const template =
    req.sessionId && manifest.resumeArgs && manifest.resumeArgs.length > 0
      ? manifest.resumeArgs
      : manifest.args ?? [];

  let promptPlaced = false;
  const rendered: string[] = [];

  for (const item of template) {
    let val = item;
    if (val.includes("{{prompt}}")) {
      promptPlaced = true;
      val = val.replaceAll("{{prompt}}", () => req.prompt);
    }
    if (val.includes("{{sessionId}}")) {
      val = val.replaceAll("{{sessionId}}", () => req.sessionId ?? "");
    }
    if (val.includes("{{workdir}}")) {
      val = val.replaceAll("{{workdir}}", () => req.workdir);
    }
    rendered.push(val);
  }

  // Insert extraArgs before "--" if present, otherwise at the end of rendered args
  const sepIdx = rendered.indexOf("--");
  if (extraArgs.length > 0) {
    if (sepIdx !== -1) {
      rendered.splice(sepIdx, 0, ...extraArgs);
    } else {
      rendered.push(...extraArgs);
    }
  }

  // If promptVia is "arg" and template did not contain {{prompt}}, append safely after "--"
  if (manifest.promptVia !== "stdin" && !promptPlaced) {
    if (!rendered.includes("--")) {
      rendered.push("--");
    }
    rendered.push(req.prompt);
  }

  return rendered;
}

export class CliAdapter implements AgentProviderAdapter {
  readonly transport = "cli" as const;

  validateManifest(manifest: ProviderManifest): void {
    if (!manifest.command || !manifest.command.trim()) {
      throw new AppError(
        "INVALID_INPUT",
        `CLI provider "${manifest.id}" requires a non-empty command.`
      );
    }
  }

  async healthCheck(manifest: ProviderManifest): Promise<{ ok: boolean; detail: string }> {
    this.validateManifest(manifest);
    const cmd = manifest.command!;
    if (path.isAbsolute(cmd) && fs.existsSync(cmd)) {
      return { ok: true, detail: cmd };
    }
    const lookupBin = process.platform === "win32" ? "where" : "which";
    try {
      const { stdout } = await execFileAsync(lookupBin, [cmd], {
        env: buildSafeEnv(manifest.env),
        timeout: 3_000,
        windowsHide: true,
      });
      const firstLine = stdout.trim().split(/\r?\n/)[0]?.trim();
      return { ok: true, detail: firstLine || cmd };
    } catch {
      return { ok: false, detail: `Binary not found in PATH: ${cmd}` };
    }
  }

  async start(
    manifest: ProviderManifest,
    req: AgentRunRequest,
    emit: (ev: NormalizedAgentEvent) => void
  ): Promise<RunningHandle> {
    this.validateManifest(manifest);
    const cmd = manifest.command!;
    const args = renderCliArgs(manifest, req);
    const parser = createOutputParser(manifest.parser ?? "plain-text");

    const useStdin = manifest.promptVia === "stdin";
    const child = spawnInProcessGroup(cmd, args, {
      cwd: req.workdir,
      env: buildSafeEnv(manifest.env),
      stdio: [useStdin ? "pipe" : "ignore", "pipe", "pipe"],
    });

    if (useStdin && child.stdin) {
      child.stdin.write(req.prompt, "utf8");
      child.stdin.end();
    }

    const pid = child.pid;
    const pgid = child.pid;
    let discoveredSessionId: string | undefined;

    emit({ type: "started", ts: Date.now(), pid, pgid });

    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    let stdoutPartial = "";
    let stderrPartial = "";

    const feedLines = (stream: "stdout" | "stderr", chunkText: string, flush = false) => {
      const combined = (stream === "stdout" ? stdoutPartial : stderrPartial) + chunkText;
      const lines = combined.split(/\r?\n/);
      const tail = flush ? "" : lines.pop() ?? "";
      if (stream === "stdout") stdoutPartial = tail;
      else stderrPartial = tail;

      for (const line of lines) {
        if (!line) continue;
        for (const ev of parser.parseLine(stream, line)) {
          if (ev.type === "started" && ev.sessionId) {
            discoveredSessionId = ev.sessionId;
          }
          emit(ev);
        }
      }
      if (flush && tail) {
        for (const ev of parser.parseLine(stream, tail)) {
          emit(ev);
        }
      }
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      feedLines("stdout", stdoutDecoder.write(chunk));
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      feedLines("stderr", stderrDecoder.write(chunk));
    });

    const done = new Promise<{ exitCode: number | null; summary?: string; sessionId?: string }>(
      (resolve) => {
        child.on("close", (code) => {
          feedLines("stdout", stdoutDecoder.end(), true);
          feedLines("stderr", stderrDecoder.end(), true);
          resolve({ exitCode: code, sessionId: discoveredSessionId });
        });
        child.on("error", (err) => {
          emit({ type: "failed", ts: Date.now(), code: "SPAWN_ERROR", message: err.message });
          resolve({ exitCode: -1, summary: err.message, sessionId: discoveredSessionId });
        });
      }
    );

    return {
      pid,
      pgid,
      processCmd: cmd,
      done,
      async cancel() {
        if (pgid !== undefined) {
          await killProcessGroup(pgid, 2_000);
        } else {
          child.kill("SIGKILL");
        }
      },
    };
  }
}
