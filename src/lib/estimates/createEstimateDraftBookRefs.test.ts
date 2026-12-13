import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";

import { eq } from "drizzle-orm";

import {
  accountTable,
  bookTable,
  customerTable,
  estimateTable,
  taxJurisdictionTable,
} from "lib/db/schema";
import { createTestDb } from "lib/test/realDb";

import type { TestDb } from "lib/test/realDb";

// A caller authorized for one book must not be able to point an estimate at
// another book's customer, income account or tax jurisdiction: converting it
// later would carry those references onto an invoice. Run against real Postgres
// so the same-book lookups are genuine
let createEstimateDraft: typeof import("./createEstimateDraft").createEstimateDraft;
let harness: TestDb;

const seedBook = async (organizationId: string) => {
  const { db } = harness;
  const [book] = await db
    .insert(bookTable)
    .values({ organizationId, name: "Quote Co", type: "llc" })
    .returning();
  const bookId = book!.id;
  const [sales] = await db
    .insert(accountTable)
    .values({ bookId, name: "Sales", type: "revenue", subType: "sales" })
    .returning();
  const [payable] = await db
    .insert(accountTable)
    .values({
      bookId,
      name: "Tax Payable",
      type: "liability",
      subType: "other_liability",
    })
    .returning();
  const [jur] = await db
    .insert(taxJurisdictionTable)
    .values({
      bookId,
      name: "State",
      rate: "0.080000",
      filingFrequency: "monthly",
      taxPayableAccountId: payable!.id,
    })
    .returning();
  const [customer] = await db
    .insert(customerTable)
    .values({ bookId, name: "Prospect" })
    .returning();
  return {
    bookId,
    salesId: sales!.id,
    jurId: jur!.id,
    customerId: customer!.id,
  };
};

type Book = Awaited<ReturnType<typeof seedBook>>;

const draft = (
  own: Book,
  overrides: {
    customerId?: string;
    incomeAccountId?: string;
    taxJurisdictionId?: string;
  } = {},
) =>
  createEstimateDraft({
    bookId: own.bookId,
    customerId: overrides.customerId ?? own.customerId,
    number: "Q-X",
    estimateDate: "2026-09-01",
    lines: [
      {
        description: "Phase 1",
        quantity: 1,
        unitPrice: 500,
        incomeAccountId: overrides.incomeAccountId ?? own.salesId,
        taxJurisdictionId: overrides.taxJurisdictionId,
      },
    ],
  });

const estimatesIn = (bookId: string) =>
  harness.db
    .select()
    .from(estimateTable)
    .where(eq(estimateTable.bookId, bookId));

describe("createEstimateDraft cross-book references", () => {
  beforeAll(async () => {
    harness = await createTestDb();
    mock.module("lib/db/db", () => ({
      dbPool: harness.db,
      pgPool: harness.client,
    }));
    ({ createEstimateDraft } = await import("./createEstimateDraft"));
  });

  afterAll(async () => {
    await harness.client.close();
  });

  test("refuses another book's customer", async () => {
    const own = await seedBook("org_est_xb_cust");
    const other = await seedBook("org_est_xb_cust_other");

    await expect(draft(own, { customerId: other.customerId })).rejects.toThrow(
      "Customer not found in this book",
    );
    expect(await estimatesIn(own.bookId)).toHaveLength(0);
  });

  test("refuses another book's income account", async () => {
    const own = await seedBook("org_est_xb_acct");
    const other = await seedBook("org_est_xb_acct_other");

    await expect(
      draft(own, { incomeAccountId: other.salesId }),
    ).rejects.toThrow("Account not found in this book");
    expect(await estimatesIn(own.bookId)).toHaveLength(0);
  });

  test("refuses another book's tax jurisdiction", async () => {
    const own = await seedBook("org_est_xb_tax");
    const other = await seedBook("org_est_xb_tax_other");

    await expect(
      draft(own, { taxJurisdictionId: other.jurId }),
    ).rejects.toThrow("Tax jurisdiction not found in this book");
    expect(await estimatesIn(own.bookId)).toHaveLength(0);
  });

  test("accepts references from the estimate's own book", async () => {
    const own = await seedBook("org_est_xb_ok");

    const result = await draft(own, { taxJurisdictionId: own.jurId });
    expect(result.lineCount).toBe(1);
    expect(await estimatesIn(own.bookId)).toHaveLength(1);
  });
});
