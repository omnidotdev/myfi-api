import { describe, expect, test } from "bun:test";

import { rateLimitAddress } from "./rateLimitAddress";

describe("rateLimitAddress", () => {
  test.each([
    ["2001:db8:abcd:12::1", "2001:db8:abcd:12::/64"],
    ["2001:DB8:ABCD:12:ffff:1:2:3", "2001:db8:abcd:12::/64"],
    ["2001:0db8:0000:0012:0:0:0:9", "2001:db8:0:12::/64"],
    ["2001:db8::1", "2001:db8:0:0::/64"],
    ["::1", "0:0:0:0::/64"],
    ["fe80::1%eth0", "fe80:0:0:0::/64"],
    ["64:ff9b::192.0.2.33", "64:ff9b:0:0::/64"],
  ])("counts IPv6 %p as its /64", (ip, bucket) => {
    expect(rateLimitAddress(ip)).toBe(bucket);
  });

  test.each([
    ["::ffff:192.0.2.1", "192.0.2.1"],
    ["::FFFF:192.0.2.1", "192.0.2.1"],
    ["::ffff:c000:201", "192.0.2.1"],
  ])("counts an IPv4 address written as IPv6 (%p) as the IPv4 address", (ip, v4) => {
    expect(rateLimitAddress(ip)).toBe(v4);
  });

  test.each([
    "203.0.113.5",
    "unknown",
    "not an address",
  ])("leaves %p as it is", (ip) => {
    expect(rateLimitAddress(ip)).toBe(ip);
  });
});
