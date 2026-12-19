import {
  ACCESS_TOKEN_ERROR,
  AuthenticationError,
  createAccessTokenVerifier,
} from "@omnidotdev/providers";

import type {
  AccessTokenVerifierConfig,
  UserInfoClaims,
} from "@omnidotdev/providers";

/**
 * How a Gatekeeper JWT minted for another audience is treated. `enforce`
 * refuses it. `log` still accepts it the old way (signature and issuer, then
 * userinfo) and logs its `aud` and `azp`, so a rollout can confirm no real
 * caller depends on it before switching to `enforce`
 */
type AudienceMode = "log" | "enforce";

type GatekeeperTokenResolverConfig = Pick<
  AccessTokenVerifierConfig,
  "authBaseUrl" | "jwksUrl" | "queryClient" | "jwks" | "fetch"
> & {
  /** Audiences this API accepts on a JWT access token (at least one) */
  audience: readonly string[];
  /** How a JWT minted for another audience is treated */
  mode: AudienceMode;
};

/**
 * Parse a comma-separated audience list, falling back when it is unset or blank
 * @param value - Raw env value
 * @param fallback - Audience used when the value names none
 */
const parseAudience = (
  value: string | undefined,
  fallback: string,
): string[] => {
  const audiences = (value ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);

  return audiences.length > 0 ? audiences : [fallback];
};

/**
 * Parse the audience rollout mode. Anything but `enforce` is `log`
 * @param value - Raw env value
 */
const parseAudienceMode = (value: string | undefined): AudienceMode =>
  value?.trim().toLowerCase() === "enforce" ? "enforce" : "log";

/** Decode a JWT payload without verifying it (the verifier already did) */
const decodePayload = (token: string): Record<string, unknown> => {
  try {
    const payload = JSON.parse(
      Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"),
    );

    return payload && typeof payload === "object" ? payload : {};
  } catch {
    return {};
  }
};

/**
 * Create the resolver turning a Gatekeeper bearer token into its userinfo
 * claims. A JWT must be signed by Gatekeeper and carry one of `audience`, so a
 * token minted for another Omni API, or for a third-party app approved for
 * another product, is refused without a userinfo call. An opaque token is
 * checked through userinfo, since this API's first-party callers get opaque
 * tokens. Userinfo answers are cached for 30 seconds and served for up to 5
 * minutes while the identity provider is down
 * @param config - Identity provider URL, accepted audiences and rollout mode
 * @throws {Error} When no audience is configured
 */
const createGatekeeperTokenResolver = (
  config: GatekeeperTokenResolverConfig,
): ((token: string) => Promise<UserInfoClaims>) => {
  if (config.audience.length === 0) {
    throw new Error("At least one access token audience is required");
  }

  const verifier = createAccessTokenVerifier({
    authBaseUrl: config.authBaseUrl,
    audience: config.audience,
    jwksUrl: config.jwksUrl,
    queryClient: config.queryClient,
    jwks: config.jwks,
    fetch: config.fetch,
  });
  const userinfoUrl = `${config.authBaseUrl.replace(/\/+$/, "")}/oauth2/userinfo`;
  const doFetch = config.fetch ?? fetch;

  /** Userinfo for a token, mapping failures to the verifier's error codes */
  const fetchClaims = async (token: string): Promise<UserInfoClaims> => {
    let response: Response;
    try {
      response = await doFetch(userinfoUrl, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      throw new AuthenticationError(
        "Userinfo is unreachable",
        ACCESS_TOKEN_ERROR.userinfoUnavailable,
      );
    }

    if (response.status >= 500 || response.status === 429) {
      throw new AuthenticationError(
        `Userinfo request failed (${response.status})`,
        ACCESS_TOKEN_ERROR.userinfoUnavailable,
      );
    }

    if (!response.ok) {
      throw new AuthenticationError(
        `Userinfo refused the token (${response.status})`,
        ACCESS_TOKEN_ERROR.userinfoRejected,
      );
    }

    return (await response.json()) as UserInfoClaims;
  };

  /**
   * The pre-audience check for a JWT the verifier refused only for its
   * audience: its signature, issuer and expiry already passed, so userinfo
   * decides. An ID token (no `scope`) is still refused
   */
  const resolveForeignAudience = async (
    token: string,
  ): Promise<UserInfoClaims> => {
    const payload = decodePayload(token);

    if (typeof payload.scope !== "string") {
      throw new AuthenticationError(
        "Token is not an access token",
        ACCESS_TOKEN_ERROR.notAccessToken,
      );
    }

    console.warn(
      `[auth] Accepted an access token minted for another audience (AUTH_AUDIENCE_MODE=log): aud=${JSON.stringify(payload.aud ?? null)} azp=${JSON.stringify(payload.azp ?? null)}`,
    );

    const queryKey = ["UserInfo", { accessToken: token }];
    let claims: UserInfoClaims;
    try {
      claims = await verifier.queryClient.fetchQuery({
        queryKey,
        queryFn: () => fetchClaims(token),
      });
    } catch (err) {
      verifier.queryClient.removeQueries({ queryKey, exact: true });
      throw err;
    }

    if (typeof claims?.sub !== "string" || claims.sub !== payload.sub) {
      throw new AuthenticationError(
        "Userinfo subject does not match the token",
        ACCESS_TOKEN_ERROR.subjectMismatch,
      );
    }

    return claims;
  };

  return async (token) => {
    try {
      return (await verifier.verify(token)).claims;
    } catch (err) {
      const foreignAudience =
        err instanceof AuthenticationError &&
        err.code === ACCESS_TOKEN_ERROR.invalidAudience;

      if (!foreignAudience || config.mode !== "log") throw err;

      return resolveForeignAudience(token);
    }
  };
};

export type { AudienceMode, GatekeeperTokenResolverConfig };
export { createGatekeeperTokenResolver, parseAudience, parseAudienceMode };
