import { isIP } from "node:net";

/**
 * Rate-limit address bucketing.
 *
 * TODO: switch to `rateLimitAddress` from `@omnidotdev/providers` once the
 * release with omnidotdev/providers#214 ships (same algorithm)
 */

/** The eight 16-bit groups of an IPv6 address, or null when it is not one */
const ipv6Groups = (ip: string): number[] | null => {
  if (isIP(ip) !== 6) return null;

  let text = ip;
  // An IPv4 tail ("::ffff:192.0.2.1") is two more groups
  const tail = text.match(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (tail) {
    const [a = 0, b = 0, c = 0, d = 0] = tail.slice(1).map(Number);
    text = `${text.slice(0, tail.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }

  const [head = "", rest] = text.split("::");
  const front = head ? head.split(":") : [];
  const back = rest ? rest.split(":") : [];
  const zeros =
    rest === undefined ? [] : Array(8 - front.length - back.length).fill("0");
  return [...front, ...zeros, ...back].map((group) =>
    Number.parseInt(group, 16),
  );
};

/**
 * The unit an address is rate-limited as. One IPv6 subscriber is usually
 * handed a whole /64, so keying each address apart would give one client
 * endless fresh buckets: an IPv6 address counts as its /64
 * (`2001:db8:abcd:12::/64`). An IPv4 address written as IPv6
 * (`::ffff:192.0.2.1`) counts as the IPv4 address, a zone id (`%eth0`) is
 * dropped, and anything else is returned as written
 */
export const rateLimitAddress = (ip: string): string => {
  const address = ip.replace(/%.*$/, "");
  const groups = ipv6Groups(address);
  if (!groups) return ip;

  const mapped = groups.slice(0, 6).join(",") === "0,0,0,0,0,65535";
  if (mapped) {
    const [high = 0, low = 0] = groups.slice(6);
    return [high >> 8, high & 255, low >> 8, low & 255].join(".");
  }

  return `${groups
    .slice(0, 4)
    .map((group) => group.toString(16))
    .join(":")}::/64`;
};
