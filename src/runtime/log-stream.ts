import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import readline from "node:readline";
import { StringDecoder } from "node:string_decoder";

export class BoundedOutputBuffer {
  private readonly headLimit: number;
  private readonly tailLimit: number;
  private head = "";
  private tail = "";
  private omittedChars = 0;

  constructor(maxChars = 30_000, headRatio = 0.2) {
    const safeMax = Math.max(100, maxChars);
    const safeRatio = Math.min(0.5, Math.max(0.05, headRatio));
    this.headLimit = Math.floor(safeMax * safeRatio);
    this.tailLimit = Math.max(1, safeMax - this.headLimit);
  }

  append(chunk: string): void {
    if (!chunk) return;
    let remaining = chunk;

    if (this.head.length < this.headLimit) {
      const need = this.headLimit - this.head.length;
      if (remaining.length <= need) {
        this.head += remaining;
        return;
      }
      this.head += remaining.slice(0, need);
      remaining = remaining.slice(need);
    }

    if (remaining.length >= this.tailLimit) {
      this.omittedChars += this.tail.length + (remaining.length - this.tailLimit);
      this.tail = remaining.slice(remaining.length - this.tailLimit);
    } else {
      const combined = this.tail + remaining;
      if (combined.length > this.tailLimit) {
        const overflow = combined.length - this.tailLimit;
        this.omittedChars += overflow;
        this.tail = combined.slice(overflow);
      } else {
        this.tail = combined;
      }
    }
  }

  getOmittedChars(): number {
    return this.omittedChars;
  }

  render(fullLogPath?: string): string {
    if (this.omittedChars === 0) {
      return this.head + this.tail;
    }
    const logHint = fullLogPath ? `, full log: ${fullLogPath}` : "";
    return `${this.head}\n\n... [truncated ${this.omittedChars} chars${logHint}] ...\n\n${this.tail}`;
  }
}

export interface JsonlLogEntry<T = unknown> {
  seq: number;
  ts: number;
  event: T;
}

export class TaskLogStream<T = unknown> {
  readonly logPath: string;
  private readonly buffer: BoundedOutputBuffer;
  private readonly stdoutDecoder = new StringDecoder("utf8");
  private readonly stderrDecoder = new StringDecoder("utf8");
  private writeStream: fs.WriteStream | null = null;
  private seq = 0;

  constructor(logPath: string, maxChars = 30_000, headRatio = 0.2) {
    this.logPath = logPath;
    this.buffer = new BoundedOutputBuffer(maxChars, headRatio);
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    this.writeStream = fs.createWriteStream(logPath, { flags: "a", encoding: "utf8" });
  }

  decodeChunk(stream: "stdout" | "stderr", chunk: Buffer): string {
    return stream === "stdout"
      ? this.stdoutDecoder.write(chunk)
      : this.stderrDecoder.write(chunk);
  }

  flushDecoders(): { stdout: string; stderr: string } {
    return {
      stdout: this.stdoutDecoder.end(),
      stderr: this.stderrDecoder.end(),
    };
  }

  appendText(text: string): void {
    this.buffer.append(text);
  }

  writeEvent(event: T): JsonlLogEntry<T> {
    const entry: JsonlLogEntry<T> = {
      seq: ++this.seq,
      ts: Date.now(),
      event,
    };
    if (this.writeStream && !this.writeStream.destroyed) {
      this.writeStream.write(`${JSON.stringify(entry)}\n`);
    }
    return entry;
  }

  renderMemoryPreview(): string {
    return this.buffer.render(this.logPath);
  }

  async close(): Promise<void> {
    const ws = this.writeStream;
    this.writeStream = null;
    if (!ws || ws.destroyed) return;
    await new Promise<void>((resolve) => {
      ws.end(() => resolve());
    });
  }
}

export interface ReadJsonlResult {
  lines: string[];
  totalLines: number;
  nextOffsetLine: number;
}

export async function readJsonlLog(
  logPath: string,
  options: { offsetLine?: number; tailLines?: number } = {}
): Promise<ReadJsonlResult> {
  try {
    await fsp.access(logPath);
  } catch {
    return { lines: [], totalLines: 0, nextOffsetLine: 0 };
  }

  const rl = readline.createInterface({
    input: fs.createReadStream(logPath, { encoding: "utf8" }),
    crlfDelay: Infinity,
  });

  const collected: string[] = [];
  let totalLines = 0;
  const offset = options.offsetLine;
  const tail = Math.max(1, Math.min(options.tailLines ?? 80, 500));

  for await (const line of rl) {
    if (!line.trim()) continue;
    if (offset !== undefined) {
      if (totalLines >= offset && collected.length < tail) {
        collected.push(line);
      }
    } else {
      collected.push(line);
      if (collected.length > tail) {
        collected.shift();
      }
    }
    totalLines++;
  }

  const nextOffsetLine =
    offset !== undefined ? Math.min(totalLines, offset + collected.length) : totalLines;

  return { lines: collected, totalLines, nextOffsetLine };
}
