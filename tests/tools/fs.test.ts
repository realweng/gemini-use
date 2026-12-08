import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PathGuard } from "../../src/security/path-guard.js";
import { handleFsEdit, handleFsRead } from "../../src/tools/fs.js";

const tmpDirs: string[] = [];

function makeCtx() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-use-fs-test-"));
  tmpDirs.push(dir);
  return {
    dir,
    ctx: {
      pathGuard: new PathGuard([dir], false),
      maxOutputChars: 30_000,
      headRatio: 0.2,
    },
  };
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("fs_read & fs_edit", () => {
  it("rejects binary files containing NUL bytes", async () => {
    const { dir, ctx } = makeCtx();
    const binFile = path.join(dir, "sample.bin");
    fs.writeFileSync(binFile, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));

    await expect(handleFsRead(ctx, { path: binFile })).rejects.toMatchObject({
      code: "BINARY_FILE",
    });
  });

  it("preserves literal $& and $$ during replace and replace_all without regex corruption", async () => {
    const { dir, ctx } = makeCtx();
    const target = path.join(dir, "script.sh");
    fs.writeFileSync(target, "echo PLACEHOLDER\necho PLACEHOLDER\n", { mode: 0o755 });

    const readOut = await handleFsRead(ctx, { path: target });
    const hashMatch = readOut.match(/sha256: ([a-f0-9]{64})/);
    expect(hashMatch).not.toBeNull();
    const hash = hashMatch![1];

    // Wrong hash triggers HASH_MISMATCH with current_hash
    await expect(
      handleFsEdit(ctx, {
        path: target,
        old_text: "PLACEHOLDER",
        new_text: "$& $$ $1",
        replace_all: true,
        expected_hash: "0".repeat(64),
      })
    ).rejects.toMatchObject({ code: "HASH_MISMATCH" });

    // Valid hash succeeds and preserves literal $& $$ $1 and executable bit
    await handleFsEdit(ctx, {
      path: target,
      old_text: "PLACEHOLDER",
      new_text: "$& $$ $1",
      replace_all: true,
      expected_hash: hash,
    });

    expect(fs.readFileSync(target, "utf8")).toBe("echo $& $$ $1\necho $& $$ $1\n");
    const mode = fs.statSync(target).mode & 0o777;
    expect(mode & 0o100).toBe(0o100);
  });

  it("supports dry_run diff preview and atomic create EEXIST rejection", async () => {
    const { dir, ctx } = makeCtx();
    const target = path.join(dir, "new.txt");

    await handleFsEdit(ctx, { path: target, mode: "create", new_text: "hello\nworld\n" });
    await expect(
      handleFsEdit(ctx, { path: target, mode: "create", new_text: "again" })
    ).rejects.toMatchObject({ code: "ALREADY_EXISTS" });

    const preview = await handleFsEdit(ctx, {
      path: target,
      old_text: "world",
      new_text: "gemini",
      dry_run: true,
    });
    expect(preview).toContain("-world");
    expect(preview).toContain("+gemini");
    // File untouched after dry_run
    expect(fs.readFileSync(target, "utf8")).toBe("hello\nworld\n");
  });

  it("renders bounded BFS directory trees with depth, default ignores, and symlink cycle/escape guards", async () => {
    const { dir, ctx } = makeCtx();
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-use-outside-"));
    tmpDirs.push(outside);
    fs.writeFileSync(path.join(outside, "secret.txt"), "nope", "utf8");

    fs.mkdirSync(path.join(dir, "src", "nested"), { recursive: true });
    fs.mkdirSync(path.join(dir, "node_modules", "pkg"), { recursive: true });
    fs.writeFileSync(path.join(dir, "src", "index.ts"), "export {};\n", "utf8");
    fs.writeFileSync(path.join(dir, "src", "nested", "deep.ts"), "export {};\n", "utf8");
    fs.writeFileSync(path.join(dir, "node_modules", "pkg", "ignored.js"), "", "utf8");
    fs.symlinkSync(dir, path.join(dir, "src", "loop"));
    fs.symlinkSync(outside, path.join(dir, "src", "escape"));

    const tree = await handleFsRead(ctx, { path: dir, depth: 3 });
    expect(tree).toContain("Directory Tree:");
    expect(tree).toContain("src/index.ts");
    expect(tree).toContain("src/nested/deep.ts");
    expect(tree).not.toContain("node_modules");
    expect(tree).not.toContain("secret.txt");
    expect(tree).toContain("skipped_symlinks=");
  });

  it("streams files larger than 2MB line-by-line with sha256: null", async () => {
    const { dir, ctx } = makeCtx();
    const bigFile = path.join(dir, "big.log");
    // ~2.2 MB file (~22,000 lines of 100 chars)
    const chunk = `${"x".repeat(99)}\n`;
    const lines = Array.from({ length: 23_000 }, (_, i) => (i === 9 ? "LINE_TEN_MARKER\n" : chunk)).join("");
    fs.writeFileSync(bigFile, lines, "utf8");

    const out = await handleFsRead(ctx, { path: bigFile, start_line: 8, end_line: 12 });
    expect(out).toContain("sha256: null");
    expect(out).toContain("LINE_TEN_MARKER");
  });
});
