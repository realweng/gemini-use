import type { NormalizedAgentEvent, OutputParser } from "../types.js";

export class PlainTextParser implements OutputParser {
  parseLine(stream: "stdout" | "stderr", line: string): NormalizedAgentEvent[] {
    if (!line) return [];
    return [{ type: "output", ts: Date.now(), stream, text: line }];
  }
}
