import type { IsolationMode, ProviderManifest, TransportType } from "../config/schema.js";

export interface AgentRunRequest {
  taskId: string;
  providerId: string;
  prompt: string;
  workdir: string;
  sessionId?: string;
  extraArgs?: string[];
  isolation?: IsolationMode;
  timeoutMs?: number;
}

export type NormalizedAgentEvent =
  | { type: "started"; ts: number; pid?: number; pgid?: number; sessionId?: string }
  | { type: "progress"; ts: number; phase: string; message: string; percent?: number }
  | { type: "output"; ts: number; stream: "stdout" | "stderr"; text: string }
  | { type: "tool_call"; ts: number; name: string; status: "start" | "end" }
  | { type: "usage"; ts: number; inputTokens?: number; outputTokens?: number }
  | { type: "completed"; ts: number; exitCode: number; summary?: string }
  | { type: "failed"; ts: number; code: string; message: string };

export interface RunningHandle {
  externalId?: string;
  pid?: number;
  pgid?: number;
  processCmd?: string;
  done: Promise<{ exitCode: number | null; summary?: string; sessionId?: string }>;
  cancel(): Promise<void>;
}

export interface AgentProviderAdapter {
  readonly transport: TransportType;
  validateManifest(manifest: ProviderManifest): void;
  healthCheck(manifest: ProviderManifest): Promise<{ ok: boolean; detail: string }>;
  start(
    manifest: ProviderManifest,
    req: AgentRunRequest,
    emit: (ev: NormalizedAgentEvent) => void
  ): Promise<RunningHandle>;
}

export interface OutputParser {
  parseLine(stream: "stdout" | "stderr", line: string): NormalizedAgentEvent[];
}
