import type { ProviderManifest, TransportType } from "../config/schema.js";
import { AppError } from "../errors.js";
import type { PathGuard } from "../security/path-guard.js";
import { AcpAdapter } from "./adapters/acp.js";
import { CliAdapter } from "./adapters/cli.js";
import { HttpAdapter } from "./adapters/http.js";
import type { AgentProviderAdapter } from "./types.js";

export interface ProviderSummary {
  id: string;
  displayName: string;
  transport: TransportType;
  capabilities: Record<string, boolean>;
  health?: { ok: boolean; detail: string };
}

export class ProviderRegistry {
  private readonly manifests = new Map<string, ProviderManifest>();
  private readonly adapters = new Map<TransportType, AgentProviderAdapter>();

  constructor(providers: Record<string, ProviderManifest>, pathGuard?: PathGuard) {
    this.registerAdapter(new CliAdapter());
    this.registerAdapter(new HttpAdapter());
    this.registerAdapter(new AcpAdapter(pathGuard));

    for (const [id, manifest] of Object.entries(providers)) {
      this.manifests.set(id, { ...manifest, id });
    }
  }

  registerAdapter(adapter: AgentProviderAdapter): void {
    this.adapters.set(adapter.transport, adapter);
  }

  getManifest(providerId: string): ProviderManifest {
    const manifest = this.manifests.get(providerId);
    if (!manifest) {
      throw new AppError(
        "PROVIDER_NOT_FOUND",
        `Unknown provider "${providerId}". Registered providers: ${Array.from(this.manifests.keys()).join(", ")}`,
        { registered: Array.from(this.manifests.keys()) }
      );
    }
    return manifest;
  }

  getAdapter(transport: TransportType): AgentProviderAdapter {
    const adapter = this.adapters.get(transport);
    if (!adapter) {
      throw new AppError(
        "INVALID_INPUT",
        `Transport "${transport}" is not implemented (supported: ${Array.from(this.adapters.keys()).join(", ")}).`
      );
    }
    return adapter;
  }

  async list(checkHealth = false): Promise<ProviderSummary[]> {
    const results: ProviderSummary[] = [];
    for (const manifest of this.manifests.values()) {
      const summary: ProviderSummary = {
        id: manifest.id,
        displayName: manifest.displayName ?? manifest.id,
        transport: manifest.transport,
        capabilities: {
          streaming: Boolean(manifest.capabilities?.streaming),
          sessionResume: Boolean(manifest.capabilities?.sessionResume),
          cancel: Boolean(manifest.capabilities?.cancel),
          structuredEvents: Boolean(manifest.capabilities?.structuredEvents),
        },
      };

      if (checkHealth) {
        const adapter = this.adapters.get(manifest.transport);
        if (!adapter) {
          summary.health = { ok: false, detail: `Transport "${manifest.transport}" not enabled` };
        } else {
          summary.health = await adapter.healthCheck(manifest);
        }
      }
      results.push(summary);
    }
    return results;
  }
}
