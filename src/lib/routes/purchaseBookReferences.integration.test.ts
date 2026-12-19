import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";

import { eq } from "drizzle-orm";
import { Elysia } from "elysia";

import {
  accountTable,
  billLineTable,
  billTable,
  bookAccessTable,
  bookTable,
  inventoryItemTable,
  purchaseOrderLineTable,
  purchaseOrderTable,
  taxJurisdictionTable,
  vendorCreditLineTable,
  vendorCreditTable,
  vendorTable,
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

const ATTACKER = "user-attacker";
const VICTIM = "user-victim";

let harness: TestDb;
let app: { handle: (request: Request) => Promise<Response> };

type BookFixture = {
  bookId: string;
  expenseId: string;
  inventoryId: string;
  cogsId: string;
  salesId: string;
  taxPayableId: string;
  jurisdictionId: string;
  vendorId: string;
};

let own: BookFixture;
let victim: BookFixture;

const call = (method: string, url: string, json?: unknown) =>
  app.handle(
    new Request(`http://localhost${url}`, {
      method,
      headers: {
        authorization: `Bearer ${ATTACKER}`,
        ...(json !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: json !== undefined ? JSON.stringify(json) : undefined,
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

  await account(bookId, "AP", "liability", "accounts_payable");
  const taxPayableId = await account(
    bookId,
    "Sales Tax Payable",
    "liability",
    "other_liability",
  );
  const [jurisdiction] = await harness.db
    .insert(taxJurisdictionTable)
    .values({
      bookId,
      name: "State",
      rate: "0.080000",
      filingFrequency: "monthly",
      taxPayableAccountId: taxPayableId,
    })
    .returning();
  const [vendor] = await harness.db
    .insert(vendorTable)
    .values({ bookId, name: "Supplier" })
    .returning();

  return {
    bookId,
    expenseId: await account(
      bookId,
      "Supplies",
      "expense",
      "operating_expense",
    ),
    inventoryId: await account(bookId, "Inventory", "asset", "inventory"),
    cogsId: await account(bookId, "COGS", "expense", "cost_of_goods"),
    salesId: await account(bookId, "Sales", "revenue", "sales"),
    taxPayableId,
    jurisdictionId: jurisdiction!.id,
    vendorId: vendor!.id,
  } satisfies BookFixture;
};

const lineFor = (
  book: BookFixture,
  overrides: Partial<{ expenseAccountId: string; taxJurisdictionId: string }>,
) => ({
  description: "Supplies",
  quantity: 1,
  unitPrice: 10,
  expenseAccountId: book.expenseId,
  ...overrides,
});

describe("purchase-side writes refuse another book's rows (mounted, real Postgres)", () => {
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
    const { default: billRoutes } = await import("lib/billing/billRoutes");
    const { default: vendorCreditRoutes } = await import(
      "lib/vendorCredit/vendorCreditRoutes"
    );
    const { default: purchaseOrderRoutes } = await import(
      "lib/purchasing/purchaseOrderRoutes"
    );
    const { default: inventoryRoutes } = await import(
      "lib/inventory/inventoryRoutes"
    );
    const { default: taxJurisdictionRoutes } = await import(
      "./taxJurisdictionRoutes"
    );

    app = new Elysia()
      .use(authMiddleware)
      .use(bookAccessMiddleware)
      .use(billRoutes)
      .use(vendorCreditRoutes)
      .use(purchaseOrderRoutes)
      .use(inventoryRoutes)
      .use(taxJurisdictionRoutes);
  });

  afterAll(async () => {
    await harness.client.close();
  });

  describe("bills", () => {
    const billsIn = (bookId: string) =>
      harness.db.select().from(billTable).where(eq(billTable.bookId, bookId));

    test("creating a bill against another book's expense account is a 400", async () => {
      const before = (await billsIn(own.bookId)).length;

      const res = await call("POST", "/api/bills", {
        bookId: own.bookId,
        vendorId: own.vendorId,
        number: "XB-BILL-1",
        billDate: "2026-09-01",
        dueDate: "2026-10-01",
        lines: [lineFor(own, { expenseAccountId: victim.expenseId })],
      });

      expect(res.status).toBe(400);
      expect((await res.json()).error).toBe("Account not found in this book");
      expect(await billsIn(own.bookId)).toHaveLength(before);
    });

    test("posting a stale draft that debits another book's account is a 400", async () => {
      // Written straight to the table, as a draft stored before draft
      // creation checked references would be
      const [bill] = await harness.db
        .insert(billTable)
        .values({
          bookId: own.bookId,
          vendorId: own.vendorId,
          number: "XB-BILL-STALE",
          status: "draft",
          billDate: "2026-09-01",
          dueDate: "2026-10-01",
          subtotal: "10.0000",
          taxAmount: "0.0000",
          total: "10.0000",
        })
        .returning();
      await harness.db.insert(billLineTable).values({
        billId: bill!.id,
        description: "Supplies",
        quantity: "1.0000",
        unitPrice: "10.0000",
        amount: "10.0000",
        expenseAccountId: victim.expenseId,
        sortOrder: 0,
      });

      const res = await call("POST", `/api/bills/${bill!.id}/post`, {
        bookId: own.bookId,
      });

      expect(res.status).toBe(400);
      expect((await res.json()).error).toBe("Account not found in this book");
      const [after] = await harness.db
        .select()
        .from(billTable)
        .where(eq(billTable.id, bill!.id));
      expect(after?.status).toBe("draft");
    });

    test("a bill on the caller's own rows is still created", async () => {
      const res = await call("POST", "/api/bills", {
        bookId: own.bookId,
        vendorId: own.vendorId,
        number: "XB-BILL-OK",
        billDate: "2026-09-01",
        dueDate: "2026-10-01",
        lines: [lineFor(own, { taxJurisdictionId: own.jurisdictionId })],
      });

      expect(res.status).toBe(201);
    });
  });

  describe("vendor credits", () => {
    test("creating a vendor credit for another book's vendor is a 400", async () => {
      const res = await call("POST", "/api/vendor-credits", {
        bookId: own.bookId,
        vendorId: victim.vendorId,
        number: "XB-VC-1",
        date: "2026-09-01",
        lines: [lineFor(own, {})],
      });

      expect(res.status).toBe(400);
      expect((await res.json()).error).toBe("Vendor not found in this book");
      const rows = await harness.db
        .select()
        .from(vendorCreditTable)
        .where(eq(vendorCreditTable.vendorId, victim.vendorId));
      expect(rows).toHaveLength(0);
    });

    test("posting a stale credit taxed by another book's jurisdiction is a 400", async () => {
      // Written straight to the table, as a draft stored before draft
      // creation checked references would be
      const [credit] = await harness.db
        .insert(vendorCreditTable)
        .values({
          bookId: own.bookId,
          vendorId: own.vendorId,
          number: "XB-VC-STALE",
          status: "draft",
          date: "2026-09-01",
          subtotal: "10.0000",
          taxAmount: "0.0000",
          total: "10.0000",
        })
        .returning();
      await harness.db.insert(vendorCreditLineTable).values({
        vendorCreditId: credit!.id,
        description: "Returned supplies",
        quantity: "1.0000",
        unitPrice: "10.0000",
        amount: "10.0000",
        expenseAccountId: own.expenseId,
        taxJurisdictionId: victim.jurisdictionId,
        sortOrder: 0,
      });

      const res = await call("POST", `/api/vendor-credits/${credit!.id}/post`, {
        bookId: own.bookId,
      });

      expect(res.status).toBe(400);
      expect((await res.json()).error).toBe(
        "Tax jurisdiction not found in this book",
      );
      const [after] = await harness.db
        .select()
        .from(vendorCreditTable)
        .where(eq(vendorCreditTable.id, credit!.id));
      expect(after?.status).toBe("draft");
    });

    test("a vendor credit on the caller's own rows is still created", async () => {
      const res = await call("POST", "/api/vendor-credits", {
        bookId: own.bookId,
        vendorId: own.vendorId,
        number: "XB-VC-OK",
        date: "2026-09-01",
        lines: [lineFor(own, { taxJurisdictionId: own.jurisdictionId })],
      });

      expect(res.status).toBe(201);
    });
  });

  describe("purchase orders", () => {
    test("creating a purchase order taxed by another book's jurisdiction is a 400", async () => {
      const res = await call("POST", "/api/purchase-orders", {
        bookId: own.bookId,
        vendorId: own.vendorId,
        number: "XB-PO-1",
        date: "2026-09-01",
        lines: [lineFor(own, { taxJurisdictionId: victim.jurisdictionId })],
      });

      expect(res.status).toBe(400);
      expect((await res.json()).error).toBe(
        "Tax jurisdiction not found in this book",
      );
      const rows = await harness.db
        .select()
        .from(purchaseOrderTable)
        .where(eq(purchaseOrderTable.number, "XB-PO-1"));
      expect(rows).toHaveLength(0);
    });

    test("converting a stale order that points at another book's account is a 400", async () => {
      const [po] = await harness.db
        .insert(purchaseOrderTable)
        .values({
          bookId: own.bookId,
          vendorId: own.vendorId,
          number: "XB-PO-STALE",
          status: "open",
          date: "2026-09-01",
          subtotal: "10.0000",
          total: "10.0000",
        })
        .returning();
      await harness.db.insert(purchaseOrderLineTable).values({
        purchaseOrderId: po!.id,
        description: "Supplies",
        quantity: "1.0000",
        unitPrice: "10.0000",
        amount: "10.0000",
        expenseAccountId: victim.expenseId,
        sortOrder: 0,
      });

      const res = await call("POST", `/api/purchase-orders/${po!.id}/convert`, {
        bookId: own.bookId,
        billNumber: "XB-PO-STALE-BILL",
        billDate: "2026-09-02",
        dueDate: "2026-10-01",
      });

      expect(res.status).toBe(400);
      expect((await res.json()).error).toBe("Account not found in this book");
      const [after] = await harness.db
        .select()
        .from(purchaseOrderTable)
        .where(eq(purchaseOrderTable.id, po!.id));
      expect(after?.status).toBe("open");
    });

    test("a purchase order on the caller's own rows is still created", async () => {
      const res = await call("POST", "/api/purchase-orders", {
        bookId: own.bookId,
        vendorId: own.vendorId,
        number: "XB-PO-OK",
        date: "2026-09-01",
        lines: [lineFor(own, { taxJurisdictionId: own.jurisdictionId })],
      });

      expect(res.status).toBe(201);
    });
  });

  describe("inventory items", () => {
    const itemsNamed = (name: string) =>
      harness.db
        .select()
        .from(inventoryItemTable)
        .where(eq(inventoryItemTable.name, name));

    const item = (name: string, overrides: Record<string, string>) => ({
      bookId: own.bookId,
      name,
      itemType: "inventory",
      assetAccountId: own.inventoryId,
      cogsAccountId: own.cogsId,
      incomeAccountId: own.salesId,
      ...overrides,
    });

    test.each([
      ["incomeAccountId", () => victim.salesId],
      ["assetAccountId", () => victim.inventoryId],
      ["cogsAccountId", () => victim.cogsId],
    ])("an item pointing %s at another book is a 400", async (field, id) => {
      const name = `Widget ${field}`;

      const res = await call(
        "POST",
        "/api/inventory-items",
        item(name, { [field]: id() }),
      );

      expect(res.status).toBe(400);
      expect((await res.json()).error).toBe("Account not found in this book");
      expect(await itemsNamed(name)).toHaveLength(0);
    });

    test("an item on the caller's own accounts is still created", async () => {
      const res = await call(
        "POST",
        "/api/inventory-items",
        item("Widget ok", {}),
      );

      expect(res.status).toBe(201);
      expect(await itemsNamed("Widget ok")).toHaveLength(1);
    });
  });

  describe("tax jurisdictions", () => {
    test("creating a jurisdiction that remits to another book's account is a 400", async () => {
      const res = await call("POST", "/api/tax-jurisdictions", {
        bookId: own.bookId,
        name: "XB County",
        filingFrequency: "monthly",
        taxPayableAccountId: victim.taxPayableId,
        rate: "0.010000",
      });

      expect(res.status).toBe(400);
      expect((await res.json()).error).toBe("Account not found in this book");
      const rows = await harness.db
        .select()
        .from(taxJurisdictionTable)
        .where(eq(taxJurisdictionTable.name, "XB County"));
      expect(rows).toHaveLength(0);
    });

    test("repointing a jurisdiction at another book's account is a 400", async () => {
      const res = await call(
        "PATCH",
        `/api/tax-jurisdictions/${own.jurisdictionId}`,
        { taxPayableAccountId: victim.taxPayableId },
      );

      expect(res.status).toBe(400);
      expect((await res.json()).error).toBe("Account not found in this book");
      const [after] = await harness.db
        .select()
        .from(taxJurisdictionTable)
        .where(eq(taxJurisdictionTable.id, own.jurisdictionId));
      expect(after?.taxPayableAccountId).toBe(own.taxPayableId);
    });

    test("a jurisdiction on the caller's own account is still created and edited", async () => {
      const created = await call("POST", "/api/tax-jurisdictions", {
        bookId: own.bookId,
        name: "Own County",
        filingFrequency: "monthly",
        taxPayableAccountId: own.taxPayableId,
        rate: "0.010000",
      });
      expect(created.status).toBe(201);
      const { jurisdiction } = await created.json();

      const otherPayable = await account(
        own.bookId,
        "County Tax Payable",
        "liability",
        "other_liability",
      );
      const patched = await call(
        "PATCH",
        `/api/tax-jurisdictions/${jurisdiction.id}`,
        { taxPayableAccountId: otherPayable },
      );
      expect(patched.status).toBe(200);
      expect((await patched.json()).jurisdiction.taxPayableAccountId).toBe(
        otherPayable,
      );
    });
  });
});
