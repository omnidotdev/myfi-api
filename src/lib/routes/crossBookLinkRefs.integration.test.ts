import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";

import { and, eq } from "drizzle-orm";
import { Elysia } from "elysia";

import {
  accountTable,
  bookAccessTable,
  bookTable,
  budgetTable,
  connectedAccountTable,
  cryptoAssetTable,
  cryptoLotTable,
  customFieldDefinitionTable,
  customFieldValueTable,
  customerTable,
  inventoryItemTable,
  invoiceTable,
  journalEntryTable,
  journalLineTable,
  journalLineTagTable,
  mileageLogTable,
  projectTable,
  rdExpenseTable,
  reconciliationStatementTable,
  savingsGoalTable,
  tagGroupTable,
  tagTable,
  vehicleTable,
  vendorTable,
} from "lib/db/schema";
import { createTestDb } from "lib/test/realDb";

import type { InsertAccount } from "lib/db/schema";
import type { TestDb } from "lib/test/realDb";

// Every caller belongs to every test workspace, so these tests exercise the
// per-book grants rather than workspace membership
const TEST_WORKSPACES = ["org_own", "org_second", "org_victim"].map((id) => ({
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
  cashId: string;
  expenseId: string;
  incomeId: string;
  projectId: string;
  vehicleId: string;
  entryId: string;
  lineId: string;
  tagId: string;
  customerId: string;
  vendorId: string;
  itemId: string;
  invoiceId: string;
  cryptoAssetId: string;
  customerFieldId: string;
  invoiceFieldId: string;
  vendorFieldId: string;
  itemFieldId: string;
};

// The caller's own book, a second book the caller also edits, and a book the
// caller has no access to at all
let own: BookFixture;
let second: BookFixture;
let victim: BookFixture;

const call = async (
  method: string,
  url: string,
  json?: unknown,
): Promise<{ status: number; body: Record<string, unknown> }> => {
  const res = await app.handle(
    new Request(`http://localhost${url}`, {
      method,
      headers: {
        authorization: `Bearer ${ATTACKER}`,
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

const fieldDef = async (bookId: string, entityType: string) => {
  const [row] = await harness.db
    .insert(customFieldDefinitionTable)
    .values({ bookId, entityType, label: `${entityType} field` })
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

  const cashId = await account(bookId, "Cash", "asset", "cash");
  const expenseId = await account(bookId, "Rent", "expense", "other_expense");
  const incomeId = await account(bookId, "Sales", "revenue", "sales");

  const [project] = await harness.db
    .insert(projectTable)
    .values({ bookId, name: `${name} project` })
    .returning();
  const [vehicle] = await harness.db
    .insert(vehicleTable)
    .values({ bookId, name: `${name} truck` })
    .returning();
  const [entry] = await harness.db
    .insert(journalEntryTable)
    .values({ bookId, date: "2026-03-10" })
    .returning();
  const [line] = await harness.db
    .insert(journalLineTable)
    .values({ journalEntryId: entry!.id, accountId: cashId, debit: "10.0000" })
    .returning();
  const [group] = await harness.db
    .insert(tagGroupTable)
    .values({ bookId, name: `${name} group` })
    .returning();
  const [tag] = await harness.db
    .insert(tagTable)
    .values({ tagGroupId: group!.id, name: `${name} tag` })
    .returning();
  const [customer] = await harness.db
    .insert(customerTable)
    .values({ bookId, name: `${name} customer` })
    .returning();
  const [vendor] = await harness.db
    .insert(vendorTable)
    .values({ bookId, name: `${name} vendor` })
    .returning();
  const [item] = await harness.db
    .insert(inventoryItemTable)
    .values({
      bookId,
      name: `${name} item`,
      itemType: "service",
      incomeAccountId: incomeId,
    })
    .returning();
  const [invoice] = await harness.db
    .insert(invoiceTable)
    .values({
      bookId,
      customerId: customer!.id,
      number: "INV-1",
      issueDate: "2026-03-01",
      dueDate: "2026-03-31",
    })
    .returning();
  const [asset] = await harness.db
    .insert(cryptoAssetTable)
    .values({ bookId, symbol: "BTC", name: "Bitcoin" })
    .returning();

  return {
    bookId,
    cashId,
    expenseId,
    incomeId,
    projectId: project!.id,
    vehicleId: vehicle!.id,
    entryId: entry!.id,
    lineId: line!.id,
    tagId: tag!.id,
    customerId: customer!.id,
    vendorId: vendor!.id,
    itemId: item!.id,
    invoiceId: invoice!.id,
    cryptoAssetId: asset!.id,
    customerFieldId: await fieldDef(bookId, "customer"),
    invoiceFieldId: await fieldDef(bookId, "invoice"),
    vendorFieldId: await fieldDef(bookId, "vendor"),
    itemFieldId: await fieldDef(bookId, "item"),
  } satisfies BookFixture;
};

describe("cross-book link references (mounted, real Postgres)", () => {
  beforeAll(async () => {
    harness = await createTestDb();
    mock.module("lib/db/db", () => ({
      dbPool: harness.db,
      pgPool: harness.client,
    }));

    own = await makeBook("own", ATTACKER);
    second = await makeBook("second", ATTACKER);
    victim = await makeBook("victim", VICTIM);

    const { default: authMiddleware } = await import(
      "lib/middleware/auth.middleware"
    );
    const { default: bookAccessMiddleware } = await import(
      "lib/middleware/bookAccess.middleware"
    );
    const { default: connectionRoutes } = await import("./connectionRoutes");
    const { default: accountRoutes } = await import("./accountRoutes");
    const { default: budgetRoutes } = await import("./budgetRoutes");
    const { default: savingsRoutes } = await import("./savingsRoutes");
    const { default: statementReconciliationRoutes } = await import(
      "./statementReconciliationRoutes"
    );
    const { default: rdExpenseRoutes } = await import("./rdExpenseRoutes");
    const { default: mileageRoutes } = await import("./mileageRoutes");
    const { default: tagRoutes } = await import("./tagRoutes");
    const { default: lotRoutes } = await import("lib/crypto/lotRoutes");
    const { default: customFieldRoutes } = await import(
      "lib/customFields/customFieldRoutes"
    );

    app = new Elysia()
      .use(authMiddleware)
      .use(bookAccessMiddleware)
      .use(connectionRoutes)
      .use(accountRoutes)
      .use(budgetRoutes)
      .use(savingsRoutes)
      .use(statementReconciliationRoutes)
      .use(rdExpenseRoutes)
      .use(mileageRoutes)
      .use(tagRoutes)
      .use(lotRoutes)
      .use(customFieldRoutes);
  });

  afterAll(async () => {
    await harness.client.close();
  });

  describe("PATCH /api/connections/:id", () => {
    const makeConnection = async (bookId: string) => {
      const [row] = await harness.db
        .insert(connectedAccountTable)
        .values({ bookId, provider: "plaid", institutionName: "Bank" })
        .returning();
      return row!.id;
    };

    test("refuses to link another book's account", async () => {
      const id = await makeConnection(own.bookId);

      const res = await call("PATCH", `/api/connections/${id}`, {
        accountId: victim.cashId,
      });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe("Account not found in this book");
      const [after] = await harness.db
        .select({ accountId: connectedAccountTable.accountId })
        .from(connectedAccountTable)
        .where(eq(connectedAccountTable.id, id));
      expect(after?.accountId).toBeNull();
    });

    test("links an account in the same book, and unlinks with null", async () => {
      const id = await makeConnection(own.bookId);

      const linked = await call("PATCH", `/api/connections/${id}`, {
        accountId: own.cashId,
      });
      expect(linked.status).toBe(200);
      expect((linked.body.connection as { accountId: string }).accountId).toBe(
        own.cashId,
      );

      const unlinked = await call("PATCH", `/api/connections/${id}`, {
        accountId: null,
      });
      expect(unlinked.status).toBe(200);
    });
  });

  describe("accounts parentId", () => {
    test("POST refuses a parent from another book", async () => {
      const res = await call("POST", "/api/accounts", {
        bookId: own.bookId,
        name: "Smuggled child",
        type: "asset",
        parentId: victim.cashId,
      });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe("Account not found in this book");
      const rows = await harness.db
        .select()
        .from(accountTable)
        .where(eq(accountTable.name, "Smuggled child"));
      expect(rows).toHaveLength(0);
    });

    test("POST accepts a parent in the same book", async () => {
      const res = await call("POST", "/api/accounts", {
        bookId: own.bookId,
        name: "Petty cash",
        type: "asset",
        parentId: own.cashId,
      });

      expect(res.status).toBe(201);
      expect((res.body.account as { parentId: string }).parentId).toBe(
        own.cashId,
      );
    });

    test("PUT refuses a parent from another book", async () => {
      const childId = await account(own.bookId, "Child", "asset", "cash");

      const res = await call("PUT", `/api/accounts/${childId}`, {
        parentId: victim.cashId,
      });

      expect(res.status).toBe(400);
      const [after] = await harness.db
        .select({ parentId: accountTable.parentId })
        .from(accountTable)
        .where(eq(accountTable.id, childId));
      expect(after?.parentId).toBeNull();
    });

    test("PUT accepts a parent in the same book and clearing it", async () => {
      const childId = await account(own.bookId, "Child 2", "asset", "cash");

      const set = await call("PUT", `/api/accounts/${childId}`, {
        parentId: own.cashId,
      });
      expect(set.status).toBe(200);

      const cleared = await call("PUT", `/api/accounts/${childId}`, {
        parentId: null,
      });
      expect(cleared.status).toBe(200);
    });
  });

  describe("budgets and savings goals accountId", () => {
    test("POST budget refuses another book's account", async () => {
      const res = await call("POST", "/api/budgets", {
        bookId: own.bookId,
        accountId: victim.expenseId,
        amount: "100.0000",
      });

      expect(res.status).toBe(400);
      const rows = await harness.db
        .select()
        .from(budgetTable)
        .where(eq(budgetTable.accountId, victim.expenseId));
      expect(rows).toHaveLength(0);
    });

    test("PUT budget refuses another book's account", async () => {
      const [budget] = await harness.db
        .insert(budgetTable)
        .values({
          bookId: own.bookId,
          accountId: own.expenseId,
          amount: "50.0000",
        })
        .returning();

      const res = await call("PUT", `/api/budgets/${budget!.id}`, {
        accountId: victim.expenseId,
      });

      expect(res.status).toBe(400);
      const [after] = await harness.db
        .select({ accountId: budgetTable.accountId })
        .from(budgetTable)
        .where(eq(budgetTable.id, budget!.id));
      expect(after?.accountId).toBe(own.expenseId);
    });

    test("POST and PUT budget accept the book's own account", async () => {
      const created = await call("POST", "/api/budgets", {
        bookId: own.bookId,
        accountId: own.expenseId,
        amount: "100.0000",
      });
      expect(created.status).toBe(201);

      const id = (created.body.budget as { id: string }).id;
      const updated = await call("PUT", `/api/budgets/${id}`, {
        accountId: own.cashId,
        amount: "75.0000",
      });
      expect(updated.status).toBe(200);
    });

    test("POST savings goal refuses another book's account", async () => {
      const res = await call("POST", "/api/savings-goals", {
        bookId: own.bookId,
        accountId: victim.cashId,
        name: "Smuggled goal",
        targetAmount: "1000.0000",
      });

      expect(res.status).toBe(400);
      const rows = await harness.db
        .select()
        .from(savingsGoalTable)
        .where(eq(savingsGoalTable.name, "Smuggled goal"));
      expect(rows).toHaveLength(0);
    });

    test("POST savings goal accepts the book's own account", async () => {
      const res = await call("POST", "/api/savings-goals", {
        bookId: own.bookId,
        accountId: own.cashId,
        name: "Rainy day",
        targetAmount: "1000.0000",
      });

      expect(res.status).toBe(201);
    });
  });

  describe("POST /api/statement-reconciliations", () => {
    test("refuses another book's account", async () => {
      const res = await call("POST", "/api/statement-reconciliations", {
        bookId: own.bookId,
        accountId: victim.cashId,
        statementDate: "2026-03-31",
        statementBalance: "10.0000",
      });

      expect(res.status).toBe(400);
      const rows = await harness.db
        .select()
        .from(reconciliationStatementTable)
        .where(eq(reconciliationStatementTable.accountId, victim.cashId));
      expect(rows).toHaveLength(0);
    });

    test("starts a reconciliation on the book's own account", async () => {
      const res = await call("POST", "/api/statement-reconciliations", {
        bookId: own.bookId,
        accountId: own.cashId,
        statementDate: "2026-03-31",
        statementBalance: "10.0000",
      });

      expect(res.status).toBe(200);
      expect((res.body.reconciliation as { accountId: string }).accountId).toBe(
        own.cashId,
      );
    });
  });

  describe("R&D expenses projectId", () => {
    test("POST refuses another book's project", async () => {
      const res = await call("POST", "/api/rd-expenses", {
        bookId: own.bookId,
        year: 2026,
        category: "supplies",
        description: "Smuggled QRE",
        amount: "10.0000",
        projectId: victim.projectId,
      });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe("Project not found in this book");
      const rows = await harness.db
        .select()
        .from(rdExpenseTable)
        .where(eq(rdExpenseTable.description, "Smuggled QRE"));
      expect(rows).toHaveLength(0);
    });

    test("PATCH refuses another book's project", async () => {
      const [expense] = await harness.db
        .insert(rdExpenseTable)
        .values({
          bookId: own.bookId,
          year: 2026,
          description: "Lab gloves",
          amount: "5.0000",
        })
        .returning();

      const res = await call("PATCH", `/api/rd-expenses/${expense!.id}`, {
        projectId: victim.projectId,
      });

      expect(res.status).toBe(400);
      const [after] = await harness.db
        .select({ projectId: rdExpenseTable.projectId })
        .from(rdExpenseTable)
        .where(eq(rdExpenseTable.id, expense!.id));
      expect(after?.projectId).toBeNull();
    });

    test("POST and PATCH accept the book's own project", async () => {
      const created = await call("POST", "/api/rd-expenses", {
        bookId: own.bookId,
        year: 2026,
        category: "supplies",
        description: "Beakers",
        amount: "10.0000",
        projectId: own.projectId,
      });
      expect(created.status).toBe(201);

      const id = (created.body.expense as { id: string }).id;
      const cleared = await call("PATCH", `/api/rd-expenses/${id}`, {
        projectId: null,
      });
      expect(cleared.status).toBe(200);

      const relinked = await call("PATCH", `/api/rd-expenses/${id}`, {
        projectId: own.projectId,
      });
      expect(relinked.status).toBe(200);
    });
  });

  describe("POST /api/mileage vehicleId", () => {
    test("refuses another book's vehicle", async () => {
      const res = await call("POST", "/api/mileage", {
        bookId: own.bookId,
        vehicleId: victim.vehicleId,
        date: "2026-03-15",
        distance: "12.0",
      });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe("Vehicle not found in this book");
      const rows = await harness.db
        .select()
        .from(mileageLogTable)
        .where(eq(mileageLogTable.vehicleId, victim.vehicleId));
      expect(rows).toHaveLength(0);
    });

    test("logs a trip on the book's own vehicle", async () => {
      const res = await call("POST", "/api/mileage", {
        bookId: own.bookId,
        vehicleId: own.vehicleId,
        date: "2026-03-15",
        distance: "12.0",
      });

      expect(res.status).toBe(201);
    });
  });

  describe("POST /api/crypto/lots/acquire journalEntryId", () => {
    test("refuses another book's journal entry", async () => {
      const res = await call("POST", "/api/crypto/lots/acquire", {
        cryptoAssetId: own.cryptoAssetId,
        quantity: "1",
        costPerUnit: "100.0000",
        acquiredAt: "2026-03-01T00:00:00Z",
        journalEntryId: victim.entryId,
      });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe("Journal entry not found in this book");
      const rows = await harness.db
        .select()
        .from(cryptoLotTable)
        .where(eq(cryptoLotTable.journalEntryId, victim.entryId));
      expect(rows).toHaveLength(0);
    });

    test("records a lot linked to the book's own journal entry", async () => {
      const res = await call("POST", "/api/crypto/lots/acquire", {
        cryptoAssetId: own.cryptoAssetId,
        quantity: "1",
        costPerUnit: "100.0000",
        acquiredAt: "2026-03-01T00:00:00Z",
        journalEntryId: own.entryId,
      });

      expect(res.status).toBe(201);
      expect((res.body.lot as { journalEntryId: string }).journalEntryId).toBe(
        own.entryId,
      );
    });
  });

  describe("POST /api/tags/line-tags", () => {
    const lineTags = (journalLineId: string) =>
      harness.db
        .select()
        .from(journalLineTagTable)
        .where(eq(journalLineTagTable.journalLineId, journalLineId));

    test("refuses a tag from another of the caller's books", async () => {
      const res = await call("POST", "/api/tags/line-tags", {
        tags: [{ journalLineId: own.lineId, tagId: second.tagId }],
      });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe("Tag not found in this book");
      expect(await lineTags(own.lineId)).toHaveLength(0);
    });

    test("refuses the whole batch when one pair crosses books", async () => {
      const res = await call("POST", "/api/tags/line-tags", {
        tags: [
          { journalLineId: second.lineId, tagId: second.tagId },
          { journalLineId: second.lineId, tagId: own.tagId },
        ],
      });

      expect(res.status).toBe(400);
      expect(await lineTags(second.lineId)).toHaveLength(0);
    });

    test("tags a line with a tag from the same book", async () => {
      const res = await call("POST", "/api/tags/line-tags", {
        tags: [{ journalLineId: own.lineId, tagId: own.tagId }],
      });

      expect(res.status).toBe(200);
      expect(res.body.created).toBe(1);
      expect(await lineTags(own.lineId)).toHaveLength(1);
    });
  });

  describe("PUT /api/custom-fields/values entityId", () => {
    const valuesFor = (entityId: string) =>
      harness.db
        .select()
        .from(customFieldValueTable)
        .where(eq(customFieldValueTable.entityId, entityId));

    test("refuses another book's customer", async () => {
      const res = await call("PUT", "/api/custom-fields/values", {
        bookId: own.bookId,
        entityId: victim.customerId,
        values: [{ definitionId: own.customerFieldId, value: "Leaked" }],
      });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe("Customer not found in this book");
      expect(await valuesFor(victim.customerId)).toHaveLength(0);
    });

    test("refuses a row of the wrong entity type in the same book", async () => {
      const res = await call("PUT", "/api/custom-fields/values", {
        bookId: own.bookId,
        entityId: own.vendorId,
        values: [{ definitionId: own.customerFieldId, value: "Wrong type" }],
      });

      expect(res.status).toBe(400);
      expect(await valuesFor(own.vendorId)).toHaveLength(0);
    });

    test("refuses another book's invoice, vendor and item", async () => {
      for (const [definitionId, entityId] of [
        [own.invoiceFieldId, victim.invoiceId],
        [own.vendorFieldId, victim.vendorId],
        [own.itemFieldId, victim.itemId],
      ] as const) {
        const res = await call("PUT", "/api/custom-fields/values", {
          bookId: own.bookId,
          entityId,
          values: [{ definitionId, value: "Leaked" }],
        });

        expect(res.status).toBe(400);
        expect(await valuesFor(entityId)).toHaveLength(0);
      }
    });

    test("refuses an id that is not a row at all", async () => {
      const res = await call("PUT", "/api/custom-fields/values", {
        bookId: own.bookId,
        entityId: "not-a-uuid",
        values: [{ definitionId: own.customerFieldId, value: "x" }],
      });

      expect(res.status).toBe(400);
    });

    test("writes values on the book's own rows of each type", async () => {
      for (const [definitionId, entityId] of [
        [own.customerFieldId, own.customerId],
        [own.invoiceFieldId, own.invoiceId],
        [own.vendorFieldId, own.vendorId],
        [own.itemFieldId, own.itemId],
      ] as const) {
        const res = await call("PUT", "/api/custom-fields/values", {
          bookId: own.bookId,
          entityId,
          values: [{ definitionId, value: "Kept" }],
        });

        expect(res.status).toBe(200);
        const [row] = await harness.db
          .select({ value: customFieldValueTable.value })
          .from(customFieldValueTable)
          .where(
            and(
              eq(customFieldValueTable.definitionId, definitionId),
              eq(customFieldValueTable.entityId, entityId),
            ),
          );
        expect(row?.value).toBe("Kept");
      }
    });
  });
});
