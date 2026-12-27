import { and, eq } from "drizzle-orm";
import { Elysia } from "elysia";

import { extractBearerToken, resolveUserFromToken } from "lib/auth";
import {
  bookHasOwner,
  isWorkspaceCustodian,
  membershipIn,
} from "lib/books/bookCustody";
import { dbPool } from "lib/db/db";
import { bookAccessTable, bookTable } from "lib/db/schema";

import type { Observer } from "lib/auth";
import type { BookCaller } from "lib/books/bookCustody";

type BookRole = "owner" | "editor" | "viewer";

const ROLE_HIERARCHY: Record<BookRole, number> = {
  viewer: 1,
  editor: 2,
  owner: 3,
};

/**
 * Check if a caller has access to a book with at least the required role.
 * Returns the caller's role if access is granted, null otherwise.
 *
 * Every book belongs to a workspace, so the caller must still be a member of
 * the book's workspace (from their live workspaces) on top of holding a grant
 * on the book: a member who leaves a workspace loses its books at once, even
 * before their grants are cleaned up. A book with no owner left (its only
 * owner left the workspace) is owned by the workspace's owners and admins
 */
export const checkBookAccess = async (
  caller: BookCaller,
  bookId: string,
  requiredRole: BookRole = "viewer",
): Promise<BookRole | null> => {
  const [book] = await dbPool
    .select({ organizationId: bookTable.organizationId })
    .from(bookTable)
    .where(eq(bookTable.id, bookId));

  if (!book) return null;

  const membership = membershipIn(caller, book.organizationId);
  if (!membership) return null;

  const [access] = await dbPool
    .select({ role: bookAccessTable.role })
    .from(bookAccessTable)
    .where(
      and(
        eq(bookAccessTable.bookId, bookId),
        eq(bookAccessTable.userId, caller.id),
      ),
    );

  let role = access?.role as BookRole | undefined;

  if (
    role !== "owner" &&
    isWorkspaceCustodian(membership) &&
    !(await bookHasOwner(bookId))
  ) {
    role = "owner";
  }

  if (!role) return null;

  const userLevel = ROLE_HIERARCHY[role] ?? 0;
  const requiredLevel = ROLE_HIERARCHY[requiredRole] ?? 0;

  return userLevel >= requiredLevel ? role : null;
};

/** The caller a book check is made for, from a resolved observer */
const callerOf = (observer: Observer): BookCaller => ({
  id: observer.id,
  organizations: observer.organizations ?? [],
});

/**
 * Resolve the caller and their live workspaces from the bearer token
 * @returns The caller, or null when the token does not resolve
 */
export const resolveCaller = async (
  request: Request,
): Promise<BookCaller | null> => {
  const token = extractBearerToken(request.headers.get("authorization"));
  const user = token ? await resolveUserFromToken(token) : null;

  return user?.id ? callerOf(user) : null;
};

/**
 * Per-handler book authorization for routes the global middleware can't guard
 * (those addressed by a path id with no `bookId` in query/body, so the handler
 * must resolve the resource's `bookId` itself and call this). Self-contained:
 * resolves the caller from the bearer token so it needs nothing from context.
 * On denial it sets a 403 status and returns null; on success returns the
 * caller's user id. Usage:
 *   const auth = await authorizeBook(request, bookId, "editor", set);
 *   if (!auth) return { error: "Forbidden" };
 * @returns `{ userId }` when allowed, `null` (and a 403 status) when denied
 */
export const authorizeBook = async (
  request: Request,
  bookId: string,
  requiredRole: BookRole,
  set: { status?: number | string },
): Promise<{ userId: string } | null> => {
  const caller = await resolveCaller(request);

  if (caller && (await checkBookAccess(caller, bookId, requiredRole))) {
    return { userId: caller.id };
  }

  set.status = 403;
  return null;
};

/**
 * Resolve the caller's user id from the bearer token. Handlers use it to stamp
 * author fields (closedBy, reviewedBy, createdBy) server-side, so an author can
 * never be supplied, and spoofed, by the request
 * @returns The caller's user id, or null when the token does not resolve
 */
