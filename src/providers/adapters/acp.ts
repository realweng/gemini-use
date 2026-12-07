import { execFile } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { promisify } from "node:util";
import type { ProviderManifest } from "../../config/schema.js";
import { AppError } from "../../errors.js";
import { killProcessGroup, spawnInProcessGroup } from "../../runtime/process-group.js";
import { buildSafeEnv } from "../../security/command-guard.js";
import type { PathGuard } from "../../security/path-guard.js";
import type {
  AgentProviderAdapter,
  AgentRunRequest,
  NormalizedAgentEvent,
  RunningHandle,
} from "../types.js";

const execFileAsync = promisify(execFile);

interface JsonRpcMessage {
  jsonrpc: "2.0";
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export class AcpAdapter implements AgentProviderAdapter {
  readonly transport = "acp" as const;

  constructor(private readonly pathGuard?: PathGuard) {}

  validateManifest(manifest: ProviderManifest): void {
    if (!manifest.command || !manifest.command.trim()) {
      throw new AppError(
        "INVALID_INPUT",
        `ACP provider "${manifest.id}" requires a non-empty command.`
      );
    }
  }

  async healthCheck(manifest: ProviderManifest): Promise<{ ok: boolean; detail: string }> {
    this.validateManifest(manifest);
    const cmd = manifest.command!;
    if (path.isAbsolute(cmd) && fs.existsSync(cmd)) {
      return { ok: true, detail: `ACP binary ready: ${cmd}` };
    }
    const lookupBin = process.platform === "win32" ? "where" : "which";
    try {
      const { stdout } = await execFileAsync(lookupBin, [cmd], {
        env: buildSafeEnv(manifest.env),
        timeout: 3_000,
        windowsHide: true,
      });
      const firstLine = stdout.trim().split(/\r?\n/)[0]?.trim();
      return { ok: true, detail: `ACP binary ready: ${firstLine || cmd}` };
    } catch {
      return { ok: false, detail: `ACP binary not found in PATH: ${cmd}` };
    }
  }

  async start(
    manifest: ProviderManifest,
    req: AgentRunRequest,
    emit: (ev: NormalizedAgentEvent) => void
  ): Promise<RunningHandle> {
    this.validateManifest(manifest);
    const cmd = manifest.command!;
    const args = [...(manifest.args ?? []), ...(req.extraArgs ?? [])];

    const child = spawnInProcessGroup(cmd, args, {
      cwd: req.workdir,
      env: buildSafeEnv(manifest.env),
      stdio: ["pipe", "pipe", "pipe"],
    });

    const pid = child.pid;
    const pgid = child.pid;
    let nextId = 1;
    let sessionId: string | undefined = req.sessionId;
    let cancelled = false;

    const pending = new Map<
      number,
      { resolve: (result: unknown) => void; reject: (err: Error) => void }
    >();

    const sendRaw = (msg: JsonRpcMessage) => {
      if (child.stdin && !child.stdin.destroyed && child.stdin.writable) {
        child.stdin.write(`${JSON.stringify(msg)}\n`);
      }
    };

    const sendRequest = (method: string, params: Record<string, unknown>): Promise<unknown> => {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        sendRaw({ jsonrpc: "2.0", id, method, params });
      });
    };

