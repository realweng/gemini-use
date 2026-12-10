import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parsePortArg, resolveRuntimeConfig } from "../../src/cli/remote-commands.js";
import {
  buildLinuxSystemdUnit,
  buildMacLaunchWrapperScript,
  buildWindowsLaunchVbs,
  getMacLaunchWrapperPath,
  loadRemoteConfig,
  saveRemoteConfig,
  type ServiceInstallOptions,
} from "../../src/transport/service-manager.js";
import {
  findFunnelMappingsForLocalPort,
  findFunnelPortsForLocalPort,
  formatOperatorHint,
} from "../../src/transport/tailscale.js";

const tmpDirs: string[] = [];

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-use-v080-test-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

const baseOpts: ServiceInstallOptions = {
  nodePath: "/usr/local/bin/node",
  entryScriptPath: "/opt/gemini-use/dist/index.js",
  stateDir: "/home/dev/.gemini-use/state",
  publicUrl: "https://example-node.ts.net",
  port: 3847,
  host: "127.0.0.1",
  oauth: true,
  pathEnv: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
};

describe("v0.8.0 service, tailscale, and runtime config hardening", () => {
  it("emits --local for local mode and --oauth for remote mode across OS builders", () => {
    const localOpts: ServiceInstallOptions = {
      ...baseOpts,
      oauth: false,
      publicUrl: undefined,
      port: 3848,
    };
    const macLocal = buildMacLaunchWrapperScript(localOpts, "/tmp/local.log");
    const macOauth = buildMacLaunchWrapperScript(baseOpts, "/tmp/oauth.log");
    expect(macLocal).toContain("--local");
    expect(macLocal).not.toContain("--oauth");
    expect(macOauth).toContain("--oauth");
    expect(macOauth).toContain("umask 077");
    expect(macOauth).toContain("unset GEMINI_USE_SKIP_FUNNEL_CHECK");
    expect(macOauth).toContain('if [ -L "$LOG" ]; then');
    expect(buildWindowsLaunchVbs(localOpts)).toContain("--local");
    expect(buildLinuxSystemdUnit(localOpts)).toContain("--local");
    expect(getMacLaunchWrapperPath("/tmp/state")).toBe(path.join("/tmp/state", "launch-daemon.sh"));
  });

  it("atomically saves remote.json and rejects symlinked config or writable tailscaleBin on POSIX", () => {
    const stateDir = makeTmpDir();
    const fakeBin = path.join(stateDir, "ts-bin");
    fs.writeFileSync(fakeBin, "placeholder", { mode: 0o700 });
    const savedPath = saveRemoteConfig(stateDir, {
      publicUrl: "https://example-node.ts.net",
      host: "127.0.0.1",
      port: 3847,
      funnelPort: 443,
      mode: "tailscale",
      tailscaleBin: fakeBin,
      updatedAt: new Date().toISOString(),
    });
    expect(loadRemoteConfig(stateDir)?.tailscaleBin).toBe(fakeBin);

    if (process.platform !== "win32") {
      fs.chmodSync(fakeBin, 0o720);
      expect(loadRemoteConfig(stateDir)?.tailscaleBin).toBeUndefined();

      const target = path.join(stateDir, "other.json");
      fs.writeFileSync(target, fs.readFileSync(savedPath, "utf8"), { mode: 0o600 });
      fs.unlinkSync(savedPath);
      fs.symlinkSync(target, savedPath);
      expect(loadRemoteConfig(stateDir)).toBeNull();
    }
  });

  it("finds https, tcp, and tls-terminated-tcp Funnel mappings across ports", () => {
    const raw = JSON.stringify({
      AllowFunnel: {
        "box.ts.net:443": true,
        "box.ts.net:8443": true,
        "box.ts.net:10000": true,
      },
      Web: {
        "box.ts.net:443": {
          Handlers: { "/mcp": { Proxy: "http://127.0.0.1:3847" } },
        },
      },
      TCP: {
        "8443": { TCPForward: "127.0.0.1:3847" },
        "10000": { TCPForward: "127.0.0.1:3847", TerminateTLS: "box.ts.net" },
      },
    });
    expect(findFunnelPortsForLocalPort(raw, 3847)).toEqual([443, 8443, 10000]);
    expect(findFunnelMappingsForLocalPort(raw, 3847)).toEqual([
      { port: 443, protocol: "https" },
      { port: 8443, protocol: "tcp" },
      { port: 10000, protocol: "tls-terminated-tcp" },
    ]);
  });

  it("validates formatOperatorHint username characters", () => {
    expect(formatOperatorHint("alice_01")).toContain("--operator='alice_01'");
    expect(formatOperatorHint("-bad")).toContain("<your-username>");
    expect(formatOperatorHint("bad user")).toContain("<your-username>");
  });

  it("resolves runtime config for remote and local modes and validates port bounds", () => {
    const transport = { mode: "remote" as const, remotePort: 3847, localPort: 3848 };
    const savedRemote = {
      publicUrl: "https://example-node.ts.net",
      host: "127.0.0.1",
      port: 3847,
      mode: "tailscale" as const,
      updatedAt: new Date().toISOString(),
    };
    expect(resolveRuntimeConfig({ argv: ["--daemon"], env: {}, transport, savedRemote })).toEqual({
      mode: "remote",
      oauth: true,
      host: "127.0.0.1",
      port: 3847,
      publicUrl: "https://example-node.ts.net",
    });
    expect(
      resolveRuntimeConfig({ argv: ["--daemon", "--local"], env: {}, transport, savedRemote })
    ).toEqual({
      mode: "local",
      oauth: false,
      host: "127.0.0.1",
      port: 3848,
    });
    expect(() =>
      resolveRuntimeConfig({
        argv: ["--daemon", "--local", "--oauth"],
        env: {},
        transport,
        savedRemote,
      })
    ).toThrow(/Conflicting flags/);
    expect(() =>
      resolveRuntimeConfig({
        argv: ["--daemon"],
        env: {},
        transport: { mode: "remote", remotePort: 3847, localPort: 3847 },
        savedRemote,
      })
    ).toThrow(/must be different/);
    expect(() =>
      resolveRuntimeConfig({ argv: ["--daemon"], env: {}, transport, savedRemote: null })
    ).toThrow(/requires a configured public URL/);
    expect(parsePortArg("443", 443, "--funnel-port", 1)).toBe(443);
    expect(() => parsePortArg("80", 3847, "--port")).toThrow(/1024 and 65535/);
  });
});
