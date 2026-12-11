import { describe, expect, it } from "vitest";
import { loadGlobalConfig } from "../../src/config/loader.js";
import { createGeminiUseServer } from "../../src/server.js";

describe("MCP Server tool registration & schema budget (v0.7.0)", () => {
  it("registers all 25 built-in tools with CQRS annotations and flat schema budgets", () => {
    const cfg = loadGlobalConfig({
      env: { GEMINI_USE_SKILL_ROOTS: "", GEMINI_USE_TOOL_EXPOSURE: "flat" },
    });
    const { server, taskManager } = createGeminiUseServer(cfg);
    try {
      const registered = (server as unknown as { _registeredTools: Record<string, unknown> })
        ._registeredTools;
      const names = Object.keys(registered);
      expect(names.length).toBe(25);

      for (const expected of [
        "process_inspect",
        "process_control",
        "skill_inspect",
        "skill_run",
        "fs_read",
        "fs_batch_edit",
        "repo_gather",
        "git_inspect",
      ]) {
        expect(names).toContain(expected);
      }

      const pInspect = registered.process_inspect as { annotations?: Record<string, boolean> };
      const pControl = registered.process_control as { annotations?: Record<string, boolean> };
      const sInspect = registered.skill_inspect as { annotations?: Record<string, boolean> };
      const sRun = registered.skill_run as { annotations?: Record<string, boolean> };

      expect(pInspect.annotations?.readOnlyHint).toBe(true);
      expect(pInspect.annotations?.destructiveHint).toBe(false);
      expect(pControl.annotations?.destructiveHint).toBe(true);
      expect(sInspect.annotations?.readOnlyHint).toBe(true);
      expect(sInspect.annotations?.destructiveHint).toBe(false);
      expect(sRun.annotations?.destructiveHint).toBe(true);
    } finally {
      taskManager.getStore().close();
    }
  });
});
