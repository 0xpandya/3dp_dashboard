import { describe, expect, it } from "vitest";
import { ipInNetworks, normaliseNetwork } from "./net";

describe("normaliseNetwork", () => {
  it("accepts IPv4, CIDR and IPv6", () => {
    expect(normaliseNetwork(" 203.0.113.7 ")).toBe("203.0.113.7");
    expect(normaliseNetwork("203.0.113.0/24")).toBe("203.0.113.0/24");
    expect(normaliseNetwork("2001:DB8::/48")).toBe("2001:db8::/48");
  });
  it("rejects junk", () => {
    for (const bad of ["", "venue-wifi", "300.1.1.1", "1.2.3.4/33", "1.2.3.4/8/1"]) expect(normaliseNetwork(bad)).toBeNull();
  });
});

describe("ipInNetworks", () => {
  const nets = ["203.0.113.0/24", "198.51.100.9", "2001:db8::1"];
  it("matches CIDR and exact", () => {
    expect(ipInNetworks("203.0.113.200", nets)).toBe(true);
    expect(ipInNetworks("198.51.100.9", nets)).toBe(true);
    expect(ipInNetworks("2001:db8::1", nets)).toBe(true);
  });
  it("rejects others", () => {
    expect(ipInNetworks("203.0.114.1", nets)).toBe(false);
    expect(ipInNetworks("198.51.100.10", nets)).toBe(false);
    expect(ipInNetworks(null, nets)).toBe(false);
  });
});
