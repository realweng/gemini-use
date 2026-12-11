import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  PermissionEngine,
  matchAnyGlob,
  matchGlob,
  readPersistedReadOnlyOverride,
} from "../../src/security/permission-engine.js";

const tmpDirs: string[] = [];

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-use-perm-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("PermissionEngine & glob matcher", () => {
  it("matches globs linearly, case-insensitively, and resists ReDoS patterns", () => {
    expect(matchGlob("shell_*", "shell_exec")).toBe(true);
    expect(matchGlob("SHELL_*", "shell_batch")).toBe(true);
    expect(matchGlob("fs_?ead", "fs_read")).toBe(true);
    expect(matchGlob("fs_?ead", "fs_edit")).toBe(false);
    expect(matchAnyGlob(["git_*", "fs_read"], "git_inspect")).toBe(true);
    expect(matchGlob("", "fs_read")).toBe(false);

    const start = Date.now();
    const evilPattern = `${"a*".repeat(40)}b`;
    const evilInput = "a".repeat(200);
    expect(matchGlob(evilPattern, evilInput)).toBe(false);
    expect(Date.now() - start).toBeLessThan(100);
  });

  it("enforces entry-tier guard, readOnlyMode, deny-wins, fail-closed allowActions, and secondaryTargets", () => {
    const stateDir = makeTmpDir();
    const engine = new PermissionEngine(
      {
        toolExposure: "grouped",
        allowActions: ["*"],
        denyActions: ["shell_*", "github__delete_*"],
        readOnlyMode: false,
        auditLog: true,
      },
      stateDir
    );

    expect(
      engine.evaluate({ entryTool: "gemini_use_read", action: "fs_edit", tier: "write" })
    ).toMatchObject({ allowed: false, reasonCode: "ENTRY_TIER_MISMATCH" });

    expect(
      engine.evaluate({ entryTool: "gemini_use_write", action: "shell_exec", tier: "write" })
    ).toMatchObject({ allowed: false, reasonCode: "DENY_POLICY" });

    expect(
      engine.evaluate({
        entryTool: "gemini_use_write",
        action: "mcp_proxy_call",
        tier: "write",
        secondaryTargets: ["github__delete_repo"],
      })
    ).toMatchObject({ allowed: false, reasonCode: "DENY_POLICY" });

    expect(
      engine.evaluate({
        entryTool: "gemini_use_write",
        action: "mcp_proxy_call",
        tier: "write",
        secondaryTargets: ["github__list_issues"],
      })
    ).toMatchObject({ allowed: true });

    const failClosed = new PermissionEngine(
      {
        toolExposure: "grouped",
        allowActions: [],
        denyActions: [],
        readOnlyMode: false,
        auditLog: false,
      },
      stateDir
    );
    expect(
      failClosed.evaluate({ entryTool: "gemini_use_read", action: "fs_read", tier: "read" })
    ).toMatchObject({ allowed: false, reasonCode: "ALLOW_POLICY" });
  });

  it("persists runtime readOnlyMode kill-switch across restarts and refuses symlinks", () => {
    const stateDir = makeTmpDir();
    const engine1 = new PermissionEngine(
      {
        toolExposure: "grouped",
        allowActions: ["*"],
        denyActions: [],
        readOnlyMode: false,
        auditLog: true,
      },
      stateDir
    );

    expect(engine1.isReadOnlyMode()).toBe(false);
    engine1.setReadOnlyOverride(true);
    expect(engine1.isReadOnlyMode()).toBe(true);
    expect(readPersistedReadOnlyOverride(stateDir)).toBe(true);

    const engine2 = new PermissionEngine(
      {
        toolExposure: "grouped",
        allowActions: ["*"],
        denyActions: [],
        readOnlyMode: false,
        auditLog: true,
      },
      stateDir
    );
    expect(engine2.isReadOnlyMode()).toBe(true);
    expect(
      engine2.evaluate({ entryTool: "gemini_use_write", action: "fs_edit", tier: "write" })
    ).toMatchObject({ allowed: false, reasonCode: "READ_ONLY_MODE" });

    engine2.setReadOnlyOverride(false);
    expect(engine2.isReadOnlyMode()).toBe(false);

    // Symlink refusal on permissions-state.json
    const linkDir = makeTmpDir();
    const targetFile = path.join(linkDir, "real.json");
    fs.writeFileSync(targetFile, '{"readOnlyOverride":false}');
    fs.symlinkSync(targetFile, path.join(linkDir, "permissions-state.json"));
    expect(() => readPersistedReadOnlyOverride(linkDir)).toThrow(/symlink/i);
  });

  it("writes redacted JSONL audit logs and rotates at 5 MB", () => {
    const stateDir = makeTmpDir();
    const engine = new PermissionEngine(
      {
        toolExposure: "grouped",
        allowActions: ["*"],
        denyActions: [],
        readOnlyMode: false,
        auditLog: true,
      },
      stateDir
    );

    engine.recordAudit({
      entryTool: "gemini_use_read",
      action: "fs_read\n\x00",
      tier: "read",
      decision: "allow",
      durationMs: 12,
      isError: false,
    });

    const auditPath = path.join(stateDir, "logs", "tool-audit.jsonl");
    const content = fs.readFileSync(auditPath, "utf8").trim();
    const parsed = JSON.parse(content) as Record<string, unknown>;
    expect(parsed.action).toBe("fs_read");
    expect(parsed.decision).toBe("allow");
    expect(parsed.params).toBeUndefined();

    // Trigger 5 MB rotation
    fs.writeFileSync(auditPath, "x".repeat(5 * 1024 * 1024 + 16));
    engine.recordAudit({
      entryTool: "gemini_use_write",
      action: "fs_edit",
      tier: "write",
      decision: "deny",
      reasonCode: "READ_ONLY_MODE",
      durationMs: 0,
      isError: true,
    });

    expect(fs.existsSync(`${auditPath}.1`)).toBe(true);
    const rotatedCurrent = fs.readFileSync(auditPath, "utf8").trim();
    expect(JSON.parse(rotatedCurrent).reasonCode).toBe("READ_ONLY_MODE");
  });
});
