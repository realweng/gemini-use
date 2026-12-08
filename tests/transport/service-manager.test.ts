import { describe, expect, it } from "vitest";
import {
  buildLinuxSystemdUnit,
  buildMacLaunchAgentPlist,
  buildWindowsLaunchVbs,
  type ServiceInstallOptions,
} from "../../src/transport/service-manager.js";

const baseOpts: ServiceInstallOptions = {
  nodePath: "/usr/local/bin/node",
  entryScriptPath: "/opt/gemini-use/dist/index.js",
  stateDir: "/home/dev/.gemini-use/state",
  publicUrl: "https://dev-box.tail123.ts.net",
  port: 3847,
  host: "127.0.0.1",
  oauth: true,
  pathEnv: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
};

describe("service-manager config builders & escaping", () => {
  it("escapes XML special characters and preserves PATH in macOS LaunchAgent plist", () => {
    const plist = buildMacLaunchAgentPlist(
      {
        ...baseOpts,
        stateDir: '/Users/dev/a&b<"dir">',
        pathEnv: "/opt/homebrew/bin:/Users/dev/.local/bin",
      },
      "/Users/dev/a&b/daemon.log"
    );
    expect(plist).toContain("<key>PATH</key>");
    expect(plist).toContain("<string>/opt/homebrew/bin:/Users/dev/.local/bin</string>");
    expect(plist).toContain("&amp;b&lt;&quot;dir&quot;&gt;");
    expect(plist).toContain("/Users/dev/a&amp;b/daemon.log");
  });

  it("escapes double quotes in Windows VBScript and rejects newline characters", () => {
    const vbs = buildWindowsLaunchVbs({
      ...baseOpts,
      nodePath: 'C:\\Program Files\\node"v22\\node.exe',
      stateDir: "C:\\Users\\dev\\.gemini-use\\state",
    });
    expect(vbs).toContain('C:\\Program Files\\node""v22\\node.exe');

    expect(() =>
      buildWindowsLaunchVbs({
        ...baseOpts,
        stateDir: "C:\\tmp\r\nsecond-line",
      })
    ).toThrow(/control characters/i);
  });

  it("escapes %, \\, and \" in Linux systemd units and rejects newline characters", () => {
    const unit = buildLinuxSystemdUnit({
      ...baseOpts,
      stateDir: '/home/dev/100%safe\\"dir',
    });
    expect(unit).toContain('Environment="GEMINI_USE_STATE_DIR=/home/dev/100%%safe\\\\\\"dir"');

    expect(() =>
      buildLinuxSystemdUnit({
        ...baseOpts,
        host: "127.0.0.1\nDescription=extra",
      })
    ).toThrow(/control characters/i);
  });
});
