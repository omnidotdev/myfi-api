import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";

import { eq } from "drizzle-orm";
import { Elysia } from "elysia";

import {
  accountTable,
  accountingPeriodTable,
  bookAccessTable,
  bookTable,
  journalEntryTable,
  journalLineTable,
} from "lib/db/schema";
import { createTestDb } from "lib/test/realDb";

import type { TestDb } from "lib/test/realDb";

// Every caller belongs to every test workspace, so these tests exercise the
// per-book grants rather than workspace membership
const TEST_WORKSPACES = ["org_attacker", "org_victim"].map((id) => ({
  id,
  roles: ["member"],
}));

// The bearer token IS the user id here, so each request names its caller
mock.module("lib/auth", () => ({
  extractBearerToken: (h: string | null) =>
    h?.startsWith("Bearer ") ? h.slice(7) : null,
  resolveUserFromToken: (token: string) =>
    Promise.resolve({ id: token, organizations: TEST_WORKSPACES }),
  resolveUserOrgIds: () => Promise.resolve([]),
  cachedVerifiedSubject: () => null,
}));

let harness: TestDb;
let app: { handle: (request: Request) => Promise<Response> };
let ownBookId: string;
let victimBookId: string;
let ownCashId: string;
let ownSalesId: string;
let victimCashId: string;

const ATTACKER = "user-attacker";
const VICTIM = "user-victim";

const call = (
  method: string,
  url: string,
  init: { json?: unknown; form?: FormData; token?: string } = {},
) =>
  app.handle(
    new Request(`http://localhost${url}`, {
      method,
      headers: {
        authorization: `Bearer ${init.token ?? ATTACKER}`,
        ...(init.json !== undefined
          ? { "content-type": "application/json" }
          : {}),
      },
      body:
        init.form ??
        (init.json !== undefined ? JSON.stringify(init.json) : undefined),
    }),
  );

const entriesIn = async (bookId: string) =>
  harness.db
    .select({ id: journalEntryTable.id })
    .from(journalEntryTable)
    .where(eq(journalEntryTable.bookId, bookId));

