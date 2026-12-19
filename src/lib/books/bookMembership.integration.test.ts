import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from "bun:test";

import { eq } from "drizzle-orm";
import { Elysia } from "elysia";

import { bookAccessTable, bookTable } from "lib/db/schema";
import { createTestDb } from "lib/test/realDb";

import type { WorkspaceMembership } from "lib/auth";
import type { TestDb } from "lib/test/realDb";

// Books belong to a workspace, so a grant on a book only counts while its
// holder is still a member of that workspace, and a book whose only owner left
// passes to the workspace's owners and admins rather than being stranded

const ACME = "org-acme";
const OTHER = "org-other";

const OWNER = "user-owner";
const MEMBER = "user-member";
const ADMIN = "user-admin";

/** Live workspaces each test caller holds, keyed by the bearer token (= user id) */
let workspaces: Record<string, WorkspaceMembership[]> = {};

mock.module("lib/auth", () => ({
  extractBearerToken: (h: string | null) =>
    h?.startsWith("Bearer ") ? h.slice(7) : null,
  resolveUserFromToken: (token: string) =>
    Promise.resolve({ id: token, organizations: workspaces[token] ?? [] }),
  resolveUserOrgIds: (token: string) =>
    Promise.resolve((workspaces[token] ?? []).map((org) => org.id)),
  cachedVerifiedSubject: () => null,
}));

const member = (id: string, ...roles: string[]): WorkspaceMembership => ({
  id,
  roles: roles.length ? roles : ["member"],
});

let harness: TestDb;
let custody: typeof import("lib/books/bookCustody");
let checkBookAccess: typeof import("lib/middleware/bookAccess.middleware").checkBookAccess;
let app: { handle: (request: Request) => Promise<Response> };

const seedBook = async (organizationId: string, name: string) => {
  const [book] = await harness.db
    .insert(bookTable)
    .values({ organizationId, name, type: "llc" })
    .returning();
  if (!book) throw new Error("book not seeded");
  return book.id;
};

const grant = (
  bookId: string,
  userId: string,
  role: string,
  createdAt?: string,
) =>
  harness.db
    .insert(bookAccessTable)
    .values({ bookId, userId, role, ...(createdAt ? { createdAt } : {}) });

const grantsOf = async (userId: string) =>
  (
    await harness.db
      .select({ bookId: bookAccessTable.bookId })
      .from(bookAccessTable)
      .where(eq(bookAccessTable.userId, userId))
  )
    .map((row) => row.bookId)
    .sort();

const listBooks = async (token: string, organizationId: string) => {
  const res = await app.handle(
    new Request(`http://localhost/api/books?organizationId=${organizationId}`, {
      headers: { authorization: `Bearer ${token}` },
    }),
  );
  const body = (await res.json()) as { books?: { id: string }[] };
  return {
    status: res.status,
    ids: (body.books ?? []).map((book) => book.id).sort(),
  };
};

beforeAll(async () => {
  harness = await createTestDb();
  mock.module("lib/db/db", () => ({
    dbPool: harness.db,
    pgPool: harness.client,
  }));

  custody = await import("lib/books/bookCustody");
  ({ checkBookAccess } = await import("lib/middleware/bookAccess.middleware"));

  const { default: authMiddleware } = await import(
    "lib/middleware/auth.middleware"
  );
  const { default: bookAccessMiddleware } = await import(
    "lib/middleware/bookAccess.middleware"
  );
  const { default: bookRoutes } = await import("lib/routes/bookRoutes");

  app = new Elysia()
    .use(authMiddleware)
    .use(bookAccessMiddleware)
    .use(bookRoutes);
});

afterAll(async () => {
  await harness.client.close();
});

beforeEach(async () => {
  await harness.db.delete(bookTable);
  workspaces = {};
});

