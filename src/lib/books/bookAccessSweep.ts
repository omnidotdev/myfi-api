import { eq } from "drizzle-orm";

import { removeDepartedMemberAccess } from "lib/books/bookCustody";
import { AUTHZ_API_URL, AUTHZ_SERVICE_KEY } from "lib/config/env.config";
import { dbPool } from "lib/db/db";
import { bookAccessTable, bookTable } from "lib/db/schema";
import describeError from "lib/logging/describeError";

/**
 * Whether a user is still a member of a workspace: true or false when the
 * directory answered, null when it could not be asked or gave no clear answer
 */
type MembershipCheck = (
  userId: string,
  organizationId: string,
) => Promise<boolean | null>;

type FetchFn = (url: string, init: RequestInit) => Promise<Response>;

/** Warden request timeout */
const WARDEN_TIMEOUT_MS = 5000;

/**
 * Ask Warden, as MyFi's service, whether a user is a member of a workspace.
 * Gatekeeper keeps workspace membership in Warden, where `member` includes
 * admins and owners. Fails open to null: any error, non-2xx, or malformed
 * answer is unknown, never a departure
 */
export const createWardenMembershipCheck =
  ({
    apiUrl,
    serviceKey,
    fetchFn = fetch,
  }: {
    apiUrl: string;
    serviceKey: string;
    fetchFn?: FetchFn;
  }): MembershipCheck =>
  async (userId, organizationId) => {
    try {
      const response = await fetchFn(`${apiUrl.replace(/\/+$/, "")}/check`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-service-key": serviceKey,
        },
        body: JSON.stringify({
          user: `user:${userId}`,
          relation: "member",
          object: `organization:${organizationId}`,
        }),
        signal: AbortSignal.timeout(WARDEN_TIMEOUT_MS),
      });
      if (!response.ok) return null;

      const body = (await response.json()) as { allowed?: unknown } | null;
      return typeof body?.allowed === "boolean" ? body.allowed : null;
    } catch {
      return null;
    }
  };

/**
 * Departures above this count, when they are also most of the grants checked,
 * look like a directory fault (an empty or rebuilt store answering no for
 * everyone) rather than people leaving, so the sweep deletes nothing then
 */
const MASS_DEPARTURE_FLOOR = 10;

interface SweepResult {
  /** Distinct (member, workspace) pairs holding book grants */
  checked: number;
  /** Pairs the directory says are no longer members */
  departed: number;
  /** Pairs the directory could not answer for, left untouched */
  unknown: number;
  /** Grants deleted */
  removed: number;
  /** Deletions skipped because the departures looked like a directory fault */
  heldBack: boolean;
}

/**
 * Backstop for missed `member.removed` events: delete the book grants of
 * everyone the workspace directory says has left the workspace that owns the
 * book. Only an explicit "not a member" deletes, and only grants made before
 * the sweep began, so a grant made while it runs (a member who just rejoined)
 * is kept. Book access already requires live membership on every request, so
 * this tidies grants rather than revoking access
 */
export const sweepDepartedBookAccess = async ({
  isMember,
  db = dbPool,
  now = () => new Date(),
}: {
  isMember: MembershipCheck;
  db?: typeof dbPool;
  now?: () => Date;
}): Promise<SweepResult> => {
  const startedAt = now().toISOString();

  const pairs = await db
    .selectDistinct({
      userId: bookAccessTable.userId,
      organizationId: bookTable.organizationId,
    })
    .from(bookAccessTable)
    .innerJoin(bookTable, eq(bookAccessTable.bookId, bookTable.id));

  const departed: typeof pairs = [];
  let unknown = 0;

  for (const pair of pairs) {
    const member = await isMember(pair.userId, pair.organizationId);
    if (member === null) unknown++;
    else if (!member) departed.push(pair);
  }

  const heldBack =
    departed.length > MASS_DEPARTURE_FLOOR &&
    departed.length * 2 > pairs.length;

  let removed = 0;
  if (!heldBack) {
    for (const { userId, organizationId } of departed) {
      removed += await removeDepartedMemberAccess(
        { organizationId, userId, removedBefore: startedAt },
        db,
      );
    }
  }

  return {
    checked: pairs.length,
    departed: departed.length,
    unknown,
    removed,
    heldBack,
  };
};

/**
 * Start the hourly sweep of departed members' book grants. Needs Warden
 * (AUTHZ_API_URL and AUTHZ_SERVICE_KEY); without it the sweep does not run
 * (the boot check warns), and grants are still cleaned up by `member.removed`
 * @returns A function that stops the sweep
 */
const startBookAccessSweep = (
  intervalMs = 60 * 60 * 1000,
  {
    apiUrl = AUTHZ_API_URL,
    serviceKey = AUTHZ_SERVICE_KEY,
  }: { apiUrl?: string; serviceKey?: string } = {},
) => {
  if (!apiUrl || !serviceKey) return () => {};

  const isMember = createWardenMembershipCheck({ apiUrl, serviceKey });

  const run = () =>
    sweepDepartedBookAccess({ isMember })
      .then((result) => {
        if (result.heldBack) {
          console.error(
            `[BookAccessSweep] ${result.departed} of ${result.checked} grant holders reported as departed, deleting nothing: check the workspace directory`,
          );
          return;
        }
        console.info(
          `[BookAccessSweep] Complete: ${result.checked} checked, ${result.departed} departed, ${result.removed} grants removed, ${result.unknown} unknown`,
        );
      })
      .catch((err) =>
        console.error("[BookAccessSweep] Failed:", describeError(err)),
      );

  // Run once shortly after startup, then hourly
  const startupDelay = setTimeout(run, 60_000);
  const interval = setInterval(run, intervalMs);

  return () => {
    clearTimeout(startupDelay);
    clearInterval(interval);
  };
};

export default startBookAccessSweep;
