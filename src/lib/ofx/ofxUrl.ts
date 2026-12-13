import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

/** How long an OFX server gets to answer before the request is abandoned */
export const OFX_REQUEST_TIMEOUT_MS = 30_000;

/**
 * Thrown when an OFX server URL is refused. The message is safe to show the
 * user: it never echoes what the address resolved to
 */
export class OfxUrlError extends Error {
  constructor(message = "OFX server URL is not allowed") {
    super(message);
    this.name = "OfxUrlError";
  }
}

// IPv4 ranges that are not public unicast: "this" network, private, carrier
// NAT, loopback, link-local (incl. cloud metadata), IETF protocol assignments,
// documentation, benchmarking, multicast, reserved and broadcast
const BLOCKED_V4: [string, number][] = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
];

// IPv6 ranges that are not public unicast. The IPv4-embedding ranges (mapped,
// compatible, NAT64) are refused outright: no OFX server needs them, and they
// are the usual way to smuggle a private IPv4 address past a filter
const BLOCKED_V6: [string, number][] = [
  ["::", 96],
  ["::ffff:0:0", 96],
  ["64:ff9b::", 96],
  ["64:ff9b:1::", 48],
  ["100::", 64],
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["fc00::", 7],
  ["fe80::", 10],
  ["fec0::", 10],
  ["ff00::", 8],
];

const v4ToBigInt = (address: string): bigint =>
  address
    .split(".")
    .reduce((acc, octet) => (acc << 8n) | BigInt(Number(octet)), 0n);

const v6ToBigInt = (address: string): bigint => {
  // Drop a zone id (fe80::1%eth0) and expand a dotted IPv4 tail into two groups
  let text = address.split("%")[0]!.toLowerCase();
  const dotted = text.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) {
    const v4 = v4ToBigInt(dotted[1]!);
    text = text.replace(
      dotted[1]!,
      `${(v4 >> 16n).toString(16)}:${(v4 & 0xffffn).toString(16)}`,
    );
  }

  const [head = "", tail] = text.split("::");
  const headGroups = head ? head.split(":") : [];
  const tailGroups = tail ? tail.split(":") : [];
  const missing = 8 - headGroups.length - tailGroups.length;
  const groups =
    tail === undefined
      ? headGroups
      : [...headGroups, ...Array(missing).fill("0"), ...tailGroups];

  return groups.reduce(
    (acc, group) => (acc << 16n) | BigInt(Number.parseInt(group || "0", 16)),
    0n,
  );
};

const inRange = (
  value: bigint,
  base: bigint,
  prefix: number,
  bits: number,
): boolean => {
  const shift = BigInt(bits - prefix);
  return value >> shift === base >> shift;
};

/**
 * Whether an IP address is anything other than public unicast, so an outbound
 * request to it could reach the cluster network, the host or cloud metadata
 * @param address - An IPv4 or IPv6 literal
 */
export const isBlockedAddress = (address: string): boolean => {
  const family = isIP(address.split("%")[0]!);

  if (family === 4) {
    const value = v4ToBigInt(address);
    return BLOCKED_V4.some(([base, prefix]) =>
      inRange(value, v4ToBigInt(base), prefix, 32),
    );
  }

  if (family === 6) {
    const value = v6ToBigInt(address);
    return BLOCKED_V6.some(([base, prefix]) =>
      inRange(value, v6ToBigInt(base), prefix, 128),
    );
  }

  // Not an IP literal at all: refuse rather than guess
  return true;
};

type ResolveHost = (hostname: string) => Promise<string[]>;

const resolveHost: ResolveHost = async (hostname) =>
  (await lookup(hostname, { all: true, verbatim: true })).map(
    (entry) => entry.address,
  );

/**
 * Validate a user-supplied OFX server URL before the API calls it. The URL must
 * be plain https on the default port with no embedded credentials, and EVERY
 * address its host resolves to must be public, so a caller cannot point the
 * server at internal services or cloud metadata (SSRF)
 * @param raw - The URL as supplied by the user
 * @param resolve - DNS resolver, injectable for tests
 * @returns The parsed URL when it is allowed
 * @throws OfxUrlError when it is not
 */
export const assertPublicOfxUrl = async (
  raw: string,
  resolve: ResolveHost = resolveHost,
): Promise<URL> => {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new OfxUrlError("OFX server URL is not a valid URL");
  }

  if (url.protocol !== "https:") {
    throw new OfxUrlError("OFX server URL must use https");
  }
  if (url.username || url.password) throw new OfxUrlError();
  if (url.port && url.port !== "443") throw new OfxUrlError();

  // URL keeps IPv6 literals bracketed
  const hostname = url.hostname.replace(/^\[|\]$/g, "");

  let addresses: string[];
  if (isIP(hostname)) {
    addresses = [hostname];
  } else {
    try {
      addresses = await resolve(hostname);
    } catch {
      throw new OfxUrlError("OFX server could not be reached");
    }
  }

  if (addresses.length === 0 || addresses.some(isBlockedAddress)) {
    throw new OfxUrlError();
  }

  return url;
};
