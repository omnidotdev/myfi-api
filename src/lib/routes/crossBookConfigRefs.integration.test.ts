import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";

import { and, eq } from "drizzle-orm";
import { Elysia } from "elysia";

import {
  accountMappingTable,
  accountTable,
  bookAccessTable,
  bookTable,
  categorizationRuleSplitTable,
  categorizationRuleTable,
  fixedAssetTable,
  journalEntryTable,
  journalLineTable,
  loanTable,
  reconciliationQueueTable,
  recurringTransactionTable,
  tagGroupTable,
  tagTable,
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
  cashId: string;
  expenseId: string;
  loanAccountId: string;
  equipmentId: string;
  accumDepId: string;
  gainLossId: string;
  tagId: string;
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

  const [group] = await harness.db
    .insert(tagGroupTable)
    .values({ bookId, name: "Department" })
    .returning();
  const [tag] = await harness.db
    .insert(tagTable)
    .values({ tagGroupId: group!.id, name: "Ops" })
    .returning();

  return {
    bookId,
    cashId: await account(bookId, "Cash", "asset", "cash"),
    expenseId: await account(bookId, "Expense", "expense", "other_expense"),
    loanAccountId: await account(bookId, "Loan", "liability", "loan"),
    equipmentId: await account(bookId, "Equipment", "asset", "fixed_asset"),
    accumDepId: await account(
      bookId,
      "Accumulated Depreciation",
      "asset",
      "fixed_asset",
    ),
    gainLossId: await account(
      bookId,
      "Gain or Loss on Disposal",
      "revenue",
      "other_revenue",
    ),
    tagId: tag!.id,
  } satisfies BookFixture;
};

const expectForeignAccount = async (res: Response) => {
  expect(res.status).toBe(400);
  expect((await res.json()).error).toBe("Account not found in this book");
};

const entriesInOwnBook = async () =>
  harness.db
    .select()
    .from(journalEntryTable)
    .where(eq(journalEntryTable.bookId, own.bookId));

