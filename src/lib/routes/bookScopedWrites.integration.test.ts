import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";

import { eq } from "drizzle-orm";
import { Elysia } from "elysia";

import {
  accountTable,
  accountingPeriodTable,
  attachmentTable,
  bookAccessTable,
  bookTable,
  documentTable,
  journalEntryTable,
  journalLineTable,
  loanTable,
  reconciliationQueueTable,
  reconciliationStatementTable,
} from "lib/db/schema";
import { createTestDb } from "lib/test/realDb";

import type { InsertAccount } from "lib/db/schema";
import type { TestDb } from "lib/test/realDb";

// Every caller belongs to every test workspace, so these tests exercise the
// per-book grants rather than workspace membership
const TEST_WORKSPACES = ["org_own", "org_victim"].map((id) => ({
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

// Uploads go to object storage; keep the bytes in memory for the test
mock.module("lib/storage/s3Client", () => ({
  isStorageConfigured: () => true,
  putObject: async () => {},
  getObject: async () => ({
    body: new Uint8Array(),
    contentType: "application/pdf",
    contentLength: 0,
  }),
  deleteObject: async () => {},
}));

const ATTACKER = "user-attacker";
const VICTIM = "user-victim";

let harness: TestDb;
let app: { handle: (request: Request) => Promise<Response> };

type BookFixture = {
  bookId: string;
  cashId: string;
  loanAccountId: string;
  interestId: string;
};

let own: BookFixture;
let victim: BookFixture;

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

const account = async (
  bookId: string,
  name: string,
  type: InsertAccount["type"],
  subType: NonNullable<InsertAccount["subType"]>,
) => {
  const [row] = await harness.db
    .insert(accountTable)
    .values({ bookId, name, type, subType })
    .returning();
  return row!.id;
};

const makeBook = async (name: string, ownerId: string) => {
  const [book] = await harness.db
    .insert(bookTable)
    .values({ organizationId: `org_${name}`, name, type: "llc" })
    .returning();
  const bookId = book!.id;
  await harness.db
    .insert(bookAccessTable)
    .values({ bookId, userId: ownerId, role: "owner" });

  return {
    bookId,
    cashId: await account(bookId, "Cash", "asset", "cash"),
    loanAccountId: await account(bookId, "Loan", "liability", "loan"),
    interestId: await account(bookId, "Interest", "expense", "other_expense"),
  } satisfies BookFixture;
};

const makeLoan = async (book: BookFixture) => {
  const [loan] = await harness.db
    .insert(loanTable)
    .values({
      bookId: book.bookId,
      name: "Truck loan",
      liabilityAccountId: book.loanAccountId,
      interestAccountId: book.interestId,
      paymentAccountId: book.cashId,
      originalPrincipal: "10000.0000",
      annualRate: "0.0500",
      termMonths: 12,
      startDate: "2026-01-01",
      paymentDay: 1,
    })
    .returning();
  return loan!;
};

const makeLine = async (book: BookFixture) => {
  const [entry] = await harness.db
    .insert(journalEntryTable)
    .values({ bookId: book.bookId, date: "2026-03-10" })
    .returning();
  const [line] = await harness.db
    .insert(journalLineTable)
    .values({
      journalEntryId: entry!.id,
      accountId: book.cashId,
      debit: "100.0000",
    })
    .returning();
  return { entryId: entry!.id, lineId: line!.id };
};

describe("book-scoped writes (mounted, real Postgres)", () => {
  beforeAll(async () => {
    harness = await createTestDb();
    mock.module("lib/db/db", () => ({
      dbPool: harness.db,
      pgPool: harness.client,
    }));

    own = await makeBook("own", ATTACKER);
    victim = await makeBook("victim", VICTIM);

    const { default: authMiddleware } = await import(
      "lib/middleware/auth.middleware"
    );
    const { default: bookAccessMiddleware } = await import(
      "lib/middleware/bookAccess.middleware"
    );
    const { default: loanRoutes } = await import("./loanRoutes");
    const { default: statementReconciliationRoutes } = await import(
      "./statementReconciliationRoutes"
    );
    const { default: periodRoutes } = await import("./periodRoutes");
    const { default: reconciliationRoutes } = await import(
      "./reconciliationRoutes"
    );
    const { default: attachmentRoutes } = await import("./attachmentRoutes");
    const { default: documentRoutes } = await import("./documentRoutes");
    const { default: dashboardRoutes } = await import("./dashboardRoutes");

    app = new Elysia()
      .use(authMiddleware)
      .use(bookAccessMiddleware)
      .use(loanRoutes)
      .use(statementReconciliationRoutes)
      .use(periodRoutes)
      .use(reconciliationRoutes)
      .use(attachmentRoutes)
      .use(documentRoutes)
      .use(dashboardRoutes);
  });

  afterAll(async () => {
    await harness.client.close();
  });

  describe("loans are scoped to the caller's books", () => {
    test("a stranger cannot edit another book's loan", async () => {
      const loan = await makeLoan(victim);

      const res = await call("PATCH", `/api/loans/${loan.id}`, {
        json: { name: "pwned", paymentAmount: "1.0000" },
      });

      expect(res.status).toBe(403);
      const [after] = await harness.db
        .select()
        .from(loanTable)
        .where(eq(loanTable.id, loan.id));
      expect(after?.name).toBe("Truck loan");
    });

    test("authorizing one's own book does not unlock another book's loan", async () => {
      const loan = await makeLoan(victim);

      const res = await call(
        "PATCH",
        `/api/loans/${loan.id}?bookId=${own.bookId}`,
        { json: { name: "pwned" } },
      );

      expect(res.status).toBe(403);
      const [after] = await harness.db
        .select()
        .from(loanTable)
        .where(eq(loanTable.id, loan.id));
      expect(after?.name).toBe("Truck loan");
    });

    test("a stranger cannot delete another book's loan", async () => {
      const loan = await makeLoan(victim);

      const res = await call("DELETE", `/api/loans/${loan.id}`);

      expect(res.status).toBe(403);
      const rows = await harness.db
        .select()
        .from(loanTable)
        .where(eq(loanTable.id, loan.id));
      expect(rows).toHaveLength(1);
    });

    test("a stranger cannot read another book's loan schedule", async () => {
      const loan = await makeLoan(victim);

      const res = await call("GET", `/api/loans/${loan.id}/schedule`);

      expect(res.status).toBe(403);
    });

    test("the owner can still edit and delete their own loan", async () => {
      const loan = await makeLoan(own);

      const patched = await call("PATCH", `/api/loans/${loan.id}`, {
        json: { name: "Renamed" },
      });
      expect(patched.status).toBe(200);
      expect((await patched.json()).loan.name).toBe("Renamed");

      const deleted = await call("DELETE", `/api/loans/${loan.id}`);
      expect(deleted.status).toBe(200);
    });
  });

  describe("statement reconciliation lines are scoped to the reconciliation's book", () => {
    test("a caller's own reconciliation cannot clear another book's journal line", async () => {
      const [recon] = await harness.db
        .insert(reconciliationStatementTable)
        .values({
          bookId: own.bookId,
          accountId: own.cashId,
          statementDate: "2026-03-31",
          statementBalance: "0.0000",
          beginningBalance: "0.0000",
        })
        .returning();
      const { lineId } = await makeLine(victim);

      const res = await call(
        "PATCH",
        `/api/statement-reconciliations/${recon!.id}/lines/${lineId}`,
        { json: { cleared: true } },
      );

      expect(res.status).toBe(404);
      const [line] = await harness.db
        .select()
        .from(journalLineTable)
        .where(eq(journalLineTable.id, lineId));
      expect(line?.cleared).toBe(false);
    });

    test("a line on another account in the same book is refused", async () => {
      const [recon] = await harness.db
        .insert(reconciliationStatementTable)
        .values({
          bookId: own.bookId,
          accountId: own.loanAccountId,
          statementDate: "2026-03-31",
          statementBalance: "0.0000",
          beginningBalance: "0.0000",
        })
        .returning();
      const { lineId } = await makeLine(own);

      const res = await call(
        "PATCH",
        `/api/statement-reconciliations/${recon!.id}/lines/${lineId}`,
        { json: { cleared: true } },
      );

      expect(res.status).toBe(404);
    });

    test("a line on the reconciled account in the same book is cleared", async () => {
      const [recon] = await harness.db
        .insert(reconciliationStatementTable)
        .values({
          bookId: own.bookId,
          accountId: own.cashId,
          statementDate: "2026-03-31",
          statementBalance: "0.0000",
          beginningBalance: "0.0000",
        })
        .returning();
      const { lineId } = await makeLine(own);

      const res = await call(
        "PATCH",
        `/api/statement-reconciliations/${recon!.id}/lines/${lineId}`,
        { json: { cleared: true } },
      );

      expect(res.status).toBe(200);
      const [line] = await harness.db
        .select()
        .from(journalLineTable)
        .where(eq(journalLineTable.id, lineId));
      expect(line?.cleared).toBe(true);
    });
  });

  describe("author fields come from the caller, never the request", () => {
    test("closing a period records the caller, not a supplied closedBy", async () => {
      const res = await call("POST", "/api/periods/close", {
        json: { bookId: own.bookId, year: 2026, month: 4, closedBy: VICTIM },
      });

      expect(res.status).toBe(200);
      const [period] = await harness.db
        .select()
        .from(accountingPeriodTable)
        .where(eq(accountingPeriodTable.bookId, own.bookId));
      expect(period?.closedBy).toBe(ATTACKER);
    });

    test("reviewing a reconciliation item records the caller, not a supplied reviewedBy", async () => {
      const { entryId } = await makeLine(own);
      const [item] = await harness.db
        .insert(reconciliationQueueTable)
        .values({ bookId: own.bookId, journalEntryId: entryId })
        .returning();

      const res = await call("PATCH", `/api/reconciliation/${item!.id}`, {
        json: { status: "approved", reviewedBy: VICTIM },
      });

      expect(res.status).toBe(200);
      const [after] = await harness.db
        .select()
        .from(reconciliationQueueTable)
        .where(eq(reconciliationQueueTable.id, item!.id));
      expect(after?.reviewedBy).toBe(ATTACKER);
    });

    test("uploading an attachment records the caller, not a supplied createdBy", async () => {
      const form = new FormData();
      form.append("bookId", own.bookId);
      form.append("createdBy", VICTIM);
      form.append(
        "file",
        new File(["%PDF-1.4"], "receipt.pdf", { type: "application/pdf" }),
      );

      const res = await call("POST", "/api/attachments", { form });

      expect(res.status).toBe(201);
      const { attachment } = await res.json();
      const [row] = await harness.db
        .select()
        .from(attachmentTable)
        .where(eq(attachmentTable.id, attachment.id));
      expect(row?.createdBy).toBe(ATTACKER);
    });

    test("uploading a document records the caller, not a supplied createdBy", async () => {
      const form = new FormData();
      form.append("bookId", own.bookId);
      form.append("createdBy", VICTIM);
      form.append(
        "file",
        new File(["%PDF-1.4"], "ein.pdf", { type: "application/pdf" }),
      );

      const res = await call("POST", "/api/documents", { form });

      expect(res.status).toBe(201);
      const { document } = await res.json();
      const [row] = await harness.db
        .select()
        .from(documentTable)
        .where(eq(documentTable.id, document.id));
      expect(row?.createdBy).toBe(ATTACKER);
    });
  });

  // The dashboard is keyed by organizationId alone, so it must only ever list
  // books the caller has been granted
  describe("the multi-book dashboard is scoped to the caller's books", () => {
    test("summary does not list another organization's books", async () => {
      const res = await call(
        "GET",
        "/api/dashboard/summary?organizationId=org_victim",
      );

      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json.books).toHaveLength(0);
    });

    test("close status does not list another organization's books", async () => {
      const res = await call(
        "GET",
        "/api/dashboard/close-status?organizationId=org_victim",
      );

      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json.statuses).toHaveLength(0);
    });

    test("the owner still sees their own books", async () => {
      const summary = await call(
        "GET",
        "/api/dashboard/summary?organizationId=org_victim",
        { token: VICTIM },
      );
      const status = await call(
        "GET",
        "/api/dashboard/close-status?organizationId=org_victim",
        { token: VICTIM },
      );

      expect(
        (await summary.json()).books.map((b: { id: string }) => b.id),
      ).toEqual([victim.bookId]);
      expect(
        (await status.json()).statuses.map((s: { bookId: string }) => s.bookId),
      ).toEqual([victim.bookId]);
    });
  });
});
