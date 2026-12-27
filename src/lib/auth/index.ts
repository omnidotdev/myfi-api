import {
  AuthenticationError,
  createAccessTokenVerifier,
  extractOrgClaims,
  resolveAccessTokenMode,
} from "@omnidotdev/providers";

import {
  AUTH_AUDIENCE,
  AUTH_AUDIENCE_MODE,
  AUTH_CLIENT_IDS,
  AUTH_JWKS_URL,
} from "lib/config/env.config";
import describeError from "lib/logging/describeError";

import type { AccessTokenVerifier } from "@omnidotdev/providers";
import type { Observer } from "lib/graphql/plugins/authentication.plugin";

// Re-export Observer for consumers of this module
export type {
  Observer,
  WorkspaceMembership,
} from "lib/graphql/plugins/authentication.plugin";

// MyFi's Gatekeeper client gets OPAQUE access tokens, which only the IDP
// userinfo endpoint can check. A JWT must also be signed by Gatekeeper and
// minted for this API (`AUTH_AUDIENCE`), and an opaque token issued to MyFi's
// own client (`AUTH_CLIENT_IDS`); in `log` mode (the default) a token failing
// only those checks is still accepted and logged. Userinfo answers are cached
// for 30 seconds, with a 5 minute grace while the identity provider is down.
// The auth base URL is derived from the configured JWKS URL so no extra env var
// is required
const AUTH_BASE_URL = AUTH_JWKS_URL?.replace(/\/\.well-known\/jwks\.json$/, "");

const accessTokenVerifier = AUTH_BASE_URL
  ? createAccessTokenVerifier({
      authBaseUrl: AUTH_BASE_URL,
      jwksUrl: AUTH_JWKS_URL,
      audience: AUTH_AUDIENCE,
      clientIds: AUTH_CLIENT_IDS,
      mode: resolveAccessTokenMode(AUTH_AUDIENCE_MODE),
    })
  : undefined;

let authWarned = false;

/**
 * Extract a Bearer token from an Authorization header.
 * @param authHeader - Raw Authorization header value.
 * @returns The token string, or null if missing/malformed.
 */
export const extractBearerToken = (
  authHeader: string | null,
): string | null => {
  if (!authHeader?.startsWith("Bearer ")) return null;

  return authHeader.slice(7);
};

// Short-lived cache of resolved users keyed by access token, so a burst of API
// calls within one page load does not trigger a userinfo round-trip each time.
// TTL is short because it gates authorization: a revoked token stops working,
// and a member who leaves a workspace loses its books, within the window
const USERINFO_CACHE_TTL_MS = 60_000;
const USERINFO_CACHE_MAX = 1000;
const userCache = new Map<string, { observer: Observer; expiresAt: number }>();

/**
 * Resolve an authenticated user from an access token via the IDP.
 *
 * Handles Gatekeeper's opaque access tokens (validated against the userinfo
 * endpoint) as well as JWT-format tokens (verified via JWKS), delegating to
 * @omnidotdev/providers. Results are cached briefly per token.
 *
 * @param accessToken - Raw access token (no scheme prefix).
 * @param verifier - Access token verifier (defaults to the one built from env).
 * @returns The resolved Observer, or null if the token is invalid.
 */
export const resolveUserFromToken = async (
  accessToken: string,
  verifier: AccessTokenVerifier | undefined = accessTokenVerifier,
): Promise<Observer | null> => {
  if (!verifier) {
    if (!authWarned) {
      console.warn(
        "[Auth] AUTH_JWKS_URL is not configured; token verification is disabled",
      );
      authWarned = true;
    }

    return null;
  }

  const now = Date.now();
  const cached = userCache.get(accessToken);
  if (cached && cached.expiresAt > now) return cached.observer;

  try {
    const { claims } = await verifier.verify(accessToken);

    if (!claims.sub) return null;

    const observer: Observer = {
      id: claims.sub as string,
      email: claims.email as string | undefined,
      name: (claims.name ?? claims.preferred_username) as string | undefined,
      // Gatekeeper builds the organization claims from its member table on
      // every userinfo call, so this is the caller's live membership
      organizations: extractOrgClaims(claims).map((org) => ({
        id: org.id,
        roles: Array.isArray(org.roles) ? org.roles : [],
      })),
    };

    // Bound the cache: on overflow drop the oldest-inserted entries
    if (userCache.size >= USERINFO_CACHE_MAX) userCache.clear();
    userCache.set(accessToken, {
      observer,
      expiresAt: now + USERINFO_CACHE_TTL_MS,
    });

    return observer;
  } catch (err) {
    console.error(
      "[Auth] Token verification failed:",
      err instanceof AuthenticationError ? err.code : describeError(err),
    );

    return null;
  }
};

/**
 * Subject of an access token this process has already verified, for keying
 * rate limits. Reads only the resolution cache, never the IDP: a token nobody
 * has verified yet (including any forged one) has no subject here, and the
 * caller keys on the client address instead
 * @param accessToken - Raw access token (no scheme prefix)
 * @returns The verified user id, or null
 */
export const cachedVerifiedSubject = (accessToken: string): string | null => {
  const cached = userCache.get(accessToken);

  return cached && cached.expiresAt > Date.now() ? cached.observer.id : null;
};

/**
 * Resolve the organization ids the caller is a member of, from the token's
 * Omni org claims. Used to authorize actions keyed on an organizationId (rather
 * than a bookId), e.g. creating a book into an organization. Shares the cached
 * resolution of {@link resolveUserFromToken}. Returns [] when the token cannot
 * be resolved or carries no org claims
 * @param accessToken - Bearer access token
 */
export const resolveUserOrgIds = async (
  accessToken: string,
): Promise<string[]> => {
  const observer = await resolveUserFromToken(accessToken);

  return observer?.organizations.map((org) => org.id) ?? [];
};
