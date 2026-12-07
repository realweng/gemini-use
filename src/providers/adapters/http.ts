import type { ProviderManifest } from "../../config/schema.js";
import { AppError } from "../../errors.js";
import type {
  AgentProviderAdapter,
  AgentRunRequest,
  NormalizedAgentEvent,
  RunningHandle,
} from "../types.js";

function expandEnvPlaceholders(value: string, env: NodeJS.ProcessEnv = process.env): string {
  return value.replace(/\$\{([A-Z0-9_]+)\}/gi, (_, key: string) => env[key] ?? "");
}

export class HttpAdapter implements AgentProviderAdapter {
  readonly transport = "http" as const;

  validateManifest(manifest: ProviderManifest): void {
    if (!manifest.dispatchPath) {
      throw new AppError(
        "INVALID_INPUT",
        `HTTP provider "${manifest.id}" requires dispatchPath.`
      );
    }
  }

  private resolveBaseUrl(manifest: ProviderManifest): string {
    const raw = manifest.baseUrl ?? "";
    const expanded = expandEnvPlaceholders(raw).trim().replace(/\/+$/, "");
    if (!expanded) {
      throw new AppError(
        "INVALID_INPUT",
        `HTTP provider "${manifest.id}" has empty baseUrl. Configure baseUrl or set the referenced env var.`
      );
    }
    return expanded;
  }

  async healthCheck(manifest: ProviderManifest): Promise<{ ok: boolean; detail: string }> {
    let baseUrl: string;
    try {
      baseUrl = this.resolveBaseUrl(manifest);
    } catch (err) {
      return { ok: false, detail: err instanceof Error ? err.message : String(err) };
    }
    try {
      const res = await fetch(baseUrl, { method: "GET", signal: AbortSignal.timeout(3_000) });
      return { ok: res.status < 500, detail: `${baseUrl} (HTTP ${res.status})` };
    } catch (err) {
      return { ok: false, detail: `${baseUrl}: ${err instanceof Error ? err.message : String(err)}` };
    }
  }

  async start(
    manifest: ProviderManifest,
    req: AgentRunRequest,
    emit: (ev: NormalizedAgentEvent) => void
  ): Promise<RunningHandle> {
    this.validateManifest(manifest);
    const baseUrl = this.resolveBaseUrl(manifest);
    const dispatchPath = manifest.dispatchPath ?? "/api/tasks";
    const url = `${baseUrl}${dispatchPath.startsWith("/") ? dispatchPath : `/${dispatchPath}`}`;
    const timeoutMs = req.timeoutMs ?? manifest.timeoutMs ?? 30_000;

    const headers: Record<string, string> = { "Content-Type": "application/json" };
    for (const [k, v] of Object.entries(manifest.headers ?? {})) {
      headers[k] = expandEnvPlaceholders(v);
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    emit({ type: "started", ts: Date.now() });

    let externalId: string | undefined;
    const done = (async () => {
      try {
        const res = await fetch(url, {
          method: "POST",
          headers,
          body: JSON.stringify({
            taskId: req.taskId,
            workdir: req.workdir,
            prompt: req.prompt,
            sessionId: req.sessionId,
            extraArgs: req.extraArgs ?? [],
          }),
          signal: controller.signal,
        });

        const bodyText = await res.text();
        if (!res.ok) {
          const msg = `HTTP provider "${manifest.id}" (${url}) returned HTTP ${res.status}: ${bodyText.slice(0, 2000)}`;
          emit({ type: "failed", ts: Date.now(), code: "HTTP_ERROR", message: msg });
          return { exitCode: 1, summary: msg };
        }

        let sessionId: string | undefined;
        try {
          const parsed = JSON.parse(bodyText) as Record<string, unknown>;
          if (typeof parsed.taskId === "string") externalId = parsed.taskId;
          else if (typeof parsed.id === "string") externalId = parsed.id;
          if (typeof parsed.sessionId === "string") sessionId = parsed.sessionId;
          else if (typeof parsed.session_id === "string") sessionId = parsed.session_id;
        } catch {
          // Non-JSON plain response is allowed
        }

        emit({ type: "output", ts: Date.now(), stream: "stdout", text: bodyText });
        return { exitCode: 0, summary: bodyText, sessionId };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        emit({ type: "failed", ts: Date.now(), code: "HTTP_ERROR", message: msg });
        return { exitCode: 1, summary: `Failed to reach ${url}: ${msg}` };
      } finally {
        clearTimeout(timer);
      }
    })();

    return {
      externalId,
      done,
      async cancel() {
        controller.abort();
      },
    };
  }
}
