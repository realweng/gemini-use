import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BoundedOutputBuffer, readJsonlLog, TaskLogStream } from "../../src/runtime/log-stream.js";

const tmpDirs: string[] = [];

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-use-log-test-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("BoundedOutputBuffer & TaskLogStream", () => {
  it("preserves 20% head and 80% tail when output overflows", () => {
    const buf = new BoundedOutputBuffer(100, 0.2);
    buf.append("HEAD_START_1234567890_");
    buf.append("M".repeat(500));
    buf.append("_TAIL_END_9876543210");

    const rendered = buf.render("/tmp/full.jsonl");
    expect(buf.getOmittedChars()).toBeGreaterThan(0);
    expect(rendered.startsWith("HEAD_START_123456789")).toBe(true);
    expect(rendered.endsWith("_TAIL_END_9876543210")).toBe(true);
    expect(rendered).toContain("full log: /tmp/full.jsonl");
  });

  it("decodes multi-byte UTF-8 Chinese characters cleanly across chunk boundaries", async () => {
    const dir = makeTmpDir();
    const stream = new TaskLogStream(path.join(dir, "utf8.jsonl"), 1000, 0.2);
    const full = Buffer.from("你好世界统一网关", "utf8");
    // Split mid-character (each Chinese char is 3 bytes)
    const part1 = stream.decodeChunk("stdout", full.subarray(0, 4));
    const part2 = stream.decodeChunk("stdout", full.subarray(4));
    const flushed = stream.flushDecoders().stdout;
    await stream.close();

    expect(part1 + part2 + flushed).toBe("你好世界统一网关");
  });

  it("writes JSONL with monotonic seq and supports incremental offsetLine reads", async () => {
    const dir = makeTmpDir();
    const logPath = path.join(dir, "task.jsonl");
    const stream = new TaskLogStream<{ msg: string }>(logPath, 1000, 0.2);

    stream.writeEvent({ msg: "one" });
    stream.writeEvent({ msg: "two" });
    stream.writeEvent({ msg: "three" });
    await stream.close();

    const first = await readJsonlLog(logPath, { offsetLine: 0, tailLines: 2 });
    expect(first.lines).toHaveLength(2);
    expect(first.totalLines).toBe(3);
    expect(first.nextOffsetLine).toBe(2);
    expect(JSON.parse(first.lines[0]).seq).toBe(1);

    const second = await readJsonlLog(logPath, { offsetLine: first.nextOffsetLine, tailLines: 2 });
    expect(second.lines).toHaveLength(1);
    expect(second.nextOffsetLine).toBe(3);
    expect(JSON.parse(second.lines[0]).event.msg).toBe("three");
  });
});
