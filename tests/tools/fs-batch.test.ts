import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { rollbackGitCheckpoint } from "../../src/git/checkpoint.js";
import { PathGuard } from "../../src/security/path-guard.js";
import { handleFsBatchEdit, handleFsReadMany } from "../../src/tools/fs-batch.js";
import { handleRepoGather } from "../../src/tools/gather.js";
import { ShellRunner } from "../../src/tools/shell.js";

const tmpDirs: string[] = [];

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-use-fs-batch-test-"));
  tmpDirs.push(dir);
  return dir;
}

function initGitRepo(dir: string): void {
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir });
  fs.writeFileSync(path.join(dir, "base.txt"), "hello\nworld\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: dir });
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("fs_read_many & fs_batch_edit", () => {
  it("fs_read_many reads multiple files with dynamic budget and continue_on_error", async () => {
    const dir = makeTmpDir();
    fs.writeFileSync(path.join(dir, "a.txt"), "alpha\nbeta\n", "utf8");
    fs.writeFileSync(path.join(dir, "b.txt"), "gamma\ndelta\n", "utf8");

    const ctx = {
      pathGuard: new PathGuard([dir]),
      maxOutputChars: 8000,
      headRatio: 0.2,
    };

    const res = await handleFsReadMany(ctx, {
      items: [
        { path: path.join(dir, "a.txt") },
        { path: path.join(dir, "missing.txt") },
        { path: path.join(dir, "b.txt") },
      ],
      continue_on_error: true,
    });

    expect(res).toContain("2 succeeded, 1 failed");
    expect(res).toContain("alpha");
    expect(res).toContain("[ERROR: NOT_FOUND]");
    expect(res).toContain("gamma");

    await expect(
      handleFsReadMany(ctx, {
        items: [{ path: path.join(dir, "missing.txt") }],
        continue_on_error: false,
      })
    ).rejects.toThrow(/failed at item #1/);
  });

  it("fs_batch_edit validates in Phase 1 with zero disk writes on error", async () => {
    const dir = makeTmpDir();
    const fileA = path.join(dir, "a.ts");
    const fileB = path.join(dir, "b.ts");
    fs.writeFileSync(fileA, "const a = 1;\n", "utf8");
    fs.writeFileSync(fileB, "const b = 2;\n", "utf8");

    const ctx = {
      pathGuard: new PathGuard([dir]),
      maxOutputChars: 30_000,
      headRatio: 0.2,
    };

    await expect(
      handleFsBatchEdit(ctx, {
        auto_checkpoint: false,
        edits: [
          { path: fileA, old_text: "const a = 1;", new_text: "const a = 100;" },
          { path: fileB, old_text: "NON_EXISTENT", new_text: "const b = 200;" },
        ],
      })
    ).rejects.toThrow(/Edit #2/);

    // fileA must remain untouched because Phase 1 failed on edit #2
    expect(fs.readFileSync(fileA, "utf8")).toBe("const a = 1;\n");
  });

  it("fs_batch_edit composes same-file multi-edits, preserves Windows CRLF, blocks .git, and auto-checkpoints", async () => {
    const dir = makeTmpDir();
    initGitRepo(dir);

    const winFile = path.join(dir, "win.txt");
    fs.writeFileSync(winFile, "line1\r\nline2\r\nline3\r\n", "utf8");
    execFileSync("git", ["add", "win.txt"], { cwd: dir });
    execFileSync("git", ["commit", "-q", "-m", "add crlf file"], { cwd: dir });

    const ctx = {
      pathGuard: new PathGuard([dir]),
      maxOutputChars: 30_000,
      headRatio: 0.2,
    };

    // Blocks .git internals
    await expect(
      handleFsBatchEdit(ctx, {
        edits: [{ path: path.join(dir, ".git", "config"), mode: "overwrite", new_text: "bad" }],
      })
    ).rejects.toThrow(/\.git internal/);

    // Multi-edit same file + create new file + default auto_checkpoint: true
    const newFile = path.join(dir, "nested", "created.ts");
    const outRaw = await handleFsBatchEdit(ctx, {
      edits: [
        { path: winFile, old_text: "line1\nline2", new_text: "LINE_1\nLINE_2" },
        { path: winFile, old_text: "line3", new_text: "LINE_3" },
        { path: newFile, mode: "create", new_text: "export const ok = true;\n" },
      ],
    });
    const out = JSON.parse(outRaw) as {
      ok: boolean;
      files_modified: number;
      checkpoints: Record<string, string>;
    };

    expect(out.ok).toBe(true);
    expect(out.files_modified).toBe(2);
    // Original CRLF preserved!
    expect(fs.readFileSync(winFile, "utf8")).toBe("LINE_1\r\nLINE_2\r\nLINE_3\r\n");
    expect(fs.readFileSync(newFile, "utf8")).toBe("export const ok = true;\n");

    // Auto-checkpoint created and can roll back cleanly
    const repoKeys = Object.keys(out.checkpoints);
    expect(repoKeys.length).toBe(1);
    await rollbackGitCheckpoint(dir, out.checkpoints[repoKeys[0]!]!);
    expect(fs.readFileSync(winFile, "utf8")).toBe("line1\r\nline2\r\nline3\r\n");
    expect(fs.existsSync(newFile)).toBe(false);
  });

  it("supports outline mode, repo_gather, patch mode, strict UTF-8, and verify_cmds rollback", async () => {
    const dir = makeTmpDir();
    initGitRepo(dir);
    const srcFile = path.join(dir, "math.ts");
    fs.writeFileSync(
      srcFile,
      [
        "export function add(a: number, b: number) {",
        "  return a + b;",
        "}",
        "",
        "export function mul(a: number, b: number) {",
        "  return a * b;",
        "}",
        "",
      ].join("\n"),
      "utf8"
    );
    const badUtf8 = path.join(dir, "latin1.txt");
    fs.writeFileSync(badUtf8, Buffer.from([0x61, 0xff, 0x62]));

    const pathGuard = new PathGuard([dir]);
    const shellRunner = new ShellRunner({
      pathGuard,
      maxOutputChars: 30_000,
      headRatio: 0.2,
    });
    const ctx = {
      pathGuard,
      maxOutputChars: 30_000,
      headRatio: 0.2,
      shellRunner,
    };

    // 1. fs_read_many outline mode
    const outlineOut = await handleFsReadMany(ctx, {
      mode: "outline",
      items: [{ path: srcFile }],
    });
    expect(outlineOut).toContain("export function add");
    expect(outlineOut).toContain("export function mul");

    // 2. repo_gather 1-popup discovery
    const gatherOut = await handleRepoGather(ctx, {
      workdir: dir,
      query: "export function",
      outline_only: true,
    });
    expect(gatherOut).toContain("Git Orientation");
    expect(gatherOut).toContain("export function add");

    // 3. Strict UTF-8 rejects invalid bytes instead of silently corrupting
    await expect(
      handleFsBatchEdit(ctx, {
        auto_checkpoint: false,
        edits: [{ path: badUtf8, mode: "replace", old_text: "a", new_text: "x" }],
      })
    ).rejects.toMatchObject({ code: "BINARY_FILE" });

    // 4. Unified diff patch mode + verify_cmds + rollback_on_verify_fail
    const failResRaw = await handleFsBatchEdit(ctx, {
      auto_checkpoint: false,
      edits: [
        {
          path: srcFile,
          mode: "patch",
          patch: [
            "@@ -1,3 +1,3 @@",
            " export function add(a: number, b: number) {",
            "-  return a + b;",
            "+  return a - b;",
            " }",
          ].join("\n"),
        },
      ],
      verify_cmds: ["exit 1"],
      verify_cwd: dir,
      rollback_on_verify_fail: true,
    });
    const failRes = JSON.parse(failResRaw) as {
      ok: boolean;
      verification: { ok: boolean; rolled_back: boolean };
    };
    expect(failRes.ok).toBe(false);
    expect(failRes.verification.ok).toBe(false);
    expect(failRes.verification.rolled_back).toBe(true);
    expect(fs.readFileSync(srcFile, "utf8")).toContain("return a + b;");
  });

  it("supports single-file delete/rename, case-only two-hop rename, symlink lstat unlink, .git guard, and non-Git LIFO rollback", async () => {
    const dir = makeTmpDir();
    const fileA = path.join(dir, "foo.ts");
    const fileB = path.join(dir, "remove-me.ts");
    const targetOutside = path.join(dir, "keep-target.txt");
    const symFile = path.join(dir, "link.txt");
    const subDir = path.join(dir, "subdir");
    fs.mkdirSync(subDir);
    fs.writeFileSync(fileA, "export const x = 1;\n", "utf8");
    fs.writeFileSync(fileB, "export const bye = true;\n", "utf8");
    fs.writeFileSync(targetOutside, "KEEP_ME\n", "utf8");
    fs.symlinkSync(targetOutside, symFile);
    fs.writeFileSync(path.join(dir, ".gitignore"), "dist/\n", "utf8");

    const pathGuard = new PathGuard([dir]);
    const shellRunner = new ShellRunner({ pathGuard, maxOutputChars: 30_000, headRatio: 0.2 });
    const ctx = { pathGuard, maxOutputChars: 30_000, headRatio: 0.2, shellRunner };

    // Reject directory delete & rename
    await expect(
      handleFsBatchEdit(ctx, { auto_checkpoint: false, edits: [{ path: subDir, mode: "delete" }] })
    ).rejects.toThrow(/directory/);
    await expect(
      handleFsBatchEdit(ctx, {
        auto_checkpoint: false,
        edits: [{ path: subDir, mode: "rename", new_path: path.join(dir, "subdir2") }],
      })
    ).rejects.toThrow(/directory/);

    // Dry-run renders DELETE / RENAME summaries
    const dryOut = await handleFsBatchEdit(ctx, {
      dry_run: true,
      edits: [
        { path: fileA, mode: "rename", new_path: path.join(dir, "Foo.ts") },
        { path: fileB, mode: "delete" },
      ],
    });
    expect(dryOut).toContain("RENAME");
    expect(dryOut).toContain("DELETE");

    // Case-only rename + follow-up replace on new casing + symlink unlink (target preserved!) + .gitignore allowed
    const okOut = JSON.parse(
      await handleFsBatchEdit(ctx, {
        auto_checkpoint: false,
        edits: [
          { path: fileA, mode: "rename", new_path: path.join(dir, "Foo.ts") },
          { path: path.join(dir, "Foo.ts"), mode: "replace", old_text: "x = 1", new_text: "x = 2" },
          { path: symFile, mode: "delete" },
          { path: path.join(dir, ".gitignore"), mode: "replace", old_text: "dist/", new_text: "dist/\ncoverage/" },
        ],
      })
    );
    expect(okOut.ok).toBe(true);
    expect(fs.readdirSync(dir)).toContain("Foo.ts");
    expect(fs.readFileSync(path.join(dir, "Foo.ts"), "utf8")).toContain("x = 2");
    expect(fs.existsSync(symFile)).toBe(false);
    expect(fs.readFileSync(targetOutside, "utf8")).toBe("KEEP_ME\n");

    // Non-Git LIFO staging rollback on verify_cmds failure restores deleted & renamed files
    const rbOut = JSON.parse(
      await handleFsBatchEdit(ctx, {
        auto_checkpoint: false,
        edits: [
          { path: fileB, mode: "delete" },
          { path: path.join(dir, "Foo.ts"), mode: "rename", new_path: path.join(dir, "Bar.ts") },
        ],
        verify_cmds: ["exit 1"],
        verify_cwd: dir,
        rollback_on_verify_fail: true,
      })
    );
    expect(rbOut.ok).toBe(false);
    expect(rbOut.verification.rolled_back).toBe(true);
    expect(fs.readFileSync(fileB, "utf8")).toContain("bye = true");
    expect(fs.existsSync(path.join(dir, "Foo.ts"))).toBe(true);
    expect(fs.existsSync(path.join(dir, "Bar.ts"))).toBe(false);

    // Rename collision with overwrite: false is rejected cleanly
    await expect(
      handleFsBatchEdit(ctx, {
        auto_checkpoint: false,
        edits: [{ path: fileB, mode: "rename", new_path: path.join(dir, "Foo.ts"), overwrite: false }],
      })
    ).rejects.toMatchObject({ code: "ALREADY_EXISTS" });
  });
});
