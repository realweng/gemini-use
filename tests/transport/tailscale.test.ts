import { describe, expect, it } from "vitest";
import {
  formatTailscalePublicUrl,
  parseTailscaleFunnelStatusJson,
  parseTailscaleStatusJson,
} from "../../src/transport/tailscale.js";

describe("Tailscale Funnel JSON parsing & conflict detection", () => {
  it("parses running Tailscale status with MagicDNS and Funnel capability", () => {
    const dnsName = "win-dev.tail9988.ts.net";
    const raw = JSON.stringify({
      BackendState: "Running",
      Self: {
        DNSName: `${dnsName}.`,
        CapMap: { funnel: [] },
      },
      CurrentTailnet: { MagicDNSEnabled: true },
    });

    const node = parseTailscaleStatusJson(raw);
    expect(node).toEqual({
      running: true,
      backendState: "Running",
      dnsName,
      magicDnsEnabled: true,
      funnelCapable: true,
    });
    expect(formatTailscalePublicUrl(node.dnsName!, 443)).toBe(`https://${dnsName}`);
    const altPort = 8443;
    expect(formatTailscalePublicUrl(node.dnsName!, altPort)).toBe(`https://${dnsName}:${altPort}`);
  });

  it("detects matching Funnel proxy and reports port conflict when mapped elsewhere", () => {
    const dnsName = "win-dev.tail9988.ts.net";
    const proxyUrl = `http://localhost:${3847}`;
    const matchingRaw = JSON.stringify({
      AllowFunnel: { [`${dnsName}:443`]: true },
      Web: {
        [`${dnsName}:443`]: {
          Handlers: { "/": { Proxy: proxyUrl } },
        },
      },
    });

    const match = parseTailscaleFunnelStatusJson(matchingRaw, dnsName, 3847, 443);
    expect(match.funnelEnabledOnPort).toBe(true);
    expect(match.matchesLocalPort).toBe(true);
    expect(match.conflictTarget).toBeNull();

    const conflict = parseTailscaleFunnelStatusJson(matchingRaw, dnsName, 4000, 443);
    expect(conflict.matchesLocalPort).toBe(false);
    expect(conflict.conflictTarget).toBe(proxyUrl);
  });

  it("handles uppercase Windows DNS keys and IPv6 [::1] loopback targets", () => {
    const dnsName = "win-dev.tail9988.ts.net";
    const upperKey = "Win-Dev.Tail9988.ts.net:443";
    const raw = JSON.stringify({
      AllowFunnel: { [upperKey]: true },
      Web: {
        [upperKey]: {
          Handlers: { "/": { Proxy: "http://[::1]:3847" } },
        },
      },
    });

    const parsed = parseTailscaleFunnelStatusJson(raw, dnsName, 3847, 443);
    expect(parsed.funnelEnabledOnPort).toBe(true);
    expect(parsed.matchesLocalPort).toBe(true);
    expect(parsed.conflictTarget).toBeNull();
  });
});