    const handleInboundRequest = async (msg: JsonRpcMessage) => {
      const id = msg.id!;
      const params = msg.params ?? {};

      try {
        if (msg.method === "fs/read_text_file") {
          const requestedPath = String(params.path ?? "");
          const safePath = this.pathGuard
            ? await this.pathGuard.resolve(requestedPath, req.workdir)
            : path.resolve(req.workdir, requestedPath);
          const content = await fsp.readFile(safePath, "utf8");
          sendRaw({ jsonrpc: "2.0", id, result: { content } });
          return;
        }

        if (msg.method === "fs/write_text_file") {
          const requestedPath = String(params.path ?? "");
          const content = String(params.content ?? "");
          const safePath = this.pathGuard
            ? await this.pathGuard.resolve(requestedPath, req.workdir)
            : path.resolve(req.workdir, requestedPath);
          await fsp.mkdir(path.dirname(safePath), { recursive: true });
          await fsp.writeFile(safePath, content, "utf8");
          sendRaw({ jsonrpc: "2.0", id, result: {} });
          return;
        }

        if (msg.method === "session/request_permission") {
          const options = Array.isArray(params.options)
            ? (params.options as Array<{ optionId?: string; kind?: string; name?: string }>)
            : [];
          const policy = manifest.acpPermissionPolicy ?? "allow_once";
          const chosen =
            policy === "reject"
              ? options.find((o) => o.kind?.includes("reject"))
              : options.find((o) => o.kind?.includes("allow")) ?? options[0];

          emit({
            type: "progress",
            ts: Date.now(),
            phase: "acp-permission",
            message: `Permission (${policy}) -> ${chosen?.optionId ?? "cancelled"}`,
          });

          if (chosen?.optionId) {
            sendRaw({
              jsonrpc: "2.0",
              id,
              result: { outcome: { outcome: "selected", optionId: chosen.optionId } },
            });
          } else {
            sendRaw({
              jsonrpc: "2.0",
              id,
              result: { outcome: { outcome: "cancelled" } },
            });
          }
          return;
        }

        sendRaw({
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: `Method not supported by gemini-use: ${msg.method}` },
        });
      } catch (err) {
        sendRaw({
          jsonrpc: "2.0",
          id,
          error: {
            code: -32000,
            message: err instanceof Error ? err.message : String(err),
          },
        });
      }
    };

    const handleNotification = (msg: JsonRpcMessage) => {
      if (msg.method !== "session/update") return;
      const update = (msg.params?.update ?? msg.params ?? {}) as Record<string, unknown>;
      const kind = String(update.sessionUpdate ?? update.type ?? "");
      const ts = Date.now();

      if (kind === "agent_message_chunk" || kind === "agent_thought_chunk") {
        const content = update.content as { text?: string } | string | undefined;
        const text = typeof content === "string" ? content : content?.text ?? "";
        if (text) {
          emit({ type: "output", ts, stream: "stdout", text });
        }
        return;
      }

      if (kind === "tool_call" || kind === "tool_call_update") {
        const title = String(update.title ?? update.toolCallId ?? "acp_tool");
        const statusRaw = String(update.status ?? "in_progress");
        const isEnd = statusRaw === "completed" || statusRaw === "failed";
        emit({ type: "tool_call", ts, name: title, status: isEnd ? "end" : "start" });
        emit({ type: "progress", ts, phase: "acp-tool", message: `${title}: ${statusRaw}` });
      }
    };

    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    let stdoutBuf = "";

    child.stdout?.on("data", (chunk: Buffer) => {
      stdoutBuf += stdoutDecoder.write(chunk);
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        let msg: JsonRpcMessage;
        try {
          msg = JSON.parse(line) as JsonRpcMessage;
        } catch {
          emit({ type: "output", ts: Date.now(), stream: "stdout", text: line });
          continue;
        }

        if (msg.id !== undefined && msg.method === undefined) {
          const waiter = pending.get(Number(msg.id));
          if (waiter) {
            pending.delete(Number(msg.id));
            if (msg.error) {
              waiter.reject(new Error(`ACP error ${msg.error.code}: ${msg.error.message}`));
            } else {
              waiter.resolve(msg.result);
            }
          }
        } else if (msg.id !== undefined && msg.method) {
          void handleInboundRequest(msg);
        } else if (msg.method) {
          handleNotification(msg);
        }
      }
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      const text = stderrDecoder.write(chunk).trim();
      if (text) emit({ type: "output", ts: Date.now(), stream: "stderr", text });
    });

    const rejectAllPending = (reason: string) => {
      for (const waiter of pending.values()) {
        waiter.reject(new Error(reason));
      }
      pending.clear();
    };

    child.on("close", (code) => {
      rejectAllPending(`ACP process exited with code ${code}`);
    });
    child.on("error", (err) => {
      rejectAllPending(`ACP spawn error: ${err.message}`);
    });

    const done = (async (): Promise<{ exitCode: number | null; summary?: string; sessionId?: string }> => {
      try {
        await sendRequest("initialize", {
          protocolVersion: 1,
          clientCapabilities: {
            fs: { readTextFile: true, writeTextFile: true },
          },
          clientInfo: { name: "gemini-use", version: "0.4.0" },
        });

        if (req.sessionId) {
          try {
            const loaded = (await sendRequest("session/load", {
              sessionId: req.sessionId,
              cwd: req.workdir,
              mcpServers: [],
            })) as { sessionId?: string } | undefined;
            sessionId = loaded?.sessionId ?? req.sessionId;
          } catch {
            const created = (await sendRequest("session/new", {
              cwd: req.workdir,
              mcpServers: [],
            })) as { sessionId?: string };
            sessionId = created?.sessionId;
          }
        } else {
          const created = (await sendRequest("session/new", {
            cwd: req.workdir,
            mcpServers: [],
          })) as { sessionId?: string };
          sessionId = created?.sessionId;
        }

        emit({ type: "started", ts: Date.now(), pid, pgid, sessionId });

        const promptRes = (await sendRequest("session/prompt", {
          sessionId,
          prompt: [{ type: "text", text: req.prompt }],
        })) as { stopReason?: string } | undefined;

        if (pgid !== undefined) {
          await killProcessGroup(pgid, 1_000);
        }

        return {
          exitCode: cancelled ? -1 : 0,
          summary: promptRes?.stopReason ?? "end_turn",
          sessionId,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!cancelled) {
          emit({ type: "failed", ts: Date.now(), code: "ACP_ERROR", message: msg });
        }
        if (pgid !== undefined) {
          await killProcessGroup(pgid, 1_000);
        }
        return { exitCode: 1, summary: msg, sessionId };
      }
    })();

    return {
      pid,
      pgid,
      processCmd: cmd,
      done,
      async cancel() {
        cancelled = true;
        if (sessionId) {
          sendRaw({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
        }
        if (pgid !== undefined) {
          await killProcessGroup(pgid, 2_000);
        } else {
          child.kill("SIGKILL");
        }
      },
    };
  }
}
