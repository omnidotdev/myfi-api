import { afterAll, describe, expect, spyOn, test } from "bun:test";

import type { AccessTokenMode } from "@omnidotdev/providers";

const AUTH_BASE_URL = "https://identity.test";
const JWKS_URL = `${AUTH_BASE_URL}/.well-known/jwks.json`;
const USERINFO_URL = `${AUTH_BASE_URL}/oauth2/userinfo`;
const SUB = "user-1";

/** MyFi's own OAuth client */
const MYFI_CLIENT_ID = "myfi-app-client";

/** Gatekeeper signs with EdDSA (Ed25519), the only algorithm accepted */
const keyPair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
  "sign",
  "verify",
])) as CryptoKeyPair;
const publicJwk = {
  ...(await crypto.subtle.exportKey("jwk", keyPair.publicKey)),
  kid: "test-key",
  alg: "EdDSA",
  use: "sig",
};

const RS256 = {
  name: "RSASSA-PKCS1-v1_5",
  modulusLength: 2048,
  publicExponent: new Uint8Array([1, 0, 1]),
  hash: "SHA-256",
} as const;

/** An RSA key in the same key set, for a token signed with another algorithm */
const rsaKeyPair = await crypto.subtle.generateKey(RS256, true, [
  "sign",
  "verify",
]);
const rsaPublicJwk = {
  ...(await crypto.subtle.exportKey("jwk", rsaKeyPair.publicKey)),
  kid: "rsa-key",
  alg: "RS256",
  use: "sig",
};

const base64url = (value: string | ArrayBuffer) =>
  Buffer.from(
    typeof value === "string" ? value : new Uint8Array(value),
  ).toString("base64url");

/**
 * Sign a Gatekeeper-shaped JWT access token (pass `scope: undefined` for an ID
 * token, `exp: undefined` for one with no expiry)
 */
const signToken = async (
  claims: Record<string, unknown>,
  { alg = "EdDSA" }: { alg?: "EdDSA" | "RS256" } = {},
) => {
  const now = Math.floor(Date.now() / 1000);
  const header = base64url(
    JSON.stringify({
      alg,
      kid: alg === "EdDSA" ? "test-key" : "rsa-key",
      typ: "JWT",
    }),
  );
  const payload = base64url(
    JSON.stringify({
      iss: AUTH_BASE_URL,
      iat: now,
      exp: now + 3600,
      sub: SUB,
      scope: "openid profile email",
      jti: crypto.randomUUID(),
      ...claims,
    }),
  );
  const signature = await crypto.subtle.sign(
    alg === "EdDSA" ? "Ed25519" : RS256.name,
    alg === "EdDSA" ? keyPair.privateKey : rsaKeyPair.privateKey,
    new TextEncoder().encode(`${header}.${payload}`),
  );

  return `${header}.${payload}.${base64url(signature)}`;
};

/** A JWT access token minted for this API */
const ownToken = () =>
  signToken({
    aud: ["https://api.myfi.omni.dev", USERINFO_URL],
    azp: MYFI_CLIENT_ID,
  });

/** A JWT access token minted for another audience */
const foreignToken = (aud: string) =>
  signToken({ aud: [aud, USERINFO_URL], azp: "other-client" });

/** OAuth client each opaque test token was issued to, reported as `azp` */
const opaqueTokenClients = new Map<string, string>();

/** An opaque access token issued to an OAuth client */
const opaqueToken = (clientId: string) => {
  const token = crypto.randomUUID();
  opaqueTokenClients.set(token, clientId);

  return token;
};

/** Whether the fake identity provider answers userinfo with a 503 */
let userinfoDown = false;

/** Tokens userinfo refuses (signed out) */
const refusedTokens = new Set<string>();