describe("book access requires live workspace membership", () => {
  test("a member with a grant keeps access while they belong to the workspace", async () => {
    const bookId = await seedBook(ACME, "Shared");
    await grant(bookId, MEMBER, "editor");

    expect(
      await checkBookAccess(
        { id: MEMBER, organizations: [member(ACME)] },
        bookId,
        "editor",
      ),
    ).toBe("editor");
  });

  test("a member who left the workspace loses the book though their grant remains", async () => {
    const bookId = await seedBook(ACME, "Shared");
    await grant(bookId, MEMBER, "owner");

    expect(
      await checkBookAccess(
        { id: MEMBER, organizations: [member(OTHER)] },
        bookId,
        "viewer",
      ),
    ).toBeNull();
  });

  test("a caller with no workspaces at all is refused", async () => {
    const bookId = await seedBook(ACME, "Shared");
    await grant(bookId, MEMBER, "owner");

    expect(
      await checkBookAccess(
        { id: MEMBER } as unknown as Parameters<typeof checkBookAccess>[0],
        bookId,
      ),
    ).toBeNull();
  });

  test("a departed member's request through the book guard is forbidden", async () => {
    const bookId = await seedBook(ACME, "Shared");
    await grant(bookId, MEMBER, "owner");
    workspaces = { [MEMBER]: [] };

    const res = await app.handle(
      new Request(`http://localhost/api/books/${bookId}`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${MEMBER}` },
      }),
    );

    expect(res.status).toBe(403);
    expect(
      await harness.db.select().from(bookTable).where(eq(bookTable.id, bookId)),
    ).toHaveLength(1);
  });
});

describe("a book left without an owner passes to the workspace's owners and admins", () => {
  test("a workspace admin owns an ownerless book", async () => {
    const bookId = await seedBook(ACME, "Orphan");
    await grant(bookId, MEMBER, "viewer");

    expect(
      await checkBookAccess(
        { id: ADMIN, organizations: [member(ACME, "admin")] },
        bookId,
        "owner",
      ),
    ).toBe("owner");
    expect(
      await checkBookAccess(
        { id: OWNER, organizations: [member(ACME, "owner")] },
        bookId,
        "owner",
      ),
    ).toBe("owner");
  });

  test("a plain member gains nothing from an ownerless book", async () => {
    const bookId = await seedBook(ACME, "Orphan");

    expect(
      await checkBookAccess(
        { id: MEMBER, organizations: [member(ACME)] },
        bookId,
      ),
    ).toBeNull();
  });

  test("a book that still has an owner stays private from workspace admins", async () => {
    const bookId = await seedBook(ACME, "Private");
    await grant(bookId, OWNER, "owner");

    expect(
      await checkBookAccess(
        { id: ADMIN, organizations: [member(ACME, "admin")] },
        bookId,
      ),
    ).toBeNull();
  });

  test("an admin of another workspace gains nothing", async () => {
    const bookId = await seedBook(ACME, "Orphan");

    expect(
      await checkBookAccess(
        { id: ADMIN, organizations: [member(OTHER, "owner")] },
        bookId,
      ),
    ).toBeNull();
  });
});

describe("GET /api/books", () => {
  test("lists only granted books to a member, and none to someone who left", async () => {
    const shared = await seedBook(ACME, "Shared");
    const other = await seedBook(ACME, "Someone else's");
    await grant(shared, MEMBER, "viewer");
    await grant(other, OWNER, "owner");

    workspaces = { [MEMBER]: [member(ACME)] };
    expect(await listBooks(MEMBER, ACME)).toEqual({
      status: 200,
      ids: [shared],
    });

    workspaces = { [MEMBER]: [] };
    expect(await listBooks(MEMBER, ACME)).toEqual({ status: 403, ids: [] });
  });

  test("lists ownerless books to a workspace admin, but not owned private ones", async () => {
    const orphan = await seedBook(ACME, "Orphan");
    const owned = await seedBook(ACME, "Owned");
    const granted = await seedBook(ACME, "Granted");
    await grant(owned, OWNER, "owner");
    await grant(granted, OWNER, "owner");
    await grant(granted, ADMIN, "viewer");

    workspaces = { [ADMIN]: [member(ACME, "admin")] };
    expect(await listBooks(ADMIN, ACME)).toEqual({
      status: 200,
      ids: [orphan, granted].sort(),
    });

    workspaces = { [MEMBER]: [member(ACME)] };
    expect(await listBooks(MEMBER, ACME)).toEqual({ status: 200, ids: [] });
  });
});

describe("removeDepartedMemberAccess", () => {
  test("deletes the member's grants on that workspace's books only", async () => {
    const acmeA = await seedBook(ACME, "A");
    const acmeB = await seedBook(ACME, "B");
    const elsewhere = await seedBook(OTHER, "Elsewhere");
    await grant(acmeA, MEMBER, "owner");
    await grant(acmeB, MEMBER, "viewer");
    await grant(elsewhere, MEMBER, "owner");
    await grant(acmeA, OWNER, "owner");

    const removed = await custody.removeDepartedMemberAccess({
      organizationId: ACME,
      userId: MEMBER,
      removedBefore: new Date(Date.now() + 60_000).toISOString(),
    });

    expect(removed).toBe(2);
    expect(await grantsOf(MEMBER)).toEqual([elsewhere]);
    expect(await grantsOf(OWNER)).toEqual([acmeA]);
  });

  test("keeps a grant made after the removal happened, and repeats delete nothing", async () => {
    const before = await seedBook(ACME, "Before");
    const after = await seedBook(ACME, "After");
    await grant(before, MEMBER, "viewer", "2026-12-01T00:00:00.000Z");
    await grant(after, MEMBER, "viewer", "2026-12-03T00:00:00.000Z");

    const removal = {
      organizationId: ACME,
      userId: MEMBER,
      removedBefore: "2026-12-02T00:00:00.000Z",
    };

    expect(await custody.removeDepartedMemberAccess(removal)).toBe(1);
    expect(await custody.removeDepartedMemberAccess(removal)).toBe(0);
    expect(await grantsOf(MEMBER)).toEqual([after]);
  });
});
