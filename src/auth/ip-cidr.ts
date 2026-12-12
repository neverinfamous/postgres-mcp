/**
 * postgres-mcp - IPv4 & IPv6 CIDR Validation Helpers
 *
 * Detects loopback, private, reserved, NAT64, IPv4-compatible, IPv4-mapped,
 * IPv4-translated, Teredo, 6to4, and documentation IP ranges for SSRF prevention.
 */

import { isIP } from "node:net";

/** Strip optional brackets from an IPv6 hostname literal. */
export function stripIpv6Brackets(hostname: string): string {
  return hostname.startsWith("[") && hostname.endsWith("]")
    ? hostname.slice(1, -1)
    : hostname;
}

/** Check whether an IP string is a local loopback IPv4 or IPv6 address. */
export function isLoopbackIp(ip: string): boolean {
  const clean = stripIpv6Brackets(ip).toLowerCase();
  if (clean === "::1") return true;
  if (clean.startsWith("::ffff:")) {
    return isLoopbackIp(clean.slice(7));
  }
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(clean);
}

/** Check whether a hostname represents a local loopback host. */
export function isLoopbackHost(hostname: string): boolean {
  const clean = stripIpv6Brackets(hostname).toLowerCase();
  return clean === "localhost" || isLoopbackIp(clean);
}

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    nums.push(n);
  }
  const [a, b, c, d] = nums;
  if (
    a === undefined ||
    b === undefined ||
    c === undefined ||
    d === undefined
  ) {
    return null;
  }
  return [a, b, c, d];
}

function isPrivateIpv4(ip: string): boolean {
  const octets = parseIpv4Octets(ip);
  if (!octets) return true;
  const [a, b, c] = octets;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 0 && c === 0) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a >= 224) return true;
  return false;
}

function parseIpv6Side(side: string): number[] | null {
  if (!side) return [];
  const tokens = side.split(":");
  const out: number[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i] ?? "";
    if (tok.includes(".")) {
      if (i !== tokens.length - 1) return null;
      const v4 = parseIpv4Octets(tok);
      if (!v4) return null;
      out.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
    } else {
      if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
      out.push(Number.parseInt(tok, 16));
    }
  }
  return out;
}

function parseIpv6Groups(ip: string): number[] | null {
  const zoneIdx = ip.indexOf("%");
  const clean = (zoneIdx >= 0 ? ip.slice(0, zoneIdx) : ip).toLowerCase();
  const halves = clean.split("::");
  if (halves.length > 2) return null;

  const left = parseIpv6Side(halves[0] ?? "");
  if (!left) return null;
  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }
  const right = parseIpv6Side(halves[1] ?? "");
  if (!right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function isEmbeddedOrTransitionIpv6(groups: number[]): boolean {
  const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] =
    groups;
  const prefix4Zero = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0;
  if (prefix4Zero && g4 === 0 && g5 === 0) return true;
  if (prefix4Zero && g4 === 0 && g5 === 0xffff) {
    const mappedV4 = `${String(g6 >> 8)}.${String(g6 & 0xff)}.${String(g7 >> 8)}.${String(g7 & 0xff)}`;
    return isPrivateIpv4(mappedV4);
  }
  if (prefix4Zero && g4 === 0xffff && g5 === 0) return true;
  if (
    g0 === 0x0064 &&
    g1 === 0xff9b &&
    ((g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) || g2 === 0x0001)
  ) {
    return true;
  }
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true;
  if (g0 === 0x2001 && (g1 === 0x0000 || g1 === 0x0db8)) return true;
  if (g0 === 0x2002) return true;
  if ((g4 === 0x0000 || g4 === 0x0200) && g5 === 0x5efe) return true;
  return false;
}

function isPrivateIpv6(ip: string): boolean {
  const groups = parseIpv6Groups(ip);
  if (!groups) return true;
  if (isEmbeddedOrTransitionIpv6(groups)) return true;
  const g0 = groups[0] ?? 0;
  if ((g0 & 0xfe00) === 0xfc00) return true;
  if ((g0 & 0xffc0) === 0xfe80) return true;
  if ((g0 & 0xffc0) === 0xfec0) return true;
  if ((g0 & 0xff00) === 0xff00) return true;
  return false;
}

/**
 * Check if an IPv4 or IPv6 address belongs to a private, loopback, or reserved range.
 */
export function isPrivateOrReservedIp(ip: string): boolean {
  const clean = stripIpv6Brackets(ip);
  const ipVersion = isIP(clean);
  if (ipVersion === 4) return isPrivateIpv4(clean);
  if (ipVersion === 6) return isPrivateIpv6(clean);
  return true;
}

/**
 * Validate whether an IP literal is permitted under the loopback policy.
 */
export function validateIpLiteral(
  host: string,
  allowLoopback: boolean,
): boolean {
  if (allowLoopback && isLoopbackIp(host)) {
    return true;
  }
  return !isPrivateOrReservedIp(host);
}
