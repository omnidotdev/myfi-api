import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";

import { eq } from "drizzle-orm";
import { Elysia } from "elysia";

import {
  accountTable,
  bookAccessTable,
  bookTable,
  creditMemoLineTable,
  creditMemoTable,
  customerTable,
  inventoryItemTable,
  invoiceLineTable,
  invoiceTable,
  priceLevelTable,
  recurringInvoiceLineTable,
  recurringInvoiceTable,
  taxJurisdictionTable,
  timeEntryTable,
} from "lib/db/schema";
import { createTestDb } from "lib/test/realDb";

import type { InsertAccount } from "lib/db/schema";
import type { TestDb } from "lib/test/realDb";

// Every caller belongs to every test workspace, so these tests exercise the
// per-book grants rather than workspace membership
const TEST_WORKSPACES = ["org_sales_own", "org_sales_foreign"].map((id) => ({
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

const CALLER = "user-sales-caller";
const STRANGER = "user-sales-stranger";

let harness: TestDb;
let app: { handle: (request: Request) => Promise<Response> };

type SalesBook = {
  bookId: string;
  salesId: string;
  payableId: string;
  jurId: string;
  customerId: string;
  serviceItemId: string;
  priceLevelId: string;
};

// The caller owns `own` and has no access to `foreign`; every test points a
// write on `own` at one of `foreign`'s rows
let own: SalesBook;
let foreign: SalesBook;

const call = async (method: string, url: string, json?: unknown) => {
  const res = await app.handle(
    new Request(`http://localhost${url}`, {
      method,
      headers: {
        authorization: `Bearer ${CALLER}`,
        ...(json !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: json !== undefined ? JSON.stringify(json) : undefined,
    }),
  );
  return { status: res.status, body: await res.json() };
};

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

const makeBook = async (name: string, ownerId: string): Promise<SalesBook> => {
  const { db } = harness;
  const [book] = await db
    .insert(bookTable)
    .values({ organizationId: `org_${name}`, name, type: "llc" })
    .returning();
  const bookId = book!.id;
  await db
    .insert(bookAccessTable)
    .values({ bookId, userId: ownerId, role: "owner" });
  await account(bookId, "AR", "asset", "accounts_receivable");
  const salesId = await account(bookId, "Sales", "revenue", "sales");
  const payableId = await account(
    bookId,
    "Tax Payable",
    "liability",
    "other_liability",
  );
  const [jur] = await db
    .insert(taxJurisdictionTable)
    .values({
      bookId,
      name: "State",
      rate: "0.100000",
      filingFrequency: "annually",
      taxPayableAccountId: payableId,
    })
    .returning();
  const [customer] = await db
    .insert(customerTable)
    .values({ bookId, name: "Buyer" })
    .returning();
  const [item] = await db
    .insert(inventoryItemTable)
    .values({
      bookId,
      name: "Consulting",
      itemType: "service",
      incomeAccountId: salesId,
    })
    .returning();
  const [level] = await db
    .insert(priceLevelTable)
    .values({ bookId, name: "Wholesale", adjustmentPercent: "-10" })
    .returning();
  return {
    bookId,
    salesId,
    payableId,
    jurId: jur!.id,
    customerId: customer!.id,
    serviceItemId: item!.id,
    priceLevelId: level!.id,
  };
};

const line = (incomeAccountId: string, taxJurisdictionId?: string) => ({
  description: "Work",
  quantity: 1,
  unitPrice: 100,
  incomeAccountId,
  ...(taxJurisdictionId ? { taxJurisdictionId } : {}),
});

describe("sales writes refuse another book's rows (mounted, real Postgres)", () => {
  beforeAll(async () => {
    harness = await createTestDb();
    mock.module("lib/db/db", () => ({
      dbPool: harness.db,
      pgPool: harness.client,
    }));

    own = await makeBook("sales_own", CALLER);
    foreign = await makeBook("sales_foreign", STRANGER);

    const { default: authMiddleware } = await import(
      "lib/middleware/auth.middleware"
    );
    const { default: bookAccessMiddleware } = await import(
      "lib/middleware/bookAccess.middleware"
    );
    const { default: customerRoutes } = await import("./customerRoutes");
    const { default: timeEntryRoutes } = await import(
      "lib/timeTracking/timeEntryRoutes"
    );
    const { default: invoiceRoutes } = await import(
      "lib/invoicing/invoiceRoutes"
    );
    const { default: creditMemoRoutes } = await import(
      "lib/creditMemo/creditMemoRoutes"
    );
    const { default: estimateRoutes } = await import(
      "lib/estimates/estimateRoutes"
    );
    const { default: recurringInvoiceRoutes } = await import(
      "lib/recurringInvoice/recurringInvoiceRoutes"
    );

    app = new Elysia()
      .use(authMiddleware)
      .use(bookAccessMiddleware)
      .use(customerRoutes)
      .use(timeEntryRoutes)
      .use(invoiceRoutes)
      .use(creditMemoRoutes)
      .use(estimateRoutes)
      .use(recurringInvoiceRoutes);
  });

  afterAll(async () => {
    await harness.client.close();
  });

  describe("customers", () => {
    const customerNamed = (name: string) =>
      harness.db
        .select()
        .from(customerTable)
        .where(eq(customerTable.name, name));

    test("create refuses another book's price level", async () => {
      const res = await call("POST", "/api/customers", {
        bookId: own.bookId,
        name: "Cross-level",
        priceLevelId: foreign.priceLevelId,
      });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe("Price level not found in this book");
      expect(await customerNamed("Cross-level")).toHaveLength(0);
    });

    test("create accepts the book's own price level", async () => {
      const res = await call("POST", "/api/customers", {
        bookId: own.bookId,
        name: "Own-level",
        priceLevelId: own.priceLevelId,
      });

      expect(res.status).toBe(201);
      expect(res.body.customer.priceLevelId).toBe(own.priceLevelId);
    });

    test("update refuses another book's price level", async () => {
      const res = await call("PATCH", `/api/customers/${own.customerId}`, {
        name: "Renamed",
        priceLevelId: foreign.priceLevelId,
      });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe("Price level not found in this book");
      const [after] = await harness.db
        .select()
        .from(customerTable)
        .where(eq(customerTable.id, own.customerId));
      expect(after?.name).toBe("Buyer");
      expect(after?.priceLevelId).toBeNull();
    });

    test("update accepts the book's own price level and clearing it", async () => {
      const set = await call("PATCH", `/api/customers/${own.customerId}`, {
        priceLevelId: own.priceLevelId,
      });
      expect(set.status).toBe(200);
      expect(set.body.customer.priceLevelId).toBe(own.priceLevelId);

      const cleared = await call("PATCH", `/api/customers/${own.customerId}`, {
        priceLevelId: null,
      });
      expect(cleared.status).toBe(200);
      expect(cleared.body.customer.priceLevelId).toBeNull();
    });
  });

  describe("time entries", () => {
    const entriesIn = (bookId: string) =>
      harness.db
        .select()
        .from(timeEntryTable)
        .where(eq(timeEntryTable.bookId, bookId));

    const logEntry = async (customerId: string | null = own.customerId) => {
      const [entry] = await harness.db
        .insert(timeEntryTable)
        .values({
          bookId: own.bookId,
          customerId,
          date: "2026-03-01",
          hours: "2.0000",
          rate: "100.0000",
        })
        .returning();
      return entry!;
    };

    test("create refuses another book's customer or service item", async () => {
      const before = (await entriesIn(own.bookId)).length;

      const byCustomer = await call("POST", "/api/time-entries", {
        bookId: own.bookId,
        customerId: foreign.customerId,
        date: "2026-03-01",
        hours: 1,
      });
      expect(byCustomer.status).toBe(400);
      expect(byCustomer.body.error).toBe("Customer not found in this book");

      const byItem = await call("POST", "/api/time-entries", {
        bookId: own.bookId,
        serviceItemId: foreign.serviceItemId,
        date: "2026-03-01",
        hours: 1,
      });
      expect(byItem.status).toBe(400);
      expect(byItem.body.error).toBe("Inventory item not found in this book");

      expect(await entriesIn(own.bookId)).toHaveLength(before);
    });

    test("create accepts the book's own customer and service item", async () => {
      const res = await call("POST", "/api/time-entries", {
        bookId: own.bookId,
        customerId: own.customerId,
        serviceItemId: own.serviceItemId,
        date: "2026-03-01",
        hours: 1,
      });

      expect(res.status).toBe(201);
      expect(res.body.entry.customerId).toBe(own.customerId);
    });

    test("update refuses another book's customer", async () => {
      const entry = await logEntry();

      const res = await call("PATCH", `/api/time-entries/${entry.id}`, {
        customerId: foreign.customerId,
      });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe("Customer not found in this book");
      const [after] = await harness.db
        .select()
        .from(timeEntryTable)
        .where(eq(timeEntryTable.id, entry.id));
      expect(after?.customerId).toBe(own.customerId);
    });

    test("update accepts the book's own customer and clearing it", async () => {
      const entry = await logEntry(null);

      const set = await call("PATCH", `/api/time-entries/${entry.id}`, {
        customerId: own.customerId,
      });
      expect(set.status).toBe(200);
      expect(set.body.entry.customerId).toBe(own.customerId);

      const cleared = await call("PATCH", `/api/time-entries/${entry.id}`, {
        customerId: null,
      });
      expect(cleared.status).toBe(200);
      expect(cleared.body.entry.customerId).toBeNull();
    });

    test("billing into another book's income account is a 400, not a 500", async () => {
      const entry = await logEntry();

      const res = await call("POST", "/api/time-entries/bill", {
        bookId: own.bookId,
        customerId: own.customerId,
        entryIds: [entry.id],
        number: "T-XB",
        issueDate: "2026-03-05",
        dueDate: "2026-04-05",
        incomeAccountId: foreign.salesId,
      });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe("Account not found in this book");
      const [after] = await harness.db
        .select()
        .from(timeEntryTable)
        .where(eq(timeEntryTable.id, entry.id));
      expect(after?.invoiceId).toBeNull();
    });
  });

  describe("invoices", () => {
    test("posting a stored draft that credits another book's account is a 400", async () => {
      // A draft stored before draft-time checks existed
      const [invoice] = await harness.db
        .insert(invoiceTable)
        .values({
          bookId: own.bookId,
          customerId: own.customerId,
          number: "INV-XB",
          status: "draft",
          issueDate: "2026-03-01",
          dueDate: "2026-04-01",
        })
        .returning();
      await harness.db.insert(invoiceLineTable).values({
        invoiceId: invoice!.id,
        description: "Work",
        quantity: "1.0000",
        unitPrice: "100.0000",
        amount: "100.0000",
        incomeAccountId: foreign.salesId,
      });

      const res = await call("POST", `/api/invoices/${invoice!.id}/post`, {
        bookId: own.bookId,
      });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe(
        "Account on this invoice is not in this book",
      );
      const [after] = await harness.db
        .select()
        .from(invoiceTable)
        .where(eq(invoiceTable.id, invoice!.id));
      expect(after?.status).toBe("draft");
    });
  });

  describe("credit memos", () => {
    test("create refuses another book's tax jurisdiction with a 400", async () => {
      const res = await call("POST", "/api/credit-memos", {
        bookId: own.bookId,
        customerId: own.customerId,
        number: "CM-XB",
        date: "2026-03-01",
        lines: [line(own.salesId, foreign.jurId)],
      });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe("Tax jurisdiction not found in this book");
      const memos = await harness.db
        .select()
        .from(creditMemoTable)
        .where(eq(creditMemoTable.number, "CM-XB"));
      expect(memos).toHaveLength(0);
    });

    test("posting a stored draft taxed by another book's jurisdiction is a 400", async () => {
      const [memo] = await harness.db
        .insert(creditMemoTable)
        .values({
          bookId: own.bookId,
          customerId: own.customerId,
          number: "CM-OLD",
          status: "draft",
          date: "2026-03-01",
        })
        .returning();
      await harness.db.insert(creditMemoLineTable).values({
        creditMemoId: memo!.id,
        description: "Refund",
        quantity: "1.0000",
        unitPrice: "100.0000",
        amount: "100.0000",
        incomeAccountId: own.salesId,
        taxJurisdictionId: foreign.jurId,
      });

      const res = await call("POST", `/api/credit-memos/${memo!.id}/post`, {
        bookId: own.bookId,
      });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe(
        "Tax jurisdiction on this credit memo is not in this book",
      );
      const [after] = await harness.db
        .select()
        .from(creditMemoTable)
        .where(eq(creditMemoTable.id, memo!.id));
      expect(after?.status).toBe("draft");
    });
  });

  describe("estimates", () => {
    test("create refuses another book's customer with a 400", async () => {
      const res = await call("POST", "/api/estimates", {
        bookId: own.bookId,
        customerId: foreign.customerId,
        number: "Q-XB",
        estimateDate: "2026-03-01",
        lines: [line(own.salesId)],
      });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe("Customer not found in this book");
    });
  });

  describe("recurring invoices", () => {
    test("create refuses another book's income account with a 400", async () => {
      const res = await call("POST", "/api/recurring-invoices", {
        bookId: own.bookId,
        customerId: own.customerId,
        frequency: "monthly",
        nextRunDate: "2026-04-01",
        lines: [line(foreign.salesId)],
      });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe("Account not found in this book");
      const templates = await harness.db
        .select()
        .from(recurringInvoiceTable)
        .where(eq(recurringInvoiceTable.bookId, own.bookId));
      expect(templates).toHaveLength(0);
    });

    test("update refuses replacement lines naming another book's jurisdiction with a 400", async () => {
      const created = await call("POST", "/api/recurring-invoices", {
        bookId: own.bookId,
        customerId: own.customerId,
        frequency: "monthly",
        nextRunDate: "2026-04-01",
        lines: [line(own.salesId)],
      });
      expect(created.status).toBe(201);
      const templateId = created.body.recurringInvoice.id as string;

      const res = await call("PATCH", `/api/recurring-invoices/${templateId}`, {
        bookId: own.bookId,
        lines: [line(own.salesId, foreign.jurId)],
      });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe("Tax jurisdiction not found in this book");
      const lines = await harness.db
        .select()
        .from(recurringInvoiceLineTable)
        .where(eq(recurringInvoiceLineTable.recurringInvoiceId, templateId));
      expect(lines).toHaveLength(1);
      expect(lines[0]?.taxJurisdictionId).toBeNull();
    });
  });
});