/** Fake Gatekeeper: the JWKS and userinfo endpoints */
const fakeGatekeeper = (async (
  input: RequestInfo | URL,
  init?: RequestInit,
) => {
  const url = input instanceof Request ? input.url : String(input);

  if (url === JWKS_URL) {
    return Response.json({ keys: [publicJwk, rsaPublicJwk] });
  }

  if (url === USERINFO_URL) {
    if (userinfoDown) return new Response(null, { status: 503 });

    const token = new Headers(init?.headers)
      .get("authorization")
      ?.replace("Bearer ", "");

    if (token && refusedTokens.has(token)) {
      return Response.json({ error: "invalid_token" }, { status: 401 });
    }

    return Response.json({
      sub: SUB,
      email: "user@example.test",
      azp: token ? opaqueTokenClients.get(token) : undefined,
    });
  }

  return new Response(null, { status: 404 });
}) as typeof fetch;

// The env-built verifier reads its config and captures `fetch` at import, so
// both are in place before the modules load. AUTH_AUDIENCE_MODE stays unset
process.env.AUTH_JWKS_URL = JWKS_URL;
delete process.env.AUTH_AUDIENCE;
delete process.env.AUTH_AUDIENCE_MODE;
delete process.env.AUTH_CLIENT_IDS;
const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(fakeGatekeeper);
const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
const errorSpy = spyOn(console, "error").mockImplementation(() => {});

const { Elysia } = await import("elysia");
const { createAccessTokenVerifier } = await import("@omnidotdev/providers");
const { AUTH_AUDIENCE } = await import("lib/config/env.config");
const { resolveUserFromToken } = await import("lib/auth");
const { default: authMiddleware } = await import(
  "lib/middleware/auth.middleware"
);

afterAll(() => {
  fetchSpy.mockRestore();
  warnSpy.mockRestore();
  errorSpy.mockRestore();
});

/** A route behind the REST auth middleware, using the env-built verifier */
const app = new Elysia()
  .use(authMiddleware)
  .get("/me", ({ user }) => ({ id: user.id }));

const requestMe = (token: string) =>
  app.handle(
    new Request("http://myfi.test/me", {
      headers: { authorization: `Bearer ${token}` },
    }),
  );

/**
 * Verifier as `lib/auth` builds it from env, with a given mode and client ids,
 * recording the warnings it logs
 */
const makeVerifier = (mode: AccessTokenMode, clientIds?: string[]) => {
  const warnings: string[] = [];
  const verifier = createAccessTokenVerifier({
    authBaseUrl: AUTH_BASE_URL,
    jwksUrl: JWKS_URL,
    audience: AUTH_AUDIENCE,
    clientIds,
    mode,
    fetch: fakeGatekeeper,
    logger: { info: () => {}, warn: (message) => warnings.push(message) },
  });

  return { verifier, warnings };
};

const foreignAudiences = [
  ["another Omni API", "https://api.keystone.omni.dev"],
  ["an MCP server", "https://mcp.runa.omni.dev/"],
] as const;

describe("REST auth middleware with the env-built verifier", () => {
  test("defaults to this API's production audience", () => {
    expect(AUTH_AUDIENCE).toEqual(["https://api.myfi.omni.dev"]);
  });

  test("accepts a JWT minted for this API", async () => {
    const res = await requestMe(await ownToken());

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: SUB });
  });

  test("accepts an opaque token through userinfo", async () => {
    expect((await requestMe(opaqueToken(MYFI_CLIENT_ID))).status).toBe(200);
  });

  test("logs, not refuses, a JWT for another API when the mode is unset", async () => {
    warnSpy.mockClear();

    expect(
      (await requestMe(await foreignToken("https://api.keystone.omni.dev")))
        .status,
    ).toBe(200);

    const warnings = warnSpy.mock.calls.map(([message]) => String(message));
    expect(
      warnings.some(
        (message) =>
          message.includes("INVALID_TOKEN_AUDIENCE") &&
          message.includes("https://api.keystone.omni.dev"),
      ),
    ).toBe(true);
  });

  test("refuses a JWT with no expiry even when the mode is unset", async () => {
    const token = await signToken({
      aud: ["https://api.myfi.omni.dev", USERINFO_URL],
      azp: MYFI_CLIENT_ID,
      exp: undefined,
    });

    expect((await requestMe(token)).status).toBe(401);
  });

  test("refuses a JWT not signed with EdDSA even when the mode is unset", async () => {
    const token = await signToken(
      { aud: ["https://api.myfi.omni.dev", USERINFO_URL], azp: MYFI_CLIENT_ID },
      { alg: "RS256" },
    );

    expect((await requestMe(token)).status).toBe(401);
  });

  test("answers 401 when the authorization header is missing", async () => {
    const res = await app.handle(new Request("http://myfi.test/me"));

    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ error: "Unauthorized" });
  });

  test("refuses a request when userinfo is down and the token was never verified", async () => {
    userinfoDown = true;
    try {
      const res = await requestMe(opaqueToken(MYFI_CLIENT_ID));

      expect(res.status).toBe(401);
      expect(await res.json()).toMatchObject({
        error: "Unauthorized",
        message: "Invalid or expired token",
      });
    } finally {
      userinfoDown = false;
    }
  });

  test("refuses a JWT minted for this API once userinfo refuses it", async () => {
    const token = await ownToken();
    refusedTokens.add(token);

    const res = await requestMe(token);

    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({
      error: "Unauthorized",
      message: "Invalid or expired token",
    });
  });
});

