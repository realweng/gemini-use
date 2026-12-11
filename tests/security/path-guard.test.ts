import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AppError } from "../../src/errors.js";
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

describe("PathGuard", () => {
  it("blocks paths outside allowed roots with PATH_OUTSIDE_ROOT", async () => {
    const allowed = makeTmpDir("gemini-use-allowed-");
    const outside = makeTmpDir("gemini-use-outside-");
    const guard = new PathGuard([allowed], false);

    await expect(guard.resolve(path.join(outside, "secret.txt"))).rejects.toMatchObject({
      code: "PATH_OUTSIDE_ROOT",
    });
  });

  it("blocks symlink escapes pointing outside allowed roots with SYMLINK_ESCAPE", async () => {
    const allowed = makeTmpDir("gemini-use-allowed-");
    const outside = makeTmpDir("gemini-use-outside-");
    const secretFile = path.join(outside, "secret.txt");
    fs.writeFileSync(secretFile, "top-secret", "utf8");

    const linkPath = path.join(allowed, "escape-link");
    fs.symlinkSync(outside, linkPath);

    const guard = new PathGuard([allowed], false);
    await expect(guard.resolve(path.join(linkPath, "secret.txt"))).rejects.toMatchObject({
      code: "SYMLINK_ESCAPE",
    });
  });

  it("resolves non-existent files via nearest existing ancestor realpath", async () => {
    const allowed = makeTmpDir("gemini-use-allowed-");
    const guard = new PathGuard([allowed], false);
    const nested = path.join(allowed, "a", "b", "new-file.ts");
    const resolved = await guard.resolve(nested);
    expect(resolved.endsWith(path.join("a", "b", "new-file.ts"))).toBe(true);
  });

  it("handles root '/' in allowedRoots without double-slash prefix bug", async () => {
    const guard = new PathGuard([path.sep], false);
    const resolved = await guard.resolve(os.tmpdir());
    expect(resolved.startsWith(path.sep)).toBe(true);
  });

  it("throws INVALID_INPUT on empty path", async () => {
    const allowed = makeTmpDir("gemini-use-allowed-");
    const guard = new PathGuard([allowed], false);
    await expect(guard.resolve("   ")).rejects.toBeInstanceOf(AppError);
  });

  it("permits non-existent managedRoots without exposing them in allowedRoots and blocks cross-compartment symlinks", async () => {
    const allowed = makeTmpDir("gemini-use-allowed-");
    const stateParent = makeTmpDir("gemini-use-state-");
    const outside = makeTmpDir("gemini-use-outside-");
    const symlinkBase = path.join(makeTmpDir("gemini-use-linkbase-"), "state-link");
    fs.symlinkSync(stateParent, symlinkBase);

    const managedWorktrees = path.join(symlinkBase, "worktrees");
    const guard = new PathGuard([allowed], false, [managedWorktrees]);

    expect(guard.getPrimaryRoot()).toBe(fs.realpathSync(allowed));
    expect(guard.getAllowedRoots()).toEqual([fs.realpathSync(allowed)]);
    expect(guard.getManagedRoots()).toEqual([path.join(fs.realpathSync(stateParent), "worktrees")]);

    // Worktree subdir created after construction resolves cleanly
    const wtDir = path.join(stateParent, "worktrees", "kimi-1234");
    fs.mkdirSync(wtDir, { recursive: true });
    const wtFile = path.join(wtDir, "index.ts");
    fs.writeFileSync(wtFile, "export const x = 1;\n", "utf8");
    const resolvedWt = await guard.resolve(wtFile);
    expect(resolvedWt).toBe(fs.realpathSync(wtFile));

    // Sibling prefix collision is rejected
    const evilSibling = path.join(stateParent, "worktrees-evil", "file.ts");
    await expect(guard.resolve(evilSibling)).rejects.toMatchObject({
      code: "PATH_OUTSIDE_ROOT",
    });

    // Cross-compartment symlink: allowedRoot -> managedRoot must be SYMLINK_ESCAPE
    const hopToManaged = path.join(allowed, "hop-to-wt");
    fs.symlinkSync(wtDir, hopToManaged);
    await expect(guard.resolve(path.join(hopToManaged, "index.ts"))).rejects.toMatchObject({
      code: "SYMLINK_ESCAPE",
    });

    // Cross-compartment symlink: managedRoot -> allowedRoot must be SYMLINK_ESCAPE
    const allowedFile = path.join(allowed, "app.ts");
    fs.writeFileSync(allowedFile, "export {};\n", "utf8");
    const hopToAllowed = path.join(wtDir, "hop-to-allowed");
    fs.symlinkSync(allowed, hopToAllowed);
    await expect(
      guard.resolve(path.join(managedWorktrees, "kimi-1234", "hop-to-allowed", "app.ts"))
    ).rejects.toMatchObject({
      code: "SYMLINK_ESCAPE",
    });

    // Symlink escaping managedRoot -> outside must be SYMLINK_ESCAPE
    const hopToOutside = path.join(wtDir, "hop-to-outside");
    fs.symlinkSync(outside, hopToOutside);
    await expect(
      guard.resolve(path.join(managedWorktrees, "kimi-1234", "hop-to-outside", "x.txt"))
    ).rejects.toMatchObject({
      code: "SYMLINK_ESCAPE",
    });
  });
});
