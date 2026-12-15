import { useGenericAuth } from "@envelop/generic-auth";

import { extractBearerToken, resolveUserFromToken } from "lib/auth";

import type { ResolveUserFn } from "@envelop/generic-auth";
import type { GraphQLContext } from "lib/graphql/createGraphqlContext";

/**
 * A workspace the caller belongs to and their roles in it, as the identity
 * provider reports them at request time
 */
export interface WorkspaceMembership {
  id: string;
  roles: string[];
}

/**
 * Observer type - represents the authenticated entity.
 */
export interface Observer {
  id: string;
  email?: string;
  name?: string;
  /**
   * The caller's current workspaces, read live from the identity provider
   * (userinfo), so a member who leaves a workspace drops out of it within the
   * userinfo cache window
   */
  organizations: WorkspaceMembership[];
}

/**
 * Validate the request's access token via the IDP (userinfo for Gatekeeper's
 * opaque tokens, JWKS for JWT-format tokens). Shares the exact resolution the
 * REST middlewares use, so GraphQL and REST authenticate identically.
 * @see https://the-guild.dev/graphql/envelop/plugins/use-generic-auth#getting-started
 */
const resolveUser: ResolveUserFn<Observer, GraphQLContext> = async (ctx) => {
  const accessToken = extractBearerToken(
    ctx.request.headers.get("authorization"),
  );

  if (!accessToken) return null;

  return resolveUserFromToken(accessToken);
};

/**
 * Authentication plugin.
 *
 * "protect-all" requires a valid access token for every GraphQL operation, so
 * the endpoint is not anonymously queryable. This matters because the schema is
 * generated straight from the tables (Postgraphile Amber) and would otherwise
 * expose cross-tenant data to unauthenticated callers. The app itself is
 * REST-only, so nothing legitimately queries GraphQL without a token.
 *
 * NOTE: this enforces authentication, not per-book authorization. Tenant
 * scoping (so an authenticated user cannot read another workspace's rows) and
 * omitting the encrypted secret columns still need to be layered on.
 * @see https://the-guild.dev/graphql/envelop/plugins/use-generic-auth
 */
const authenticationPlugin = useGenericAuth({
  contextFieldName: "observer",
  resolveUserFn: resolveUser,
  mode: "protect-all",
});

export default authenticationPlugin;
