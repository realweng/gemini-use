import { loadGlobalConfig } from "../config/loader.js";
import {
  PermissionEngine,
  readPersistedReadOnlyOverride,
} from "../security/permission-engine.js";
import { callAdminIpc } from "../transport/admin-ipc.js";

function parseOnOff(raw: string | undefined): boolean | null {
  if (!raw) return null;
  const norm = raw.trim().toLowerCase();
  if (norm === "on" || norm === "true" || norm === "1") return true;
  if (norm === "off" || norm === "false" || norm === "0") return false;
  return null;
}

export async function handlePermissionsSubcommand(argv: string[]): Promise<boolean> {
  if (argv[0] !== "permissions") return false;

  const sub = argv[1];
  const config = loadGlobalConfig();
  const stateDir = config.runtime.stateDir;

  if (sub === "status") {
    try {
      const live = await callAdminIpc(stateDir, "GET", "/permissions");
      console.log(JSON.stringify({ online: true, ...live }, null, 2));
    } catch {
      const override = readPersistedReadOnlyOverride(stateDir);
      const engine = new PermissionEngine(config.permissions, stateDir);
      console.log(
        JSON.stringify(
          {
            online: false,
            ...engine.getSnapshot(),
            runtimeOverride: override,
          },
          null,
          2
        )
      );
    }
    return true;
  }

  if (sub === "readonly") {
    const enabled = parseOnOff(argv[2]);
    if (enabled === null) {
      console.error("Usage: gemini-use permissions readonly <on|off>");
      process.exit(1);
    }

    try {
      const res = await callAdminIpc<{
        ok: boolean;
        readOnlyMode: boolean;
        configReadOnlyMode: boolean;
        runtimeOverride: boolean | null;
      }>(stateDir, "POST", "/permissions/readonly", { enabled });
      console.log(`[gemini-use] Updated live daemon readOnlyMode:`, JSON.stringify(res, null, 2));
      if (!enabled && res.readOnlyMode && res.configReadOnlyMode) {
        console.error(
          "[gemini-use] Note: readOnlyMode remains active because config.yaml or GEMINI_USE_READ_ONLY enforces it."
        );
      }
    } catch {
      const engine = new PermissionEngine(config.permissions, stateDir);
      const snapshot = engine.setReadOnlyOverride(enabled);
      console.log(
        `[gemini-use] Daemon offline; persisted readOnlyMode override (${enabled ? "on" : "off"}):`,
        JSON.stringify(snapshot, null, 2)
      );
      if (!enabled && snapshot.readOnlyMode && snapshot.configReadOnlyMode) {
        console.error(
          "[gemini-use] Note: readOnlyMode remains active because config.yaml or GEMINI_USE_READ_ONLY enforces it."
        );
      }
    }
    return true;
  }

  console.error("Usage: gemini-use permissions <status|readonly <on|off>>");
  process.exit(1);
}