describe("resolveUserFromToken audience and client checks", () => {
  test("accepts a JWT minted for this API in enforce mode", async () => {
    const { verifier, warnings } = makeVerifier("enforce", [MYFI_CLIENT_ID]);

    expect((await resolveUserFromToken(await ownToken(), verifier))?.id).toBe(
      SUB,
    );
    expect(warnings).toEqual([]);
  });

  test.each(
    foreignAudiences,
  )("accepts a JWT minted for %s in log mode and logs it", async (_name, aud) => {
    const { verifier, warnings } = makeVerifier("log", [MYFI_CLIENT_ID]);

    expect(
      (await resolveUserFromToken(await foreignToken(aud), verifier))?.id,
    ).toBe(SUB);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("INVALID_TOKEN_AUDIENCE");
    expect(warnings[0]).toContain(aud);
  });

  test.each(
    foreignAudiences,
  )("refuses a JWT minted for %s in enforce mode", async (_name, aud) => {
    const { verifier } = makeVerifier("enforce", [MYFI_CLIENT_ID]);

    expect(
      await resolveUserFromToken(await foreignToken(aud), verifier),
    ).toBeNull();
  });

  test("accepts an opaque token issued to MyFi's own client in enforce mode", async () => {
    const { verifier, warnings } = makeVerifier("enforce", [MYFI_CLIENT_ID]);

    expect(
      (await resolveUserFromToken(opaqueToken(MYFI_CLIENT_ID), verifier))?.id,
    ).toBe(SUB);
    expect(warnings).toEqual([]);
  });

  test("accepts an opaque token issued to another client in log mode and logs it", async () => {
    const { verifier, warnings } = makeVerifier("log", [MYFI_CLIENT_ID]);

    expect(
      (await resolveUserFromToken(opaqueToken("other-client"), verifier))?.id,
    ).toBe(SUB);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("INVALID_TOKEN_CLIENT");
    expect(warnings[0]).toContain("other-client");
  });

  test("refuses an opaque token issued to another client in enforce mode", async () => {
    const { verifier } = makeVerifier("enforce", [MYFI_CLIENT_ID]);

    expect(
      await resolveUserFromToken(opaqueToken("other-client"), verifier),
    ).toBeNull();
  });

  test("refuses an ID token in enforce mode", async () => {
    const { verifier } = makeVerifier("enforce", [MYFI_CLIENT_ID]);
    const idToken = await signToken({
      aud: MYFI_CLIENT_ID,
      scope: undefined,
      nonce: "n",
    });

    expect(await resolveUserFromToken(idToken, verifier)).toBeNull();
  });

  test("keeps a recently verified token working while userinfo is down", async () => {
    const { verifier } = makeVerifier("enforce", [MYFI_CLIENT_ID]);
    const token = opaqueToken(MYFI_CLIENT_ID);

    // Verify through the verifier alone, so MyFi's own observer cache stays
    // empty, then expire the claims so the next lookup asks userinfo again
    expect((await verifier.verify(token)).claims.sub).toBe(SUB);
    await verifier.queryClient.invalidateQueries();

    userinfoDown = true;
    try {
      expect((await resolveUserFromToken(token, verifier))?.id).toBe(SUB);
    } finally {
      userinfoDown = false;
    }
  });
});
