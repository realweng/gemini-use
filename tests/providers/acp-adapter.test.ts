import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ProviderManifest } from "../../src/config/schema.js";
import { AcpAdapter } from "../../src/providers/adapters/acp.js";
import type { NormalizedAgentEvent } from "../../src/providers/types.js";
import { PathGuard } from "../../src/security/path-guard.js";

const tmpDirs: string[] = [];

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("AcpAdapter (bidirectional JSON-RPC)", () => {
  it("completes initialize -> session/new -> session/prompt with PathGuard-enforced fs callbacks and permission approval", async () => {
    const workdir = makeTmpDir("gemini-use-acp-work-");
    const outside = makeTmpDir("gemini-use-acp-outside-");
    fs.writeFileSync(path.join(workdir, "hello.txt"), "safe-content", "utf8");
    fs.writeFileSync(path.join(outside, "secret.txt"), "do-not-read", "utf8");

    const fakeAcpScript = path.join(workdir, "fake-acp.mjs");
    fs.writeFileSync(
      fakeAcpScript,
      `
      import readline from "node:readline";
      const rl = readline.createInterface({ input: process.stdin });
      let nextId = 100;
      const pending = new Map();
      const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
      const callClient = (method, params) => new Promise((resolve, reject) => {
        const id = nextId++;
        pending.set(id, { resolve, reject });
        send({ jsonrpc: "2.0", id, method, params });
      });

      rl.on("line", async (line) => {
        const msg = JSON.parse(line);
        if (msg.id !== undefined && !msg.method) {
          const p = pending.get(msg.id);
          if (p) {
            pending.delete(msg.id);
            if (msg.error) p.reject(new Error(msg.error.message));
            else p.resolve(msg.result);
          }
          return;
        }
        if (msg.method === "initialize") {
          send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
        } else if (msg.method === "session/new") {
          send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-sess-1" } });
        } else if (msg.method === "session/prompt") {
          // 1. Test allowed fs/read_text_file callback
          const readOk = await callClient("fs/read_text_file", { path: "hello.txt" });
          // 2. Test blocked escape fs/read_text_file callback
          let blocked = false;
          try {
            await callClient("fs/read_text_file", { path: ${JSON.stringify(path.join(outside, "secret.txt"))} });
          } catch {
            blocked = true;
          }
          // 3. Test session/request_permission callback
          const perm = await callClient("session/request_permission", {
            options: [{ optionId: "allow-1", kind: "allow_once", name: "Allow" }]
          });
          // 4. Emit session/update notifications
          send({
            jsonrpc: "2.0",
            method: "session/update",
            params: { update: { sessionUpdate: "tool_call", title: "verify", status: "completed" } }
          });
          send({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { text: "read=" + readOk.content + "|blocked=" + blocked + "|perm=" + perm.outcome.optionId }
              }
            }
          });
          send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
        }
      });
      `,
      "utf8"
    );

    const guard = new PathGuard([workdir], false);
    const adapter = new AcpAdapter(guard);
    const manifest: ProviderManifest = {
      id: "fake-acp",
      transport: "acp",
      command: process.execPath,
      args: [fakeAcpScript],
      promptVia: "arg",
      parser: "plain-text",
      acpPermissionPolicy: "allow_once",
    };

    const events: NormalizedAgentEvent[] = [];
    const handle = await adapter.start(
      manifest,
      { taskId: "acp-1", providerId: "fake-acp", prompt: "test acp", workdir },
      (ev) => events.push(ev)
    );

    const res = await handle.done;
    expect(res.exitCode).toBe(0);
    expect(res.sessionId).toBe("acp-sess-1");
    expect(res.summary).toBe("end_turn");
    expect(
      events.some(
        (e) =>
          e.type === "output" &&
          e.text.includes("read=safe-content|blocked=true|perm=allow-1")
      )
    ).toBe(true);
    expect(events.some((e) => e.type === "tool_call" && e.name === "verify")).toBe(true);
  });
});
