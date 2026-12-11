import type { ParserType } from "../../config/schema.js";
import type { NormalizedAgentEvent, OutputParser } from "../types.js";
import { PlainTextParser } from "./plain-text.js";

function createNdjsonParser(
  variant: "ndjson-claude" | "ndjson-codex" | "ndjson-generic"
): OutputParser {
  let emittedSessionId: string | null = null;

  const maybeEmitSession = (ts: number, candidate: unknown, events: NormalizedAgentEvent[]) => {
    if (typeof candidate === "string" && candidate.length > 0 && candidate !== emittedSessionId) {
      emittedSessionId = candidate;
      events.push({ type: "started", ts, sessionId: candidate });
    }
  };

  return {
    parseLine(stream, line) {
      if (!line.trim()) return [];
      const ts = Date.now();
      if (stream === "stderr") {
        const events: NormalizedAgentEvent[] = [];
        if (variant === "ndjson-generic") {
          // Strip ANSI escape sequences before extracting Kimi session ID
          const cleanLine = line.replace(/\u001b\[[0-9;]*[a-zA-Z]/g, "");
          const resumeMatch = cleanLine.match(
            /To resume this session:\s+kimi\s+(?:-r|-S|--session)\s+["']?([A-Za-z0-9][A-Za-z0-9._:-]*)["']?/
          );
          if (resumeMatch?.[1]) {
            maybeEmitSession(ts, resumeMatch[1], events);
          }
        }
        events.push({ type: "output", ts, stream, text: line });
        return events;
      }

      let obj: Record<string, unknown>;
      try {
        const parsed = JSON.parse(line);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return [{ type: "output", ts, stream, text: line }];
        }
        obj = parsed as Record<string, unknown>;
      } catch {
        return [{ type: "output", ts, stream, text: line }];
      }

      const events: NormalizedAgentEvent[] = [];

      if (variant === "ndjson-claude") {
        // Drop high-frequency thinking token heartbeats that flood JSONL logs
        if (obj.type === "system" && obj.subtype === "thinking_tokens") {
          return [];
        }

        maybeEmitSession(ts, obj.session_id, events);

        if (obj.type === "assistant" && obj.message && typeof obj.message === "object") {
          events.push({ type: "output", ts, stream: "stdout", text: JSON.stringify(obj.message) });
        } else if (obj.type === "result") {
          events.push({
            type: "progress",
            ts,
            phase: "result",
            message: typeof obj.result === "string" ? obj.result : JSON.stringify(obj),
          });
        } else {
          events.push({ type: "output", ts, stream: "stdout", text: line });
        }
        return events;
      }

      if (variant === "ndjson-codex") {
        maybeEmitSession(ts, obj.thread_id, events);
        if (
          typeof obj.type === "string" &&
          (obj.type === "item.completed" || obj.type === "turn.completed")
        ) {
          events.push({ type: "progress", ts, phase: obj.type, message: line });
        } else {
          events.push({ type: "output", ts, stream: "stdout", text: line });
        }
        return events;
      }

      // ndjson-generic
      maybeEmitSession(ts, obj.session_id, events);
      if (typeof obj.message === "string" && typeof obj.type === "string") {
        events.push({ type: "progress", ts, phase: obj.type, message: obj.message });
      } else {
        events.push({ type: "output", ts, stream: "stdout", text: line });
      }
      return events;
    },
  };
}

export function createOutputParser(type: ParserType): OutputParser {
  if (type === "plain-text") {
    return new PlainTextParser();
  }
  return createNdjsonParser(type);
}
