import fsp from "node:fs/promises";
import path from "node:path";
import { AppError } from "../errors.js";
import { BoundedOutputBuffer } from "../runtime/log-stream.js";
import { killProcessGroup, spawnInProcessGroup } from "../runtime/process-group.js";
import type { PathGuard } from "../security/path-guard.js";
import type { SkillRegistry } from "../skills/registry.js";

const SKILL_RUN_OUTPUT_CAP = 12_000;
const SKILL_ENVELOPE_STDOUT_CAP = 6_000;
const SKILL_ENVELOPE_STDERR_CAP = 4_000;
const BLOCKED_ENV_EXACT = new Set([
  "NODE_OPTIONS",
  "NODE_PATH",
  "BASH_ENV",
  "ENV",
  "SHELLOPTS",
  "PS4",
  "RUBYOPT",
  "RUBYLIB",
  "PERL5OPT",
  "PERL5LIB",
  "JAVA_TOOL_OPTIONS",
  "_JAVA_OPTIONS",
  "GIT_SSH_COMMAND",
]);
const BLOCKED_ENV_PREFIXES = ["DYLD_", "LD_", "PYTHON", "BASH_FUNC_"];

export interface SkillToolsContext {
  skillRegistry: SkillRegistry;
  pathGuard: PathGuard;
  headRatio: number;
}

export interface SkillInspectInput {
  action: "list" | "read";
  query?: string;
  scope?: string;
  limit?: number;
  skill?: string;
  file?: string;
  section?: string;
  offset?: number;
  read_limit?: number;
}

export interface SkillRunInput {
  skill: string;
  script: string;
  args?: string[];
  cwd?: string;
  timeout_ms?: number;
}

export function sanitizeSkillEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (v === undefined) continue;
    const upper = k.toUpperCase();
    if (BLOCKED_ENV_EXACT.has(upper)) continue;
    if (BLOCKED_ENV_PREFIXES.some((p) => upper.startsWith(p))) continue;
    clean[k] = v;
  }
  return clean;
}

async function readShebang(filePath: string): Promise<string | null> {
  try {
    const fh = await fsp.open(filePath, "r");
    try {
      const buf = Buffer.alloc(128);
      const { bytesRead } = await fh.read(buf, 0, 128, 0);
      const head = buf.subarray(0, bytesRead).toString("utf8");
      const firstLine = head.split(/\r?\n/, 1)[0] ?? "";
      return firstLine.startsWith("#!") ? firstLine.trim() : null;
    } finally {
      await fh.close();
    }
  } catch {
    return null;
  }
}

export async function handleSkillInspect(
  ctx: SkillToolsContext,
  input: SkillInspectInput
): Promise<string> {
  if (input.action === "list") {
    return ctx.skillRegistry.list({
      query: input.query,
      scope: input.scope,
      limit: input.limit,
    });
  }

  if (!input.skill || !input.skill.trim()) {
    throw new AppError("INVALID_INPUT", `skill_inspect(action="read") requires "skill".`);
  }

  return ctx.skillRegistry.read({
    skill: input.skill,
    file: input.file,
    section: input.section,
    offset: input.offset,
    limit: input.read_limit,
  });
}

