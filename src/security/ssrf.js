import dns from 'node:dns/promises';
import net from 'node:net';
import { getConfig } from '../config.js';

export class SsrfError extends Error {
  /**
   * @param {string} message
   * @param {number} [statusCode]
   */
  constructor(message, statusCode = 400) {
    super(message);
    this.name = 'SsrfError';
    this.statusCode = statusCode;
  }
}

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'metadata.google.internal',
  'metadata',
]);

function ipv4ToInt(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return null;
  }
  return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
}

function inCidr4(ipInt, baseStr, prefixLen) {
  const baseInt = ipv4ToInt(baseStr);
  if (baseInt === null) return false;
  const mask = prefixLen === 0 ? 0 : (~0 << (32 - prefixLen)) >>> 0;
  return (ipInt & mask) === (baseInt & mask);
}

const BLOCKED_IPV4_CIDRS = [
  ['0.0.0.0', 8],       // unspecified / current network
  ['10.0.0.0', 8],      // RFC1918 private
  ['100.64.0.0', 10],   // CGNAT
  ['127.0.0.0', 8],     // loopback
  ['169.254.0.0', 16],  // link-local / cloud metadata
  ['172.16.0.0', 12],   // RFC1918 private
  ['192.0.0.0', 24],    // IETF protocol assignments
  ['192.0.2.0', 24],    // TEST-NET-1
  ['192.168.0.0', 16],  // RFC1918 private
  ['198.18.0.0', 15],   // benchmarking
  ['198.51.100.0', 24], // TEST-NET-2
  ['203.0.113.0', 24],  // TEST-NET-3
  ['224.0.0.0', 4],     // multicast
  ['240.0.0.0', 4],     // reserved / broadcast
];

function isBlockedIpv4(ip) {
  const ipInt = ipv4ToInt(ip);
  if (ipInt === null) return true;
  return BLOCKED_IPV4_CIDRS.some(([base, prefix]) => inCidr4(ipInt, base, prefix));
}

function normalizeIpv6Groups(ip) {
  const clean = ip.split('%')[0].toLowerCase();
  const parts = clean.split('::');
  if (parts.length > 2) return null;

  const left = parts[0] ? parts[0].split(':') : [];
  const right = parts[1] ? parts[1].split(':') : [];

  const expandPart = (arr) => {
    const out = [];
    for (const seg of arr) {
      if (seg.includes('.')) {
        const v4 = ipv4ToInt(seg);
        if (v4 === null) return null;
        out.push((v4 >>> 16) & 0xffff, v4 & 0xffff);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(seg)) return null;
        out.push(Number.parseInt(seg, 16));
      }
    }
    return out;
  };

  const l = expandPart(left);
  const r = expandPart(right);
  if (!l || !r) return null;

  if (parts.length === 1) {
    return l.length === 8 ? l : null;
  }
  const missing = 8 - (l.length + r.length);
  if (missing < 0) return null;
  return [...l, ...Array(missing).fill(0), ...r];
}

function isBlockedIpv6(ip) {
  const groups = normalizeIpv6Groups(ip);
  if (!groups) return true;

  const isUnspecified = groups.every((g) => g === 0);
  const isLoopback = groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1;
  if (isUnspecified || isLoopback) return true;

  // IPv4-mapped (::ffff:a.b.c.d) or IPv4-compatible (::a.b.c.d)
  const firstFiveZero = groups.slice(0, 5).every((g) => g === 0);
  if (firstFiveZero && (groups[5] === 0xffff || groups[5] === 0)) {
    const v4 = `${(groups[6] >>> 8) & 0xff}.${groups[6] & 0xff}.${(groups[7] >>> 8) & 0xff}.${groups[7] & 0xff}`;
    return isBlockedIpv4(v4);
  }

  const first = groups[0];
  if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((first & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  return false;
}

/**
 * Determine whether an IPv4 or IPv6 address is non-public/blocked for SSRF.
 * @param {string} ip
 */
export function isBlockedIp(ip) {
  const bare = String(ip || '').replace(/^\[|\]$/g, '').split('%')[0];
  const version = net.isIP(bare);
  if (version === 4) return isBlockedIpv4(bare);
  if (version === 6) return isBlockedIpv6(bare);
  return true;
}

function stripBrackets(hostname) {
  return hostname.startsWith('[') && hostname.endsWith(']')
    ? hostname.slice(1, -1)
    : hostname;
}

function isBlockedHostname(hostname) {
  const lower = hostname.toLowerCase().replace(/\.$/, '');
  if (!lower) return true;
  if (BLOCKED_HOSTNAMES.has(lower)) return true;
  if (
    lower.endsWith('.localhost') ||
    lower.endsWith('.local') ||
    lower.endsWith('.internal')
  ) {
    return true;
  }
  return false;
}

/**
 * Validate that a target URL is http(s) and does not point or resolve to a
 * loopback, private, link-local, or cloud metadata address.
 * @param {string} rawUrl
 * @param {{
 *   allowPrivateTargets?: boolean,
 *   lookup?: (hostname: string, opts: { all: true }) => Promise<Array<{ address: string, family: number }>>
 * }} [options]
 * @returns {Promise<URL>}
 */
export async function assertSafeTargetUrl(rawUrl, options = {}) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch {
    throw new SsrfError('Invalid URL');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new SsrfError(`Unsupported URL scheme: ${parsed.protocol}`);
  }

  const allowPrivate =
    options.allowPrivateTargets ?? getConfig().allowPrivateTargets;
  if (allowPrivate) {
    return parsed;
  }

  const host = stripBrackets(parsed.hostname);
  if (isBlockedHostname(host)) {
    throw new SsrfError(`Target host is blocked: ${host}`);
  }

  if (net.isIP(host)) {
    if (isBlockedIp(host)) {
      throw new SsrfError(`Target IP address is blocked: ${host}`);
    }
    return parsed;
  }

  const lookup =
    options.lookup || ((hostname, opts) => dns.lookup(hostname, opts));

  let records;
  try {
    records = await lookup(host, { all: true });
  } catch {
    throw new SsrfError(`Could not resolve target host: ${host}`);
  }

  if (!Array.isArray(records) || records.length === 0) {
    throw new SsrfError(`Could not resolve target host: ${host}`);
  }

  for (const rec of records) {
    if (!rec?.address || isBlockedIp(rec.address)) {
      throw new SsrfError(
        `Target host ${host} resolves to a blocked IP address`,
      );
    }
  }

  return parsed;
}

/**
 * Validate a target URL and follow redirects manually, checking every redirect
 * hop against the SSRF guard.
 * @param {string} rawUrl
 * @param {{
 *   allowPrivateTargets?: boolean,
 *   lookup?: (hostname: string, opts: { all: true }) => Promise<Array<{ address: string, family: number }>>,
 *   fetchFn?: typeof fetch,
 *   maxRedirects?: number
 * }} [options]
 * @returns {Promise<URL>}
 */
export async function assertSafeNavigationChain(rawUrl, options = {}) {
  const maxRedirects = options.maxRedirects ?? 5;
  const fetchFn = options.fetchFn || fetch;
  let current = await assertSafeTargetUrl(rawUrl, options);

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    let res;
    try {
      res = await fetchFn(current.toString(), {
        method: 'HEAD',
        redirect: 'manual',
      });
    } catch {
      return current;
    }

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers?.get?.('location');
      if (!location) return current;
      if (hop === maxRedirects) {
        throw new SsrfError('Too many redirects');
      }
      const nextUrl = new URL(location, current).toString();
      current = await assertSafeTargetUrl(nextUrl, options);
      continue;
    }

    return current;
  }

  return current;
}
