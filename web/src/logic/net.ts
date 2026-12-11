// Venue Wi-Fi helpers. Browsers can't read the Wi-Fi name (SSID), so "on the
// venue Wi-Fi" means "the request comes from the venue router's public IP".
// The real check runs in Postgres (request_is_trusted); this file validates
// what admins type and powers the demo mode.

const V4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

function v4ToInt(ip: string): number | null {
  const m = V4.exec(ip.trim());
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  if (parts.some((p) => p > 255)) return null;
  return ((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3];
}

/** Normalises "1.2.3.4", "1.2.3.0/24" or an IPv6 address/prefix; returns null if invalid. */
export function normaliseNetwork(input: string): string | null {
  const s = input.trim();
  if (!s) return null;
  const [addr, bits, ...rest] = s.split("/");
  if (rest.length) return null;
  if (v4ToInt(addr) !== null) {
    if (bits === undefined) return addr;
    if (!/^\d{1,2}$/.test(bits) || Number(bits) > 32) return null;
    return `${addr}/${Number(bits)}`;
  }
  // IPv6: loose check (Postgres does the strict parse; bad entries are ignored there)
  if (/^[0-9a-f:]+$/i.test(addr) && addr.includes(":")) {
    if (bits === undefined) return addr.toLowerCase();
    if (!/^\d{1,3}$/.test(bits) || Number(bits) > 128) return null;
    return `${addr.toLowerCase()}/${Number(bits)}`;
  }
  return null;
}

/** IPv4 CIDR / exact match (IPv6: exact match only). Used by demo mode. */
export function ipInNetworks(ip: string | null, networks: string[]): boolean {
  if (!ip) return false;
  const n = v4ToInt(ip);
  return networks.some((net) => {
    const [addr, bitsS] = net.split("/");
    if (n === null) return addr.toLowerCase() === ip.toLowerCase();
    const a = v4ToInt(addr);
    if (a === null) return false;
    const bits = bitsS === undefined ? 32 : Number(bitsS);
    const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
    return ((n & mask) >>> 0) === ((a & mask) >>> 0);
  });
}
