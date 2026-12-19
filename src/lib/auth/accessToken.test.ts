import {
  afterEach,
  describe,
  expect,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";

import {
  createGatekeeperTokenResolver,
  parseAudience,
  parseAudienceMode,
} from "./accessToken";

import type {
  AudienceMode,
  GatekeeperTokenResolverConfig,
} from "./accessToken";

const AUTH_BASE_URL = "https://identity.test";
const USERINFO_URL = `${AUTH_BASE_URL}/oauth2/userinfo`;
const OWN_AUDIENCE = "https://api.myfi.omni.dev";
const SUB = "user-1";

const RS256 = {
  name: "RSASSA-PKCS1-v1_5",
  modulusLength: 2048,
  publicExponent: new Uint8Array([1, 0, 1]),
  hash: "SHA-256",
} as const;

const keyPair = await crypto.subtle.generateKey(RS256, true, [
  "sign",
  "verify",
]);
const otherKeyPair = await crypto.subtle.generateKey(RS256, true, [
  "sign",
  "verify",
]);

/** Key set resolving every token to the test signing key */
const jwks: GatekeeperTokenResolverConfig["jwks"] = async () =>
  keyPair.publicKey;

const base64url = (value: string | ArrayBuffer) =>
  Buffer.from(
    typeof value === "string" ? value : new Uint8Array(value),
  ).toString("base64url");

/** Sign a Gatekeeper-shaped access token (pass `scope: undefined` for an ID token) */
const signToken = async (
  claims: Record<string, unknown>,
  privateKey = keyPair.privateKey,
) => {
  const now = Math.floor(Date.now() / 1000);
  const header = base64url(
    JSON.stringify({ alg: "RS256", kid: "test-key", typ: "JWT" }),
  );
  const payload = base64url(
    JSON.stringify({
      iss: AUTH_BASE_URL,
      iat: now,
      exp: now + 3600,
      sub: SUB,
      scope: "openid profile email",
      ...claims,
    }),
  );
  const signature = await crypto.subtle.sign(
    RS256.name,
    privateKey,
    new TextEncoder().encode(`${header}.${payload}`),
  );

  return `${header}.${payload}.${base64url(signature)}`;
};

/** A fake userinfo endpoint recording each call */
const fakeUserinfo = (
  respond: () => Response = () => Response.json({ sub: SUB, email: "a@b.c" }),
) => {
  const calls: string[] = [];
  const fetchFn = (async (input: RequestInfo | URL) => {
    calls.push(String(input));
    return respond();
  }) as typeof fetch;

  return { calls, fetchFn };
};

const makeResolver = (mode: AudienceMode, fetchFn: typeof fetch) =>
  createGatekeeperTokenResolver({
    authBaseUrl: AUTH_BASE_URL,
    audience: [OWN_AUDIENCE],
    mode,
    jwks,
    fetch: fetchFn,
  });

/** The error code a rejected resolution carries */
const codeOf = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (err) {
    return String((err as { code?: unknown }).code);
  }

  throw new Error("Expected the token to be refused");
};

afterEach(() => {
  setSystemTime();
});