// Mount the real auth and book-access middleware ahead of real route plugins on
// a real database, mirroring server.ts, so a smuggled bookId is exercised end to
// end rather than against a stub
describe("book access scope (mounted, real Postgres)", () => {
  beforeAll(async () => {
    harness = await createTestDb();
    mock.module("lib/db/db", () => ({
      dbPool: harness.db,
      pgPool: harness.client,
    }));

    const [own] = await harness.db
      .insert(bookTable)
      .values({ organizationId: "org_attacker", name: "Own", type: "llc" })
      .returning();
    const [victim] = await harness.db
      .insert(bookTable)
      .values({ organizationId: "org_victim", name: "Victim", type: "llc" })
      .returning();
    ownBookId = own!.id;
    victimBookId = victim!.id;

    await harness.db.insert(bookAccessTable).values([
      { bookId: ownBookId, userId: ATTACKER, role: "owner" },
      { bookId: victimBookId, userId: VICTIM, role: "owner" },
    ]);

    const [cash] = await harness.db
      .insert(accountTable)
      .values({
        bookId: ownBookId,
        name: "Cash",
        type: "asset",
        subType: "cash",
      })
      .returning();
    const [sales] = await harness.db
      .insert(accountTable)
      .values({
        bookId: ownBookId,
        name: "Sales",
        type: "revenue",
        subType: "sales",
      })
      .returning();
    ownCashId = cash!.id;
    ownSalesId = sales!.id;

    const [victimCash] = await harness.db
      .insert(accountTable)
      .values({
        bookId: victimBookId,
        name: "Victim Cash",
        type: "asset",
        subType: "cash",
      })
      .returning();
    victimCashId = victimCash!.id;

    const { default: authMiddleware } = await import("./auth.middleware");
    const { default: bookAccessMiddleware } = await import(
      "./bookAccess.middleware"
    );
    const { default: journalRoutes } = await import("lib/routes/journalRoutes");
    const { default: periodRoutes } = await import("lib/routes/periodRoutes");
    const { default: accountRoutes } = await import("lib/routes/accountRoutes");
    const { default: importRoutes } = await import("lib/import/importRoutes");

    app = new Elysia()
      .use(authMiddleware)
      .use(bookAccessMiddleware)
      .use(journalRoutes)
      .use(periodRoutes)
      .use(accountRoutes)
      .use(importRoutes);
  });

  afterAll(async () => {
    await harness.client.close();
  });

  test("a journal entry for the caller's own book still succeeds", async () => {
    const res = await call("POST", "/api/journal-entries", {
      json: {
        bookId: ownBookId,
        date: "2026-01-15",
        lines: [
          { accountId: ownCashId, debit: "10.0000" },
          { accountId: ownSalesId, credit: "10.0000" },
        ],
      },
    });

    expect(res.status).toBe(201);
  });

  test("a body-only victim bookId is forbidden", async () => {
    const res = await call("POST", "/api/journal-entries", {
      json: {
        bookId: victimBookId,
        date: "2026-01-15",
        lines: [
          { accountId: ownCashId, debit: "1.0000" },
          { accountId: ownSalesId, credit: "1.0000" },
        ],
      },
    });

    expect(res.status).toBe(403);
    expect(await entriesIn(victimBookId)).toHaveLength(0);
  });

  test("an authorized query bookId cannot smuggle a victim body bookId into a journal entry", async () => {
    const res = await call("POST", `/api/journal-entries?bookId=${ownBookId}`, {
      json: {
        bookId: victimBookId,
        date: "2026-01-15",
        memo: "smuggled",
        lines: [
          { accountId: ownCashId, debit: "5.0000" },
          { accountId: ownSalesId, credit: "5.0000" },
        ],
      },
    });

    expect(res.status).toBe(400);
    expect(await entriesIn(victimBookId)).toHaveLength(0);
  });

  test("an authorized query bookId cannot close a victim's period", async () => {
    const res = await call("POST", `/api/periods/close?bookId=${ownBookId}`, {
      json: { bookId: victimBookId, year: 2026, month: 1 },
    });

    expect(res.status).toBe(400);
    const periods = await harness.db
      .select()
      .from(accountingPeriodTable)
      .where(eq(accountingPeriodTable.bookId, victimBookId));
    expect(periods).toHaveLength(0);
  });

  test("an authorized query bookId cannot create an account in a victim's book", async () => {
    const res = await call("POST", `/api/accounts?bookId=${ownBookId}`, {
      json: { bookId: victimBookId, name: "Planted", type: "asset" },
    });

    expect(res.status).toBe(400);
    const accounts = await harness.db
      .select()
      .from(accountTable)
      .where(eq(accountTable.bookId, victimBookId));
    expect(accounts.map((a) => a.name)).not.toContain("Planted");
  });

  test("an authorized query bookId cannot import a file into a victim's book via a multipart field", async () => {
    const form = new FormData();
    form.append("bookId", victimBookId);
    form.append(
      "file",
      new File(
        ["Date,Description,Amount\n2026-01-10,Coffee,-4.50\n"],
        "bank.csv",
        { type: "text/csv" },
      ),
    );

    const res = await call("POST", `/api/import/file?bookId=${ownBookId}`, {
      form,
    });

    expect(res.status).toBe(400);
    expect(await entriesIn(victimBookId)).toHaveLength(0);
  });

  // Lines live in the caller's own entry, but posting to another book's
  // account would move that book's balances and leak into its reports
  describe("journal lines must post to the entry's own book", () => {
    const linesTo = (accountId: string) => [
      { accountId: ownCashId, debit: "3.0000" },
      { accountId, credit: "3.0000" },
    ];

    const linesOn = async (accountId: string) =>
      harness.db
        .select({ id: journalLineTable.id })
        .from(journalLineTable)
        .where(eq(journalLineTable.accountId, accountId));

    test("create refuses another book's account", async () => {
      const res = await call("POST", "/api/journal-entries", {
        json: {
          bookId: ownBookId,
          date: "2026-01-20",
          lines: linesTo(victimCashId),
        },
      });

      expect(res.status).toBe(400);
      expect(await linesOn(victimCashId)).toHaveLength(0);
    });

    test("batch refuses another book's account", async () => {
      const res = await call("POST", "/api/journal-entries/batch", {
        json: {
          entries: [
            {
              bookId: ownBookId,
              date: "2026-01-20",
              lines: linesTo(ownSalesId),
            },
            {
              bookId: ownBookId,
              date: "2026-01-21",
              lines: linesTo(victimCashId),
            },
          ],
        },
      });

      expect(res.status).toBe(400);
      expect(await linesOn(victimCashId)).toHaveLength(0);
    });

    test("edit refuses another book's account", async () => {
      const created = await call("POST", "/api/journal-entries", {
        json: {
          bookId: ownBookId,
          date: "2026-01-22",
          lines: linesTo(ownSalesId),
        },
      });
      const { entry } = await created.json();

      const res = await call("PATCH", `/api/journal-entries/${entry.id}`, {
        json: { lines: linesTo(victimCashId) },
      });

      expect(res.status).toBe(400);
      expect(await linesOn(victimCashId)).toHaveLength(0);
    });
  });

  test("the victim can still write to their own book", async () => {
    const res = await call("POST", "/api/periods/close", {
      token: VICTIM,
      json: { bookId: victimBookId, year: 2026, month: 2 },
    });

    expect(res.status).toBe(200);
  });
});
