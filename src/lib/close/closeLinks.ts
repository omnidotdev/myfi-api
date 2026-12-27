import { AUTH_JWKS_URL } from "lib/config/env.config";
import describeError from "lib/logging/describeError";

/** MyFi's public origin, linked from close notification emails */
export const MYFI_APP_URL = "https://myfi.omni.dev";

/** Request timeout for the IDP lookup, in milliseconds */
const REQUEST_TIMEOUT_MS = 3000;

/**
 * The workspace's admin root in the app (`/@{slug}/~`), the base of every
 * book page link. Books store only the organization id; its slug lives in the
 * IDP (Gatekeeper), so it is looked up there. Answers null when the IDP is not
 * configured or does not answer, so the email falls back to the app root
 */
export const getWorkspaceUrl = async (
  organizationId: string,
): Promise<string | null> => {
  if (!AUTH_JWKS_URL) return null;

  try {
    const origin = new URL(AUTH_JWKS_URL).origin;
    const response = await fetch(
      `${origin}/api/organization/${encodeURIComponent(organizationId)}`,
      { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) },
    );
    if (!response.ok) return null;

    const { slug } = (await response.json()) as { slug?: unknown };
    if (typeof slug !== "string" || !slug) return null;

    return `${MYFI_APP_URL}/@${encodeURIComponent(slug)}/~`;
  } catch (err) {
    console.warn(
      "[MonthlyClose] Workspace lookup for email links failed:",
      describeError(err),
    );
    return null;
  }
};