describe("createGatekeeperTokenResolver", () => {
  test("accepts a JWT minted for this API and returns its userinfo claims", async () => {
    const { calls, fetchFn } = fakeUserinfo();
    const token = await signToken({
      aud: [OWN_AUDIENCE, USERINFO_URL],
      azp: "first-party-app",
    });

    const claims = await makeResolver("enforce", fetchFn)(token);

    expect(claims.sub).toBe(SUB);
    expect(calls).toEqual([USERINFO_URL]);
  });

  test("accepts this API's audience with a trailing slash", async () => {
    const { fetchFn } = fakeUserinfo();
    const token = await signToken({ aud: `${OWN_AUDIENCE}/` });

    expect((await makeResolver("enforce", fetchFn)(token)).sub).toBe(SUB);
  });

  test.each([
    ["another Omni API", ["https://api.keystone.omni.dev", USERINFO_URL]],
    ["an MCP server", ["https://mcp.runa.omni.dev/", USERINFO_URL]],
    ["userinfo only", [USERINFO_URL]],
  ])("refuses a JWT minted for %s without calling userinfo", async (_name, aud) => {
    const { calls, fetchFn } = fakeUserinfo();
    const token = await signToken({ aud, azp: "third-party-client" });

    expect(await codeOf(makeResolver("enforce", fetchFn)(token))).toBe(
      "INVALID_TOKEN_AUDIENCE",
    );
    expect(calls).toEqual([]);
  });

  test.each<AudienceMode>([
    "log",
    "enforce",
  ])("refuses an ID token in %s mode without calling userinfo", async (mode) => {
    const { calls, fetchFn } = fakeUserinfo();
    const idToken = await signToken({
      aud: "some-client-id",
      scope: undefined,
    });

    // Its audience is an OAuth client id, so it fails on audience or token type
    expect(["INVALID_TOKEN_AUDIENCE", "NOT_AN_ACCESS_TOKEN"]).toContain(
      await codeOf(makeResolver(mode, fetchFn)(idToken)),
    );
    expect(calls).toEqual([]);
  });

  test.each<AudienceMode>([
    "log",
    "enforce",
  ])("refuses a JWT signed by another key in %s mode without calling userinfo", async (mode) => {
    const { calls, fetchFn } = fakeUserinfo();
    const token = await signToken(
      { aud: [OWN_AUDIENCE] },
      otherKeyPair.privateKey,
    );

    expect(await codeOf(makeResolver(mode, fetchFn)(token))).toBe(
      "INVALID_TOKEN",
    );
    expect(calls).toEqual([]);
  });

  test("accepts an opaque token through userinfo", async () => {
    const { calls, fetchFn } = fakeUserinfo();

    const claims = await makeResolver("enforce", fetchFn)("opaque-token");

    expect(claims.sub).toBe(SUB);
    expect(calls).toEqual([USERINFO_URL]);
  });

  test("refuses an opaque token userinfo refuses", async () => {
    const { fetchFn } = fakeUserinfo(
      () => new Response("unauthorized", { status: 401 }),
    );

    expect(await codeOf(makeResolver("enforce", fetchFn)("opaque-token"))).toBe(
      "USERINFO_REJECTED",
    );
  });

  test("log mode accepts a JWT minted for another audience and logs its aud and azp", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const { calls, fetchFn } = fakeUserinfo();
    const token = await signToken({
      aud: ["https://api.keystone.omni.dev", USERINFO_URL],
      azp: "keystone-app",
    });

    try {
      const claims = await makeResolver("log", fetchFn)(token);

      expect(claims.sub).toBe(SUB);
      expect(calls).toEqual([USERINFO_URL]);
      expect(warn).toHaveBeenCalledTimes(1);

      const line = String(warn.mock.calls[0]?.[0]);
      expect(line).toContain("https://api.keystone.omni.dev");
      expect(line).toContain("keystone-app");
      expect(line).not.toContain(token);
    } finally {
      warn.mockRestore();
    }
  });

  test("log mode still refuses a foreign-audience JWT userinfo refuses", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const { fetchFn } = fakeUserinfo(
      () => new Response("unauthorized", { status: 401 }),
    );
    const token = await signToken({ aud: ["https://api.keystone.omni.dev"] });

    try {
      expect(await codeOf(makeResolver("log", fetchFn)(token))).toBe(
        "USERINFO_REJECTED",
      );
    } finally {
      warn.mockRestore();
    }
  });

  test("reports a userinfo outage as unavailable, not as a refusal", async () => {
    const { fetchFn } = fakeUserinfo(
      () => new Response("unavailable", { status: 503 }),
    );

    expect(await codeOf(makeResolver("enforce", fetchFn)("opaque-token"))).toBe(
      "USERINFO_UNAVAILABLE",
    );
  });

  test("serves a token's last verified claims through a short userinfo outage", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    let down = false;
    const { fetchFn } = fakeUserinfo(() =>
      down
        ? new Response("unavailable", { status: 503 })
        : Response.json({ sub: SUB }),
    );
    const resolve = makeResolver("enforce", fetchFn);
    const token = await signToken({ aud: [OWN_AUDIENCE] });

    try {
      expect((await resolve(token)).sub).toBe(SUB);

      down = true;
      setSystemTime(new Date(Date.now() + 31_000));

      expect((await resolve(token)).sub).toBe(SUB);
    } finally {
      warn.mockRestore();
    }
  });

  test("requires at least one audience", () => {
    expect(() =>
      createGatekeeperTokenResolver({
        authBaseUrl: AUTH_BASE_URL,
        audience: [],
        mode: "enforce",
      }),
    ).toThrow();
  });
});

describe("parseAudience", () => {
  test("splits a comma-separated list", () => {
    expect(
      parseAudience(" https://a.test , https://b.test ", "https://c.test"),
    ).toEqual(["https://a.test", "https://b.test"]);
  });

  test("falls back when unset or blank", () => {
    expect(parseAudience(undefined, "https://c.test")).toEqual([
      "https://c.test",
    ]);
    expect(parseAudience(" , ", "https://c.test")).toEqual(["https://c.test"]);
  });
});

describe("parseAudienceMode", () => {
  test("enforces only when asked to", () => {
    expect(parseAudienceMode("enforce")).toBe("enforce");
    expect(parseAudienceMode(" ENFORCE ")).toBe("enforce");
    expect(parseAudienceMode("log")).toBe("log");
    expect(parseAudienceMode(undefined)).toBe("log");
    expect(parseAudienceMode("anything")).toBe("log");
  });
});