export const resolveCallerId = async (
  request: Request,
): Promise<string | null> => {
  const token = extractBearerToken(request.headers.get("authorization"));
  const user = token ? await resolveUserFromToken(token) : null;

  return user?.id ?? null;
};

type RequestBookId =
  | { ok: true; bookId: string | undefined }
  | { ok: false; message: string };

/**
 * Resolve the ONE bookId a request names. A request can carry a bookId in the
 * query string, the body (JSON or multipart) and a `:bookId` route param, and a
 * handler reads whichever it likes, so the guard must authorize exactly the
 * value the handler will use: every source present must agree, otherwise the
 * request is rejected. Without this a caller could authorize `?bookId=<own>`
 * while the handler wrote `body.bookId` into someone else's book
 */
export const resolveRequestBookId = (
  query: Record<string, unknown> | undefined,
  body: unknown,
  params: Record<string, unknown> | undefined,
  url?: string,
): RequestBookId => {
  // The parsed query keeps only the last of a repeated key, while other readers
  // of the raw URL take the first, so a repeated bookId is ambiguous: refuse it
  if (url && new URL(url).searchParams.getAll("bookId").length > 1) {
    return { ok: false, message: "bookId must be a single string" };
  }

  const values: unknown[] = [];

  if (query && query.bookId !== undefined) values.push(query.bookId);
  if (body && typeof body === "object" && !Array.isArray(body)) {
    const bodyBookId = (body as Record<string, unknown>).bookId;
    if (bodyBookId !== undefined) values.push(bodyBookId);
  }
  if (params && params.bookId !== undefined) values.push(params.bookId);

  if (values.some((value) => typeof value !== "string")) {
    return { ok: false, message: "bookId must be a single string" };
  }

  const distinct = new Set(values as string[]);

  if (distinct.size > 1) {
    return { ok: false, message: "Conflicting bookId values in the request" };
  }

  // An empty bookId names no book, so there is nothing to authorize and the
  // handler rejects it as missing
  const [bookId] = distinct;

  return { ok: true, bookId: bookId || undefined };
};

/**
 * Book access authorization middleware.
 * Checks the book_access table, and the caller's live membership of the book's
 * workspace, to verify the authenticated user has permission to access the
 * requested book. Applies to any route that
 * includes a bookId in the query params, request body or route params; those
 * sources must all agree (see resolveRequestBookId).
 *
 * Read operations (GET) require at least viewer role.
 * Write operations (POST, PUT, PATCH, DELETE) require at least editor role.
 */
const bookAccessMiddleware = new Elysia({ name: "book-access-middleware" })
  // `as: "global"` is essential: without a scope the hook is `local` and never
  // runs for the route plugins mounted after this middleware on the root app, so
  // book-level authorization silently does nothing (the whole reason this was a
  // no-op). We return the 403 response directly rather than throwing, because a
  // globally-scoped hook throws in the root lifecycle where this plugin's local
  // onError does not catch it. Verified by the mounted integration test
  .onBeforeHandle(
    { as: "global" },
    async ({ request, query, body, params, set }) => {
      const resolved = resolveRequestBookId(
        query as Record<string, unknown> | undefined,
        body,
        params as Record<string, unknown> | undefined,
        request.url,
      );

      if (!resolved.ok) {
        set.status = 400;
        return { error: "Bad Request", message: resolved.message };
      }

      const { bookId } = resolved;

      // Skip access check if no bookId in request (e.g. listing books)
      if (!bookId) return;

      const forbidden = (message: string) => {
        set.status = 403;
        return { error: "Forbidden", message };
      };

      // Resolve user from the auth header (already verified by auth middleware)
      const caller = await resolveCaller(request);

      if (!caller) return forbidden("Authentication required for book access");

      const method = request.method.toUpperCase();
      const requiredRole: BookRole = method === "GET" ? "viewer" : "editor";

      const role = await checkBookAccess(caller, bookId, requiredRole);

      if (!role)
        return forbidden(`Insufficient permissions for book ${bookId}`);
    },
  );

export default bookAccessMiddleware;
