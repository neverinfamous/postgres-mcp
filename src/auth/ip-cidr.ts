/**
 * postgres-mcp - IPv4 & IPv6 CIDR Validation Helpers
 *
 * Detects loopback, private, reserved, NAT64, IPv4-compatible, IPv4-mapped,
 * IPv4-translated, discard-only (`0100::/64`), Teredo, 6to4, ISATAP, and
 * documentation IP ranges for SSRF prevention.
 */

import { isIP } from "node:net";

/** Strip optional brackets from an IPv6 hostname literal. */
export function stripIpv6Brackets(hostname: string): string {
  return hostname.startsWith("[") && hostname.endsWith("]")
    ? hostname.slice(1, -1)
    : hostname;
}

/** Check whether an IP string is a local loopback IPv4 (`127.0.0.0/8`) or IPv6 (`::1`, `::ffff:127.0.0.0/104`) address. */
export function isLoopbackIp(ip: string): boolean {
  const clean = stripIpv6Brackets(ip).toLowerCase();
  const v4 = parseIpv4Octets(clean);
  if (v4) return v4[0] === 127;
  const groups = parseIpv6Groups(clean);
  if (!groups) return false;
  const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] =
    groups;
  const prefix4Zero = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0;
  if (prefix4Zero && g4 === 0 && g5 === 0 && g6 === 0 && g7 === 1) return true;
  if (prefix4Zero && g4 === 0 && g5 === 0xffff) {
    return (g6 >> 8) === 127;
  }
  return false;
}

/** Check whether a hostname represents a local loopback host. */
export function isLoopbackHost(hostname: string): boolean {
  const clean = stripIpv6Brackets(hostname).toLowerCase();
  return clean === "localhost" || isLoopbackIp(clean);
}

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  let octet = 0;
  let digits = 0;
  let dotCount = 0;
  let a = 0;
  let b = 0;
  let c = 0;
  for (let i = 0; i < ip.length; i++) {
    const code = ip.charCodeAt(i);
    if (code >= 48 && code <= 57) {
      if (++digits > 3) return null;
      octet = octet * 10 + (code - 48);
      if (octet > 255) return null;
    } else if (code === 46) {
      if (digits === 0 || dotCount >= 3) return null;
      if (dotCount === 0) a = octet;
      else if (dotCount === 1) b = octet;
      else c = octet;
      dotCount++;
      octet = 0;
      digits = 0;
    } else {
      return null;
    }
  }
  if (dotCount !== 3 || digits === 0) return null;
  return [a, b, c, octet];
}

function isPrivateIpv4(ip: string): boolean {
  const octets = parseIpv4Octets(ip);
  if (!octets) return true;
  const [a, b, c] = octets;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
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

// [INVARIANT]: Block all IPv6 transition/embedded prefixes so SSRF checks cannot
// be bypassed via NAT64, 6to4, Teredo, ISATAP, or IPv4-compatible/translated forms.
function isEmbeddedOrTransitionIpv6(groups: number[]): boolean {
  const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] =
    groups;
  const prefix4Zero = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0;
  if (prefix4Zero && g4 === 0 && g5 === 0) return true; // ::/96 (unspecified, ::1, IPv4-compatible)
  if (prefix4Zero && g4 === 0 && g5 === 0xffff) { // ::ffff:0:0/96 (IPv4-mapped)
    const mappedV4 = `${String(g6 >> 8)}.${String(g6 & 0xff)}.${String(g7 >> 8)}.${String(g7 & 0xff)}`;
    return isPrivateIpv4(mappedV4);
  }
  if (prefix4Zero && g4 === 0xffff && g5 === 0) return true; // ::ffff:0:0:0/96 (IPv4-translated)
  if ( // 64:ff9b::/96 & 64:ff9b:1::/48 (NAT64)
    g0 === 0x0064 &&
    g1 === 0xff9b &&
    ((g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) || g2 === 0x0001)
  ) {
    return true;
  }
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true; // 0100::/64 (discard-only)
  if (g0 === 0x2001 && (g1 === 0x0000 || g1 === 0x0db8)) return true; // Teredo & RFC 3849 documentation
  if (g0 === 0x3fff && (g1 & 0xf000) === 0x0000) return true; // 3fff::/20 (RFC 9637 documentation)
  if (g0 === 0x2002) return true; // 2002::/16 (6to4)
  if ((g4 === 0x0000 || g4 === 0x0200) && g5 === 0x5efe) return true; // ISATAP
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

/**
 * [BOUNDARY]: Explicitly matches ONLY RFC1918 (`10/8`, `172.16/12`, `192.168/16`),
 * IPv6 ULA (`fc00::/7`), and IPv4-mapped RFC1918 addresses for opt-in private
 * cluster endpoints (excludes CGNAT `100.64/10`, metadata, link-local, and
 * transition prefixes).
 */
export function isPrivateClusterIp(ip: string): boolean {
  const clean = stripIpv6Brackets(ip).toLowerCase();
  const version = isIP(clean);
  if (version === 4) {
    const octets = parseIpv4Octets(clean);
    if (!octets) return false;
    const [a, b] = octets;
    return (
      a === 10 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168)
    );
  }
  if (version === 6) {
    const groups = parseIpv6Groups(clean);
    if (!groups) return false;
    const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] =
      groups;
    const prefix4Zero = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0;
    if (prefix4Zero && g4 === 0 && g5 === 0xffff) {
      const mappedV4 = `${String(g6 >> 8)}.${String(g6 & 0xff)}.${String(g7 >> 8)}.${String(g7 & 0xff)}`;
      return isPrivateClusterIp(mappedV4);
    }
    return (g0 & 0xfe00) === 0xfc00;
  }
  return false;
}

/**
 * [BOUNDARY]: Fail-closed blocklist of unconditionally disallowed IPs even when
 * operator-configured private cluster networks are permitted: unspecified
 * (`0.0.0.0/8`, `::`), cloud metadata/link-local (`169.254.0.0/16`, `fe80::/10`),
 * multicast/reserved/broadcast (`224.0.0.0/3`, `ff00::/8`), IPv4-mapped IPv6
 * equivalents, and IPv6 transition/embedded prefixes (NAT64, 6to4, Teredo,
 * ISATAP, IPv4-compatible/translated). `::1` loopback is explicitly exempted. Malformed inputs return `true`.
 */
export function isAlwaysBlockedIp(ip: string): boolean {
  const clean = stripIpv6Brackets(ip).toLowerCase();
  const version = isIP(clean);
  if (version === 4) {
    const octets = parseIpv4Octets(clean);
    if (!octets) return true;
    const [a, b] = octets;
    return a === 0 || (a === 169 && b === 254) || a >= 224;
  }
  if (version === 6) {
    const groups = parseIpv6Groups(clean);
    if (!groups) return true;
    const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] =
      groups;
    const prefix4Zero = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0;
    if (prefix4Zero && g4 === 0 && g5 === 0 && g6 === 0 && g7 === 1) {
      return false; // ::1 loopback handled separately
    }
    if (prefix4Zero && g4 === 0 && g5 === 0xffff) {
      const mappedV4 = `${String(g6 >> 8)}.${String(g6 & 0xff)}.${String(g7 >> 8)}.${String(g7 & 0xff)}`;
      return isAlwaysBlockedIp(mappedV4);
    }
    if (isEmbeddedOrTransitionIpv6(groups)) return true;
    if ((g0 & 0xffc0) === 0xfe80) return true;
    if ((g0 & 0xff00) === 0xff00) return true;
    return false;
  }
  return true;
}
