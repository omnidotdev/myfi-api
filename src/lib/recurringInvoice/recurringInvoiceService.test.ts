import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";

import { eq } from "drizzle-orm";

import {
  accountTable,
  bookTable,
  customerTable,
  recurringInvoiceLineTable,
  recurringInvoiceTable,
  taxJurisdictionTable,
} from "lib/db/schema";
import { createTestDb } from "lib/test/realDb";

import type { TestDb } from "lib/test/realDb";

// A recurring template generates invoices on a schedule, so a template that
// points at another book's customer, income account or tax jurisdiction would
// keep producing cross-book drafts. Run against real Postgres so the same-book
// lookups are genuine
let createRecurringInvoice: typeof import("./recurringInvoiceService").createRecurringInvoice;
let updateRecurringInvoice: typeof import("./recurringInvoiceService").updateRecurringInvoice;
let harness: TestDb;

const seedBook = async (organizationId: string) => {
  const { db } = harness;
  const [book] = await db
    .insert(bookTable)
    .values({ organizationId, name: "Retainer Co", type: "llc" })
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
    .values({ bookId, name: "Retainer client" })
    .returning();
  return {
    bookId,
    salesId: sales!.id,
    jurId: jur!.id,
    customerId: customer!.id,
  };
};

type Book = Awaited<ReturnType<typeof seedBook>>;

const line = (incomeAccountId: string, taxJurisdictionId?: string) => ({
  description: "Monthly retainer",
  quantity: 1,
  unitPrice: 1000,
  incomeAccountId,
  taxJurisdictionId,
});

const create = (
  own: Book,
  overrides: {
    customerId?: string;
    incomeAccountId?: string;
    taxJurisdictionId?: string;
  } = {},
) =>
  createRecurringInvoice({
    bookId: own.bookId,
    customerId: overrides.customerId ?? own.customerId,
    frequency: "monthly",
    nextRunDate: "2026-09-01",
    lines: [
      line(
        overrides.incomeAccountId ?? own.salesId,
        overrides.taxJurisdictionId,
      ),
    ],
  });

const templatesIn = (bookId: string) =>
  harness.db
    .select()
    .from(recurringInvoiceTable)
    .where(eq(recurringInvoiceTable.bookId, bookId));

const linesOf = (templateId: string) =>
  harness.db
    .select()
    .from(recurringInvoiceLineTable)
    .where(eq(recurringInvoiceLineTable.recurringInvoiceId, templateId));

describe("recurringInvoiceService cross-book references", () => {
  beforeAll(async () => {
    harness = await createTestDb();
    mock.module("lib/db/db", () => ({
      dbPool: harness.db,
      pgPool: harness.client,
    }));
    ({ createRecurringInvoice, updateRecurringInvoice } = await import(
      "./recurringInvoiceService"
    ));
  });

  afterAll(async () => {
    await harness.client.close();
  });

  describe("create", () => {
    test("refuses another book's customer", async () => {
      const own = await seedBook("org_ri_xb_cust");
      const other = await seedBook("org_ri_xb_cust_other");

      await expect(
        create(own, { customerId: other.customerId }),
      ).rejects.toThrow("Customer not found in this book");
      expect(await templatesIn(own.bookId)).toHaveLength(0);
    });

    test("refuses another book's income account", async () => {
      const own = await seedBook("org_ri_xb_acct");
      const other = await seedBook("org_ri_xb_acct_other");

      await expect(
        create(own, { incomeAccountId: other.salesId }),
      ).rejects.toThrow("Account not found in this book");
      expect(await templatesIn(own.bookId)).toHaveLength(0);
    });

    test("refuses another book's tax jurisdiction", async () => {
      const own = await seedBook("org_ri_xb_tax");
      const other = await seedBook("org_ri_xb_tax_other");

      await expect(
        create(own, { taxJurisdictionId: other.jurId }),
      ).rejects.toThrow("Tax jurisdiction not found in this book");
      expect(await templatesIn(own.bookId)).toHaveLength(0);
    });

    test("accepts references from the template's own book", async () => {
      const own = await seedBook("org_ri_xb_ok");

      const { lines } = await create(own, { taxJurisdictionId: own.jurId });
      expect(lines).toHaveLength(1);
    });
  });

  describe("update", () => {
    test("refuses replacement lines naming another book's account or jurisdiction", async () => {
      const own = await seedBook("org_ri_xb_upd");
      const other = await seedBook("org_ri_xb_upd_other");
      const { template } = await create(own);

      await expect(
        updateRecurringInvoice(template.id, own.bookId, {
          memo: "changed",
          lines: [line(other.salesId)],
        }),
      ).rejects.toThrow("Account not found in this book");
      await expect(
        updateRecurringInvoice(template.id, own.bookId, {
          memo: "changed",
          lines: [line(own.salesId, other.jurId)],
        }),
      ).rejects.toThrow("Tax jurisdiction not found in this book");

      // Neither the template nor its lines changed
      const [after] = await templatesIn(own.bookId);
      expect(after?.memo).toBeNull();
      const lines = await linesOf(template.id);
      expect(lines).toHaveLength(1);
      expect(lines[0]?.incomeAccountId).toBe(own.salesId);
      expect(lines[0]?.taxJurisdictionId).toBeNull();
    });

    test("accepts replacement lines from the template's own book", async () => {
      const own = await seedBook("org_ri_xb_upd_ok");
      const { template } = await create(own);

      const updated = await updateRecurringInvoice(template.id, own.bookId, {
        lines: [line(own.salesId, own.jurId)],
      });
      expect(updated?.lines).toHaveLength(1);
      expect(updated?.lines[0]?.taxJurisdictionId).toBe(own.jurId);
    });
  });
});
