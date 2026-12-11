import fs from "node:fs";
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

const ALLOWED_SHEBANG_FLAGS: Record<string, ReadonlySet<string>> = {
  sh: new Set(["-e", "-u", "-x"]),
  bash: new Set(["-e", "-u", "-x"]),
  zsh: new Set(["-e", "-u", "-x"]),
  python: new Set(["-u", "-B", "-s", "-E", "-I"]),
  python3: new Set(["-u", "-B", "-s", "-E", "-I"]),
  node: new Set(["--no-warnings", "--experimental-strip-types"]),
  ruby: new Set(),
  perl: new Set(),
  pwsh: new Set(),
  tsx: new Set(),
  bun: new Set(),
  deno: new Set(),
};
const TRUSTED_SHEBANG_DIRS = new Set([
  "/bin",
  "/usr/bin",
  "/usr/local/bin",
  "/opt/homebrew/bin",
]);
const SAFE_BARE_INTERPRETER_RE = /^[a-zA-Z0-9._+-]+$/;
const SHEBANG_READ_MAX_BYTES = 512;

async function readShebang(filePath: string): Promise<string | null> {
  try {
    const openFlags =
      process.platform === "win32"
        ? fs.constants.O_RDONLY
        : fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
    const fh = await fsp.open(filePath, openFlags);
    try {
      const st = await fh.stat();
      if (!st.isFile()) return null;
      const buf = Buffer.alloc(SHEBANG_READ_MAX_BYTES);
      const { bytesRead } = await fh.read(buf, 0, SHEBANG_READ_MAX_BYTES, 0);
      const slice = buf.subarray(0, bytesRead);
      // Reject truncated shebang lines (>512 bytes with no newline)
      if (bytesRead === SHEBANG_READ_MAX_BYTES && !slice.includes(0x0a)) {
        return null;
      }
      const head = slice.toString("utf8");
      const firstLine = head.split(/\r?\n/, 1)[0] ?? "";
      return firstLine.startsWith("#!") ? firstLine.trim() : null;
    } finally {
      await fh.close();
    }
  } catch {
    return null;
  }
}

export function parseShebangCommand(
  shebang: string
): { command: string; args: string[] } | null {
  if (
    !shebang.startsWith("#!") ||
    shebang.includes("\0") ||
    shebang.includes("\n") ||
    shebang.includes("\r")
  ) {
    return null;
  }

  const body = shebang.slice(2).trim();
  if (!body) return null;

  const tokens = body.split(/\s+/);
  const rawCmd = tokens[0];
  if (!rawCmd || !rawCmd.startsWith("/") || rawCmd.split("/").includes("..")) {
    return null;
  }

  const command = path.posix.normalize(rawCmd);
  const rest = tokens.slice(1);

  if (command === "/usr/bin/env" || command === "/bin/env") {
    if (rest.length === 0) return null;

    // Parse `#!/usr/bin/env [-S] <interp> [allowlisted-flag]` in TS without forwarding `-S`
    // (forwarding `-S` would let env re-parse `\_` spaces and `$VAR` expansions).
    let envSplitMode = false;
    let targetTokens = rest;
    if (rest[0] === "-S") {
      envSplitMode = true;
      targetTokens = rest.slice(1);
    }

    if (targetTokens.length === 0 || targetTokens.length > 2) return null;
    const interp = targetTokens[0]!;
    const allowedFlags = ALLOWED_SHEBANG_FLAGS[interp];
    if (
      !allowedFlags ||
      interp.startsWith("-") ||
      interp.includes("=") ||
      !SAFE_BARE_INTERPRETER_RE.test(interp)
    ) {
      return null;
    }

    const extraFlag = targetTokens[1];
    if (extraFlag !== undefined) {
      if (!envSplitMode || !allowedFlags.has(extraFlag)) {
        return null;
      }
      return { command, args: ["--", interp, extraFlag] };
    }

    return { command, args: ["--", interp] };
  }

  const dirName = path.posix.dirname(command);
  const baseName = path.posix.basename(command);
  const allowedFlags = ALLOWED_SHEBANG_FLAGS[baseName];
  if (!TRUSTED_SHEBANG_DIRS.has(dirName) || !allowedFlags) {
    return null;
  }

  // POSIX execve passes at most 1 optional argument to direct shebang interpreters
  if (rest.length > 1) return null;
  const flag = rest[0];
  if (flag !== undefined) {
    if (!allowedFlags.has(flag)) {
      return null;
    }
    return { command, args: [flag] };
  }

  return { command, args: [] };
}

async function resolveSkillSpawnTarget(
  realScript: string,
  shebang: string | null,
  args: string[]
): Promise<{ command: string; spawnArgs: string[] }> {
  if (process.platform === "win32" || !shebang) {
    return { command: realScript, spawnArgs: args };
  }

  try {
    await fsp.access(realScript, fs.constants.X_OK);
    return { command: realScript, spawnArgs: args };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "EACCES") {
      return { command: realScript, spawnArgs: args };
    }
  }

  // Only fall back when permission bits genuinely lack +x (avoid bypassing noexec mounts)
  try {
    const st = await fsp.stat(realScript);
    if (!st.isFile() || (st.mode & 0o111) !== 0) {
      return { command: realScript, spawnArgs: args };
    }
  } catch {
    return { command: realScript, spawnArgs: args };
  }

  const parsed = parseShebangCommand(shebang);
  if (!parsed) {
    return { command: realScript, spawnArgs: args };
  }

  return {
    command: parsed.command,
    spawnArgs: [...parsed.args, realScript, ...args],
  };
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
  const { command: spawnCmd, spawnArgs } = await resolveSkillSpawnTarget(
    realScript,
    shebang,
    args
  );
  const startedAt = Date.now();
  const stdoutBuf = new BoundedOutputBuffer(SKILL_RUN_OUTPUT_CAP, ctx.headRatio);
  const stderrBuf = new BoundedOutputBuffer(SKILL_RUN_OUTPUT_CAP, ctx.headRatio);

  const result = await new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
    timedOut: boolean;
    spawnError?: NodeJS.ErrnoException;
  }>((resolve) => {
    const child = spawnInProcessGroup(spawnCmd, spawnArgs, {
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
