import { and, eq, exists, inArray, lt, notExists, or, sql } from "drizzle-orm";

import { dbPool } from "lib/db/db";
import { bookAccessTable, bookTable } from "lib/db/schema";

import type { WorkspaceMembership } from "lib/auth";

/**
 * Who a book check is made for: the caller and their live workspaces (see
 * `resolveUserFromToken`)
 */
export interface BookCaller {
  id: string;
  organizations: WorkspaceMembership[];
}

/** Workspace roles that take custody of a workspace book left without an owner */
const CUSTODIAN_ROLES = ["owner", "admin"];

/**
 * The caller's membership of a workspace, or undefined when they are not (or
 * no longer) a member. An observer that carries no workspaces belongs to none
 */
export const membershipIn = (
  caller: BookCaller,
  organizationId: string,
): WorkspaceMembership | undefined =>
  (caller.organizations ?? []).find((org) => org.id === organizationId);

/**
 * Whether a membership makes its holder a custodian of the workspace's
 * ownerless books: a workspace owner or admin
 */
export const isWorkspaceCustodian = (
  membership: WorkspaceMembership | undefined,
): boolean =>
  !!membership?.roles.some((role) => CUSTODIAN_ROLES.includes(role));

/** No `owner` access row is left on the book row aliased by `bookTable` */
const isOwnerless = (db: typeof dbPool) =>
  notExists(
    db
      .select({ one: sql`1` })
      .from(bookAccessTable)
      .where(
        and(
          eq(bookAccessTable.bookId, bookTable.id),
          eq(bookAccessTable.role, "owner"),
        ),
      ),
  );

/**
 * Whether a book still has an owner. A book whose only owner left its
 * workspace has none, and passes to the workspace's owners and admins
 * @param bookId - Book to check
 */
export const bookHasOwner = async (
  bookId: string,
  db: typeof dbPool = dbPool,
): Promise<boolean> => {
  const [owner] = await db
    .select({ id: bookAccessTable.id })
    .from(bookAccessTable)
    .where(
      and(
        eq(bookAccessTable.bookId, bookId),
        eq(bookAccessTable.role, "owner"),
      ),
    )
    .limit(1);

  return !!owner;
};

/**
 * The books of a workspace the caller may open, or null when the caller is
 * not (or no longer) a member of the workspace.
 *
 * A member sees the books they were granted. A workspace owner or admin also
 * sees the workspace's books that have no owner left (their only owner left
 * the workspace), so no book is ever stranded. A book that still has an owner
 * stays private to the people granted on it
 * @param caller - The caller and their live workspaces
 * @param organizationId - Workspace whose books to list
 */
export const listCallerBooks = async (
  caller: BookCaller,
  organizationId: string,
  db: typeof dbPool = dbPool,
) => {
  const membership = membershipIn(caller, organizationId);
  if (!membership) return null;

  const granted = exists(
    db
      .select({ one: sql`1` })
      .from(bookAccessTable)
      .where(
        and(
          eq(bookAccessTable.bookId, bookTable.id),
          eq(bookAccessTable.userId, caller.id),
        ),
      ),
  );

  return db
    .select()
    .from(bookTable)
    .where(
      and(
        eq(bookTable.organizationId, organizationId),
        isWorkspaceCustodian(membership)
          ? or(granted, isOwnerless(db))
          : granted,
      ),
    );
};

/**
 * Delete a departed member's access to every book of the workspace they left.
 * Only grants made before `removedBefore` (when the removal happened) go, so a
 * member who rejoined and was granted again before a late or replayed removal
 * arrives keeps the newer grant. Idempotent: a repeat deletes nothing
 * @returns How many grants were deleted
 */
export const removeDepartedMemberAccess = async (
  {
    organizationId,
    userId,
    removedBefore,
  }: { organizationId: string; userId: string; removedBefore: string },
  db: typeof dbPool = dbPool,
): Promise<number> => {
  const removed = await db
    .delete(bookAccessTable)
    .where(
      and(
        eq(bookAccessTable.userId, userId),
        lt(bookAccessTable.createdAt, removedBefore),
        inArray(
          bookAccessTable.bookId,
          db
            .select({ id: bookTable.id })
            .from(bookTable)
            .where(eq(bookTable.organizationId, organizationId)),
        ),
      ),
    )
    .returning({ id: bookAccessTable.id });

  return removed.length;
};