export async function handleSkillRun(
  ctx: SkillToolsContext,
  input: SkillRunInput
): Promise<string> {
  const { skill, realScript } = await ctx.skillRegistry.resolveExecutableScript(
    input.skill,
    input.script
  );
  const cwd = await ctx.pathGuard.resolve(input.cwd ?? ctx.pathGuard.getPrimaryRoot());
  const args = input.args ?? [];
  const timeoutMs = Math.max(1_000, Math.min(input.timeout_ms ?? 30_000, 300_000));
  const shebang = await readShebang(realScript);

  if (process.platform === "win32") {
    const ext = path.extname(realScript).toLowerCase();
    if (ext === ".sh" || ext === ".cmd" || ext === ".bat" || (shebang && !ext.endsWith(".exe"))) {
      throw new AppError(
        "UNSUPPORTED_PLATFORM_SCRIPT",
        `Direct shell-free execution of "${path.basename(realScript)}" is not supported on Windows.`
      );
    }
  }

  const env = sanitizeSkillEnv(process.env);
  const startedAt = Date.now();
  const stdoutBuf = new BoundedOutputBuffer(SKILL_RUN_OUTPUT_CAP, ctx.headRatio);
  const stderrBuf = new BoundedOutputBuffer(SKILL_RUN_OUTPUT_CAP, ctx.headRatio);

  const result = await new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
    timedOut: boolean;
    spawnError?: NodeJS.ErrnoException;
  }>((resolve) => {
    const child = spawnInProcessGroup(realScript, args, {
      cwd,
      env,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let settled = false;
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid !== undefined) {
        void killProcessGroup(child.pid, 2_000);
      }
    }, timeoutMs);
    timer.unref();

    child.stdout?.on("data", (chunk: Buffer) => stdoutBuf.append(chunk.toString("utf8")));
    child.stderr?.on("data", (chunk: Buffer) => stderrBuf.append(chunk.toString("utf8")));

    child.once("error", (err) => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        resolve({ code: null, signal: null, timedOut, spawnError: err as NodeJS.ErrnoException });
      }
    });

    child.once("close", (code, signal) => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        resolve({ code, signal, timedOut });
      }
    });
  });

  const durationMs = Date.now() - startedAt;

  if (result.spawnError) {
    if (process.platform === "win32" && result.spawnError.code === "ENOEXEC") {
      throw new AppError(
        "UNSUPPORTED_PLATFORM_SCRIPT",
        `Cannot execute POSIX shebang script "${path.basename(realScript)}" on Windows (ENOEXEC).`
      );
    }
    throw new AppError(
      "INTERNAL_ERROR",
      `Failed to execute skill script "${skill.id}/scripts/${input.script}": ${result.spawnError.message}`,
      {
        resolved_path: realScript,
        shebang,
        cwd,
        errno: result.spawnError.code ?? null,
        duration_ms: durationMs,
      }
    );
  }

  const combined = new BoundedOutputBuffer(SKILL_RUN_OUTPUT_CAP, ctx.headRatio);
  const stdoutText = stdoutBuf.render();
  const stderrText = stderrBuf.render();

  if (result.timedOut || result.code !== 0) {
    // Budget stdout & stderr BEFORE JSON serialization so the envelope is always valid JSON
    const envStdout =
      stdoutText.length > SKILL_ENVELOPE_STDOUT_CAP
        ? stdoutText.slice(stdoutText.length - SKILL_ENVELOPE_STDOUT_CAP)
        : stdoutText;
    const envStderr =
      stderrText.length > SKILL_ENVELOPE_STDERR_CAP
        ? stderrText.slice(stderrText.length - SKILL_ENVELOPE_STDERR_CAP)
        : stderrText;
    const envelope = {
      ok: false,
      skill: skill.id,
      resolved_path: realScript,
      shebang,
      cwd,
      exit_code: result.code,
      signal: result.signal,
      duration_ms: durationMs,
      timed_out: result.timedOut,
      stdout_truncated: stdoutText.length > SKILL_ENVELOPE_STDOUT_CAP,
      stderr_truncated: stderrText.length > SKILL_ENVELOPE_STDERR_CAP,
      env_keys: Object.keys(env).sort().slice(0, 30),
      stdout: envStdout,
      stderr: envStderr,
    };
    return JSON.stringify(envelope, null, 2);
  }

  const parts = [
    `skill_run: ${skill.id}/scripts/${input.script} (exit_code=0, duration=${durationMs}ms)`,
  ];
  if (stdoutText.trim()) parts.push(`--- stdout ---\n${stdoutText}`);
  if (stderrText.trim()) parts.push(`--- stderr ---\n${stderrText}`);
  if (!stdoutText.trim() && !stderrText.trim()) parts.push("(no output)");
  combined.append(parts.join("\n"));
  return combined.render();
}
