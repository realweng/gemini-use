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
});
