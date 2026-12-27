import { describe, expect, test } from "bun:test";

import { createRateLimiter, rateLimit, requestIdentityKey } from "./rateLimit";

describe("createRateLimiter", () => {
  test("allows requests up to the max within a window", () => {
    const limiter = createRateLimiter({ windowMs: 1000, max: 3 });

    expect(limiter.check("k").allowed).toBe(true);
    expect(limiter.check("k").allowed).toBe(true);
    expect(limiter.check("k").allowed).toBe(true);
    expect(limiter.check("k").allowed).toBe(false);
  });

  test("reports remaining budget", () => {
    const limiter = createRateLimiter({ windowMs: 1000, max: 2 });

    expect(limiter.check("k").remaining).toBe(1);
    expect(limiter.check("k").remaining).toBe(0);
    expect(limiter.check("k").remaining).toBe(0);
  });

  test("buckets keys independently", () => {
    const limiter = createRateLimiter({ windowMs: 1000, max: 1 });

    expect(limiter.check("a").allowed).toBe(true);
    expect(limiter.check("b").allowed).toBe(true);
    expect(limiter.check("a").allowed).toBe(false);
  });

  test("resets after the window elapses", () => {
    let t = 1000;
    const limiter = createRateLimiter({ windowMs: 1000, max: 1, now: () => t });

    expect(limiter.check("k").allowed).toBe(true);
    expect(limiter.check("k").allowed).toBe(false);

    t += 1000; // window boundary reached
    expect(limiter.check("k").allowed).toBe(true);
  });

  test("computes retry-after as whole seconds left in the window", () => {
    let t = 0;
    const limiter = createRateLimiter({
      windowMs: 10_000,
      max: 1,
      now: () => t,
    });

    expect(limiter.check("k").retryAfterSeconds).toBe(0); // allowed
    t = 2500;
    // 7.5s left in the window, rounded up
    expect(limiter.check("k").retryAfterSeconds).toBe(8);
  });
});

describe("rateLimit (Elysia hook)", () => {
  const makeCtx = () => ({
    request: new Request("https://api.myfi.test/x", {
      headers: { "x-forwarded-for": "203.0.113.5" },
    }),
    server: null,
    set: {
      status: undefined as number | string | undefined,
      headers: {} as Record<string, string>,
    },
  });

  test("passes under the limit and sets no status", () => {
    const hook = rateLimit({ name: "t", windowMs: 1000, max: 2 });
    const ctx = makeCtx();

    expect(hook(ctx)).toBeUndefined();
    expect(ctx.set.status).toBeUndefined();
  });

  test("returns a 429 with Retry-After once the limit is exceeded", () => {
    const hook = rateLimit({ name: "t", windowMs: 1000, max: 1 });
    const first = makeCtx();
    const second = makeCtx();

    hook(first);
    const body = hook(second);

    expect(second.set.status).toBe(429);
    expect(second.set.headers["retry-after"]).toBeDefined();
    expect(body).toMatchObject({ error: expect.any(String) });
  });

  test("keys separate client IPs into separate buckets", () => {
    const hook = rateLimit({ name: "t", windowMs: 1000, max: 1 });

    const a = makeCtx();
    const b = {
      ...makeCtx(),
      request: new Request("https://api.myfi.test/x", {
        headers: { "x-forwarded-for": "198.51.100.9" },
      }),
    };

    hook(a);
    expect(hook(b)).toBeUndefined();
    expect(b.set.status).toBeUndefined();
  });
});

describe("requestIdentityKey", () => {
  const ctx = (headers: Record<string, string>) => ({
    request: new Request("https://api.myfi.test/x", { headers }),
    server: null,
  });

  const VERIFIED = "verified-token";
  const verifiedSubject = (token: string) =>
    token === VERIFIED ? "user-123" : null;

  test("keys a verified token on its user id", () => {
    expect(
      requestIdentityKey(
        ctx({
          authorization: `Bearer ${VERIFIED}`,
          "x-forwarded-for": "203.0.113.5",
        }),
        verifiedSubject,
      ),
    ).toBe("user:user-123");
  });

  test("keys forged tokens with made-up subjects on one client address", () => {
    const jwt = (sub: string) =>
      [
        Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url"),
        Buffer.from(JSON.stringify({ sub })).toString("base64url"),
        "",
      ].join(".");
    const keys = new Set(
      ["a", "b", "c"].map((sub) =>
        requestIdentityKey(
          ctx({
            authorization: `Bearer ${jwt(sub)}`,
            "x-forwarded-for": "198.51.100.2",
          }),
          verifiedSubject,
        ),
      ),
    );
    expect([...keys]).toEqual(["ip:198.51.100.2"]);
  });

  test("uses the cache only, so an unseen token keys on the address", () => {
    expect(
      requestIdentityKey(
        ctx({
          authorization: "Bearer never-verified",
          "x-forwarded-for": "198.51.100.3",
        }),
      ),
    ).toBe("ip:198.51.100.3");
  });

  test("reads the entry the edge wrote, not a forged left one or x-real-ip", () => {
    expect(
      requestIdentityKey(
        ctx({
          "x-forwarded-for": "6.6.6.6, 203.0.113.5",
          "x-real-ip": "198.51.100.7",
        }),
        verifiedSubject,
      ),
    ).toBe("ip:203.0.113.5");
  });

  test("counts an IPv6 client as its /64", () => {
    const keys = new Set(
      [
        "2001:db8:abcd:12::1",
        "2001:db8:abcd:12:ffff::2",
        "2001:DB8:ABCD:12:ffff:1:2:3",
      ].map((ip) =>
        requestIdentityKey(ctx({ "x-forwarded-for": ip }), verifiedSubject),
      ),
    );
    expect([...keys]).toEqual(["ip:2001:db8:abcd:12::/64"]);
  });

  test("counts an IPv4 address written as IPv6 as the IPv4 address", () => {
    const keys = new Set(
      [
        "::ffff:192.0.2.1",
        "::FFFF:192.0.2.1",
        "::ffff:c000:201",
        "192.0.2.1",
      ].map((ip) =>
        requestIdentityKey(ctx({ "x-forwarded-for": ip }), verifiedSubject),
      ),
    );
    expect([...keys]).toEqual(["ip:192.0.2.1"]);
  });

  test("falls back to the socket address with no x-forwarded-for", () => {
    expect(
      requestIdentityKey(
        {
          request: new Request("https://api.myfi.test/x"),
          server: { requestIP: () => ({ address: "198.51.100.4" }) },
        },
        verifiedSubject,
      ),
    ).toBe("ip:198.51.100.4");
  });

  test("never keys a blank verified subject as a user", () => {
    expect(
      requestIdentityKey(
        ctx({
          authorization: `Bearer ${VERIFIED}`,
          "x-forwarded-for": "203.0.113.9",
        }),
        () => "  ",
      ),
    ).toBe("ip:203.0.113.9");
  });
});