describe("writes refuse ids from another book (mounted, real Postgres)", () => {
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
    const { default: recurringRoutes } = await import(
      "lib/recurring/recurringRoutes"
    );
    const { default: loanRoutes } = await import("./loanRoutes");
    const { default: fixedAssetRoutes } = await import("./fixedAssetRoutes");
    const { default: mappingRoutes } = await import("./mappingRoutes");
    const { default: categorizationRuleRoutes } = await import(
      "./categorizationRuleRoutes"
    );
    const { default: reconciliationRoutes } = await import(
      "./reconciliationRoutes"
    );
    const { default: migrationRoutes } = await import(
      "lib/migration/migrationRoutes"
    );

    app = new Elysia()
      .use(authMiddleware)
      .use(bookAccessMiddleware)
      .use(recurringRoutes)
      .use(loanRoutes)
      .use(fixedAssetRoutes)
      .use(mappingRoutes)
      .use(categorizationRuleRoutes)
      .use(reconciliationRoutes)
      .use(migrationRoutes);
  });

  afterAll(async () => {
    await harness.client.close();
  });

  describe("recurring transactions", () => {
    const recurringBody = (overrides: Record<string, unknown> = {}) => ({
      bookId: own.bookId,
      name: "Rent",
      amount: "1200.0000",
      frequency: "monthly",
      accountId: own.expenseId,
      counterAccountId: own.cashId,
      nextExpectedDate: "2026-04-01",
      ...overrides,
    });

    const recurringNamed = (name: string) =>
      harness.db
        .select()
        .from(recurringTransactionTable)
        .where(
          and(
            eq(recurringTransactionTable.bookId, own.bookId),
            eq(recurringTransactionTable.name, name),
          ),
        );

    test.each([
      "accountId",
      "counterAccountId",
    ] as const)("POST refuses another book's %s", async (field) => {
      const name = `Foreign ${field}`;
      const res = await call("POST", "/api/recurring-transactions", {
        json: recurringBody({ name, [field]: victim.cashId }),
      });

      await expectForeignAccount(res);
      expect(await recurringNamed(name)).toHaveLength(0);
    });

    test("POST accepts the book's own accounts", async () => {
      const res = await call("POST", "/api/recurring-transactions", {
        json: recurringBody({ name: "Own rent" }),
      });

      expect(res.status).toBe(201);
      expect(await recurringNamed("Own rent")).toHaveLength(1);
    });

    test("PATCH refuses another book's counterAccountId", async () => {
      const [row] = await harness.db
        .insert(recurringTransactionTable)
        .values({
          bookId: own.bookId,
          name: "Internet",
          amount: "80.0000",
          frequency: "monthly",
          accountId: own.expenseId,
          counterAccountId: own.cashId,
        })
        .returning();

      const res = await call(
        "PATCH",
        `/api/recurring-transactions/${row!.id}`,
        { json: { bookId: own.bookId, counterAccountId: victim.cashId } },
      );

      await expectForeignAccount(res);
      const [after] = await harness.db
        .select()
        .from(recurringTransactionTable)
        .where(eq(recurringTransactionTable.id, row!.id));
      expect(after?.counterAccountId).toBe(own.cashId);
    });

    test("PATCH accepts the book's own counterAccountId", async () => {
      const [row] = await harness.db
        .insert(recurringTransactionTable)
        .values({
          bookId: own.bookId,
          name: "Phone",
          amount: "50.0000",
          frequency: "monthly",
          accountId: own.expenseId,
          counterAccountId: own.cashId,
        })
        .returning();

      const res = await call(
        "PATCH",
        `/api/recurring-transactions/${row!.id}`,
        { json: { bookId: own.bookId, counterAccountId: own.loanAccountId } },
      );

      expect(res.status).toBe(200);
      expect((await res.json()).recurringTransaction.counterAccountId).toBe(
        own.loanAccountId,
      );
    });
  });

  describe("loans", () => {
    const loanBody = (overrides: Record<string, unknown> = {}) => ({
      bookId: own.bookId,
      name: "Truck loan",
      liabilityAccountId: own.loanAccountId,
      interestAccountId: own.expenseId,
      paymentAccountId: own.cashId,
      originalPrincipal: "10000.0000",
      annualRate: "0.0500",
      termMonths: 12,
      startDate: "2026-01-01",
      paymentDay: 1,
      ...overrides,
    });

    const loansNamed = (name: string) =>
      harness.db
        .select()
        .from(loanTable)
        .where(and(eq(loanTable.bookId, own.bookId), eq(loanTable.name, name)));

    test.each([
      "liabilityAccountId",
      "interestAccountId",
      "paymentAccountId",
    ] as const)("POST refuses another book's %s", async (field) => {
      const name = `Foreign ${field}`;
      const res = await call("POST", "/api/loans", {
        json: loanBody({ name, [field]: victim.cashId }),
      });

      await expectForeignAccount(res);
      expect(await loansNamed(name)).toHaveLength(0);
    });

    test("POST accepts the book's own accounts", async () => {
      const res = await call("POST", "/api/loans", {
        json: loanBody({ name: "Own loan" }),
      });

      expect(res.status).toBe(201);
      expect(await loansNamed("Own loan")).toHaveLength(1);
    });

    const makeLoan = async () => {
      const [loan] = await harness.db
        .insert(loanTable)
        .values({
          bookId: own.bookId,
          name: "Van loan",
          liabilityAccountId: own.loanAccountId,
          interestAccountId: own.expenseId,
          paymentAccountId: own.cashId,
          originalPrincipal: "5000.0000",
          annualRate: "0.0500",
          termMonths: 12,
          startDate: "2026-01-01",
          paymentDay: 1,
        })
        .returning();
      return loan!;
    };

    test("payoff refuses another book's payoffAccountId", async () => {
      const loan = await makeLoan();
      const before = (await entriesInOwnBook()).length;

      const res = await call("POST", `/api/loans/${loan.id}/payoff`, {
        json: {
          payoffDate: "2026-06-01",
          payoffAmount: "5000.0000",
          payoffAccountId: victim.cashId,
        },
      });

      await expectForeignAccount(res);
      const [after] = await harness.db
        .select()
        .from(loanTable)
        .where(eq(loanTable.id, loan.id));
      expect(after?.status).toBe("active");
      expect(await entriesInOwnBook()).toHaveLength(before);
    });

    test("payoff accepts the book's own payoffAccountId", async () => {
      const loan = await makeLoan();

      const res = await call("POST", `/api/loans/${loan.id}/payoff`, {
        json: {
          payoffDate: "2026-06-01",
          payoffAmount: "5000.0000",
          payoffAccountId: own.cashId,
        },
      });

      expect(res.status).toBe(200);
      expect((await res.json()).loan.status).toBe("paid_off");
    });
  });

  describe("fixed assets", () => {
    const assetBody = (overrides: Record<string, unknown> = {}) => ({
      bookId: own.bookId,
      name: "Delivery van",
      assetAccountId: own.equipmentId,
      depreciationExpenseAccountId: own.expenseId,
      accumulatedDepreciationAccountId: own.accumDepId,
      acquisitionDate: "2026-01-01",
      acquisitionCost: "30000.0000",
      usefulLifeMonths: 60,
      depreciationMethod: "straight_line",
      ...overrides,
    });

    const makeAsset = async () => {
      const [asset] = await harness.db
        .insert(fixedAssetTable)
        .values({
          bookId: own.bookId,
          name: "Forklift",
          assetAccountId: own.equipmentId,
          depreciationExpenseAccountId: own.expenseId,
          accumulatedDepreciationAccountId: own.accumDepId,
          acquisitionDate: "2026-01-01",
          acquisitionCost: "12000.0000",
          usefulLifeMonths: 60,
          depreciationMethod: "straight_line",
        })
        .returning();
      return asset!;
    };

    const assetById = async (id: string) => {
      const [row] = await harness.db
        .select()
        .from(fixedAssetTable)
        .where(eq(fixedAssetTable.id, id));
      return row;
    };

    const ACCOUNT_FIELDS: (
      | "assetAccountId"
      | "depreciationExpenseAccountId"
      | "accumulatedDepreciationAccountId"
    )[] = [
      "assetAccountId",
      "depreciationExpenseAccountId",
      "accumulatedDepreciationAccountId",
    ];

    test.each(
      ACCOUNT_FIELDS,
    )("POST refuses another book's %s", async (field) => {
      const name = `Foreign ${field}`;
      const res = await call("POST", "/api/fixed-assets", {
        json: assetBody({ name, [field]: victim.equipmentId }),
      });

      await expectForeignAccount(res);
      const rows = await harness.db
        .select()
        .from(fixedAssetTable)
        .where(
          and(
            eq(fixedAssetTable.bookId, own.bookId),
            eq(fixedAssetTable.name, name),
          ),
        );
      expect(rows).toHaveLength(0);
    });

    test("POST accepts the book's own accounts", async () => {
      const res = await call("POST", "/api/fixed-assets", {
        json: assetBody({ name: "Own van" }),
      });

      expect(res.status).toBe(201);
    });

    test.each(
      ACCOUNT_FIELDS,
    )("PATCH refuses another book's %s", async (field) => {
      const asset = await makeAsset();

      const res = await call("PATCH", `/api/fixed-assets/${asset.id}`, {
        json: { bookId: own.bookId, [field]: victim.equipmentId },
      });

      await expectForeignAccount(res);
      const after = await assetById(asset.id);
      expect(after?.[field]).toBe(asset[field]);
    });

    test("PATCH accepts the book's own accounts", async () => {
      const asset = await makeAsset();

      const res = await call("PATCH", `/api/fixed-assets/${asset.id}`, {
        json: { bookId: own.bookId, assetAccountId: own.cashId },
      });

      expect(res.status).toBe(200);
      expect((await assetById(asset.id))?.assetAccountId).toBe(own.cashId);
    });

    test.each([
      "proceedsAccountId",
      "gainLossAccountId",
    ] as const)("dispose refuses another book's %s", async (field) => {
      const asset = await makeAsset();
      const before = (await entriesInOwnBook()).length;

      const res = await call("POST", `/api/fixed-assets/${asset.id}/dispose`, {
        json: {
          disposedAt: "2026-06-01",
          disposalProceeds: "9000.0000",
          proceedsAccountId: own.cashId,
          gainLossAccountId: own.gainLossId,
          [field]: victim.cashId,
        },
      });

      await expectForeignAccount(res);
      expect((await assetById(asset.id))?.disposedAt).toBeNull();
      expect(await entriesInOwnBook()).toHaveLength(before);
    });

    test("dispose accepts the book's own accounts", async () => {
      const asset = await makeAsset();

      const res = await call("POST", `/api/fixed-assets/${asset.id}/dispose`, {
        json: {
          disposedAt: "2026-06-01",
          disposalProceeds: "9000.0000",
          proceedsAccountId: own.cashId,
          gainLossAccountId: own.gainLossId,
        },
      });

      expect(res.status).toBe(200);
      expect((await assetById(asset.id))?.disposedAt).toBe("2026-06-01");
    });
  });

  describe("account mappings", () => {
    const mappingFor = (eventType: string) =>
      harness.db
        .select()
        .from(accountMappingTable)
        .where(
          and(
            eq(accountMappingTable.bookId, own.bookId),
            eq(accountMappingTable.eventType, eventType),
          ),
        );

    test.each([
      "debitAccountId",
      "creditAccountId",
    ] as const)("POST refuses another book's %s", async (field) => {
      const eventType = `foreign.${field}`;
      const res = await call("POST", "/api/account-mappings", {
        json: {
          bookId: own.bookId,
          eventType,
          debitAccountId: own.cashId,
          creditAccountId: own.expenseId,
          [field]: victim.cashId,
        },
      });

      await expectForeignAccount(res);
      expect(await mappingFor(eventType)).toHaveLength(0);
    });

    test("POST cannot repoint an existing mapping at another book", async () => {
      const [existing] = await harness.db
        .insert(accountMappingTable)
        .values({
          bookId: own.bookId,
          eventType: "existing.event",
          debitAccountId: own.cashId,
          creditAccountId: own.expenseId,
        })
        .returning();

      const res = await call("POST", "/api/account-mappings", {
        json: {
          bookId: own.bookId,
          eventType: "existing.event",
          debitAccountId: victim.cashId,
          creditAccountId: own.expenseId,
        },
      });

      await expectForeignAccount(res);
      const [after] = await mappingFor("existing.event");
      expect(after?.id).toBe(existing!.id);
      expect(after?.debitAccountId).toBe(own.cashId);
    });

    test("POST accepts the book's own accounts", async () => {
      const res = await call("POST", "/api/account-mappings", {
        json: {
          bookId: own.bookId,
          eventType: "own.event",
          debitAccountId: own.cashId,
          creditAccountId: own.expenseId,
        },
      });

      expect(res.status).toBe(201);
      expect(await mappingFor("own.event")).toHaveLength(1);
    });
  });

  describe("categorization rules", () => {
    const splits = (overrides: Record<string, unknown> = {}) => [
      {
        accountId: own.expenseId,
        side: "debit",
        percentage: "100",
        tagId: own.tagId,
        ...overrides,
      },
      { accountId: own.cashId, side: "credit", percentage: "100" },
    ];

    const ruleBody = (overrides: Record<string, unknown> = {}) => ({
      bookId: own.bookId,
      name: "Coffee",
      matchField: "memo",
      matchType: "contains",
      matchValue: "coffee",
      debitAccountId: own.expenseId,
      creditAccountId: own.cashId,
      ...overrides,
    });

    const rulesNamed = (name: string) =>
      harness.db
        .select()
        .from(categorizationRuleTable)
        .where(
          and(
            eq(categorizationRuleTable.bookId, own.bookId),
            eq(categorizationRuleTable.name, name),
          ),
        );

    const splitsOf = (ruleId: string) =>
      harness.db
        .select()
        .from(categorizationRuleSplitTable)
        .where(eq(categorizationRuleSplitTable.ruleId, ruleId));

    const makeRule = async () => {
      const [rule] = await harness.db
        .insert(categorizationRuleTable)
        .values({
          bookId: own.bookId,
          name: "Fuel",
          matchField: "memo",
          matchType: "contains",
          matchValue: "fuel",
          debitAccountId: own.expenseId,
          creditAccountId: own.cashId,
        })
        .returning();
      await harness.db.insert(categorizationRuleSplitTable).values([
        {
          ruleId: rule!.id,
          accountId: own.expenseId,
          side: "debit",
          percentage: "100",
          tagId: own.tagId,
        },
        {
          ruleId: rule!.id,
          accountId: own.cashId,
          side: "credit",
          percentage: "100",
        },
      ]);
      return rule!;
    };

    const FOREIGN_CASES = [
      {
        name: "debitAccountId",
        label: "Account",
        foreign: () => ({ debitAccountId: victim.expenseId }),
      },
      {
        name: "creditAccountId",
        label: "Account",
        foreign: () => ({ creditAccountId: victim.cashId }),
      },
      {
        name: "splits[].accountId",
        label: "Account",
        foreign: () => ({ splits: splits({ accountId: victim.expenseId }) }),
      },
      {
        name: "splits[].tagId",
        label: "Tag",
        foreign: () => ({ splits: splits({ tagId: victim.tagId }) }),
      },
    ];

    test.each(FOREIGN_CASES)("POST refuses another book's $name", async ({
      name,
      label,
      foreign,
    }) => {
      const ruleName = `Foreign ${name}`;
      const res = await call("POST", "/api/categorization-rules", {
        json: ruleBody({ name: ruleName, splits: splits(), ...foreign() }),
      });

      expect(res.status).toBe(400);
      expect((await res.json()).error).toBe(`${label} not found in this book`);
      expect(await rulesNamed(ruleName)).toHaveLength(0);
    });

    test("POST accepts the book's own accounts and tags", async () => {
      const res = await call("POST", "/api/categorization-rules", {
        json: ruleBody({ name: "Own coffee", splits: splits() }),
      });

      expect(res.status).toBe(201);
      const [rule] = await rulesNamed("Own coffee");
      expect(await splitsOf(rule!.id)).toHaveLength(2);
    });

    test.each(FOREIGN_CASES)("PATCH refuses another book's $name", async ({
      label,
      foreign,
    }) => {
      const rule = await makeRule();

      const res = await call("PATCH", `/api/categorization-rules/${rule.id}`, {
        json: foreign(),
      });

      expect(res.status).toBe(400);
      expect((await res.json()).error).toBe(`${label} not found in this book`);
      const [after] = await harness.db
        .select()
        .from(categorizationRuleTable)
        .where(eq(categorizationRuleTable.id, rule.id));
      expect(after?.debitAccountId).toBe(own.expenseId);
      expect(after?.creditAccountId).toBe(own.cashId);
      const afterSplits = await splitsOf(rule.id);
      expect(afterSplits.map((s) => s.accountId).sort()).toEqual(
        [own.expenseId, own.cashId].sort(),
      );
      expect(afterSplits.find((s) => s.side === "debit")?.tagId).toBe(
        own.tagId,
      );
    });

    test("PATCH accepts the book's own accounts", async () => {
      const rule = await makeRule();

      const res = await call("PATCH", `/api/categorization-rules/${rule.id}`, {
        json: {
          debitAccountId: own.loanAccountId,
          splits: splits({ accountId: own.loanAccountId }),
        },
      });

      expect(res.status).toBe(200);
      expect((await res.json()).rule.debitAccountId).toBe(own.loanAccountId);
    });
  });

  describe("reconciliation corrections", () => {
    const makeQueuedEntry = async () => {
      const [entry] = await harness.db
        .insert(journalEntryTable)
        .values({ bookId: own.bookId, date: "2026-03-10", memo: "Hardware" })
        .returning();
      const [debitLine, creditLine] = await harness.db
        .insert(journalLineTable)
        .values([
          {
            journalEntryId: entry!.id,
            accountId: own.expenseId,
            debit: "40.0000",
          },
          {
            journalEntryId: entry!.id,
            accountId: own.cashId,
            credit: "40.0000",
          },
        ])
        .returning();
      const [item] = await harness.db
        .insert(reconciliationQueueTable)
        .values({ bookId: own.bookId, journalEntryId: entry!.id })
        .returning();
      return { item: item!, debitLine: debitLine!, creditLine: creditLine! };
    };

    const lineAccount = async (id: string) => {
      const [line] = await harness.db
        .select()
        .from(journalLineTable)
        .where(eq(journalLineTable.id, id));
      return line?.accountId;
    };

    test.each([
      "debitAccountId",
      "creditAccountId",
    ] as const)("PATCH refuses another book's %s", async (field) => {
      const { item, debitLine, creditLine } = await makeQueuedEntry();

      const res = await call("PATCH", `/api/reconciliation/${item.id}`, {
        json: {
          status: "adjusted",
          debitAccountId: own.loanAccountId,
          creditAccountId: own.cashId,
          [field]: victim.cashId,
        },
      });

      await expectForeignAccount(res);
      expect(await lineAccount(debitLine.id)).toBe(own.expenseId);
      expect(await lineAccount(creditLine.id)).toBe(own.cashId);
      const [after] = await harness.db
        .select()
        .from(reconciliationQueueTable)
        .where(eq(reconciliationQueueTable.id, item.id));
      expect(after?.status).toBe("pending_review");
    });

    test("PATCH applies a correction within the book", async () => {
      const { item, debitLine, creditLine } = await makeQueuedEntry();

      const res = await call("PATCH", `/api/reconciliation/${item.id}`, {
        json: {
          status: "adjusted",
          debitAccountId: own.loanAccountId,
          creditAccountId: own.cashId,
        },
      });

      expect(res.status).toBe(200);
      expect(await lineAccount(debitLine.id)).toBe(own.loanAccountId);
      expect(await lineAccount(creditLine.id)).toBe(own.cashId);
    });
  });

  describe("opening-balance migration", () => {
    const TB_CSV = `Trial Balance
,Debit,Credit
Cash,"1,000.00",
Mystery Payable,,"600.00"
Leftover Equity,,"400.00"
TOTAL,"1,000.00","1,000.00"
`;

    const upload = (mappings: Record<string, string>) => {
      const form = new FormData();
      form.append("bookId", own.bookId);
      form.append("asOf", "2026-08-31");
      form.append("mappings", JSON.stringify(mappings));
      form.append("file", new File([TB_CSV], "tb.csv", { type: "text/csv" }));
      return call("POST", "/api/migration/opening-balances", { form });
    };

    const ownAccountsNamed = (name: string) =>
      harness.db
        .select()
        .from(accountTable)
        .where(
          and(eq(accountTable.bookId, own.bookId), eq(accountTable.name, name)),
        );

    test("refuses a mapping onto another book's account", async () => {
      const before = (await entriesInOwnBook()).length;

      const res = await upload({ "Mystery Payable": victim.loanAccountId });

      await expectForeignAccount(res);
      expect(await entriesInOwnBook()).toHaveLength(before);
      expect(await ownAccountsNamed("Leftover Equity")).toHaveLength(0);
    });

    test("imports a mapping onto the book's own account", async () => {
      const res = await upload({ "Mystery Payable": own.loanAccountId });

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ imported: 3, created: 1 });
      const lines = await harness.db
        .select()
        .from(journalLineTable)
        .where(eq(journalLineTable.accountId, own.loanAccountId));
      expect(lines.some((line) => line.credit === "600.0000")).toBe(true);
    });
  });
});
