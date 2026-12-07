import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PathGuard } from "../../src/security/path-guard.js";
import { handleFsSearch } from "../../src/tools/search.js";

const tmpDirs: string[] = [];

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-use-search-test-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("fs_search (streaming ripgrep)", () => {
  it("caps global matches across files and marks truncated=true", async () => {
    const dir = makeTmpDir();
    for (let i = 0; i < 5; i++) {
      fs.writeFileSync(
        path.join(dir, `file${i}.ts`),
        "const needle = 1;\nconst needle = 2;\nconst needle = 3;\n",
        "utf8"
      );
    }

    const ctx = {
      pathGuard: new PathGuard([dir], false),
      maxOutputChars: 30_000,
      headRatio: 0.2,
    };

    const res = await handleFsSearch(ctx, { query: "needle", path: dir, max_results: 4 });
    expect(res).toContain("4 matches (truncated: true)");

    const noMatch = await handleFsSearch(ctx, { query: "nonexistent_xyz_999", path: dir });
    expect(noMatch).toContain("No matches");
  });
});
