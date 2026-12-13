import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";

import { eq, sql } from "drizzle-orm";

import {
  accountTable,
  bookTable,
  creditMemoLineTable,
  creditMemoTable,
  customerTable,
  inventoryItemTable,
  invoiceTable,
  journalEntryTable,
  journalLineTable,
  taxJurisdictionTable,
} from "lib/db/schema";
import { createTestDb } from "lib/test/realDb";

import type { InsertAccount } from "lib/db/schema";
import type { TestDb } from "lib/test/realDb";

// Credit memos touch the ledger (reverse of an invoice) and the AR subledger,
// so exercise create, post, and apply against real Postgres
let createCreditMemoDraft: typeof import("./createCreditMemoDraft").createCreditMemoDraft;
let postCreditMemo: typeof import("./postCreditMemo").postCreditMemo;
let applyCreditMemo: typeof import("./applyCreditMemo").applyCreditMemo;
let createInvoiceDraft: typeof import("lib/invoicing/createInvoiceDraft").createInvoiceDraft;
let postInvoice: typeof import("lib/invoicing/postInvoice").postInvoice;
let harness: TestDb;

const acct = (
  bookId: string,
  name: string,
  type: "asset" | "liability" | "revenue",
  subType: NonNullable<InsertAccount["subType"]>,
) =>
  harness.db
    .insert(accountTable)
    .values({ bookId, name, type, subType })
    .returning()
    .then((r) => r[0]!);

describe("credit memos", () => {
  beforeAll(async () => {
    harness = await createTestDb();
    mock.module("lib/db/db", () => ({
      dbPool: harness.db,
      pgPool: harness.client,
    }));
    ({ createCreditMemoDraft } = await import("./createCreditMemoDraft"));
    ({ postCreditMemo } = await import("./postCreditMemo"));
    ({ applyCreditMemo } = await import("./applyCreditMemo"));
    ({ createInvoiceDraft } = await import("lib/invoicing/createInvoiceDraft"));
    ({ postInvoice } = await import("lib/invoicing/postInvoice"));
  });

  afterAll(async () => {
    await harness.client.close();
  });

  test("posting reverses an invoice posting (debit income and tax, credit AR)", async () => {
    const { db } = harness;
    const [book] = await db
      .insert(bookTable)
      .values({ organizationId: "org_cm", name: "CM Co", type: "llc" })
      .returning();
    const bookId = book!.id;
    const ar = await acct(bookId, "AR", "asset", "accounts_receivable");
    const income = await acct(bookId, "Sales", "revenue", "sales");
    const payable = await acct(bookId, "Tax", "liability", "other_liability");
    const [jur] = await db
      .insert(taxJurisdictionTable)
      .values({
        bookId,
        name: "State",
        rate: "0.100000",
        filingFrequency: "annually",
        taxPayableAccountId: payable.id,
      })
      .returning();
    const [customer] = await db
      .insert(customerTable)
      .values({ bookId, name: "Buyer" })
      .returning();

    const draft = await createCreditMemoDraft({
      bookId,
      customerId: customer!.id,
      number: "CM-1",
      date: "2026-03-01",
      lines: [
        {
          description: "Returned widget",
          quantity: 1,
          unitPrice: 100,
          incomeAccountId: income.id,
          taxJurisdictionId: jur!.id,
        },
      ],
    });
    expect(draft.subtotal).toBe(100);

    const posted = await postCreditMemo(draft.creditMemoId, bookId);
    expect(posted.total).toBe(110);

    const lines = await db
      .select({
        accountId: journalLineTable.accountId,
        debit: journalLineTable.debit,
        credit: journalLineTable.credit,
      })
      .from(journalLineTable)
      .where(eq(journalLineTable.journalEntryId, posted.journalEntryId));
    const byAccount = (id: string) => lines.find((l) => l.accountId === id);
    // Reverse of an invoice: income and tax are debited, AR is credited
    expect(byAccount(income.id)?.debit).toBe("100.0000");
    expect(byAccount(payable.id)?.debit).toBe("10.0000");
    expect(byAccount(ar.id)?.credit).toBe("110.0000");
  });

  test("applying a credit memo settles an invoice and nets AR to zero", async () => {
    const { db } = harness;
    const [book] = await db
      .insert(bookTable)
      .values({ organizationId: "org_cm2", name: "CM Co 2", type: "llc" })
      .returning();
    const bookId = book!.id;
    const ar = await acct(bookId, "AR", "asset", "accounts_receivable");
    const income = await acct(bookId, "Sales", "revenue", "sales");
    const [customer] = await db
      .insert(customerTable)
      .values({ bookId, name: "Buyer" })
      .returning();

    // An open invoice for 100 (no tax)
    const invDraft = await createInvoiceDraft({
      bookId,
      customerId: customer!.id,
      number: "INV-1",
      issueDate: "2026-03-01",
      dueDate: "2026-04-01",
      lines: [
        {
          description: "Widget",
          quantity: 1,
          unitPrice: 100,
          incomeAccountId: income.id,
        },
      ],
    });
    await postInvoice(invDraft.invoiceId, bookId);

    // A credit memo for 100, posted
    const cmDraft = await createCreditMemoDraft({
      bookId,
      customerId: customer!.id,
      number: "CM-2",
      date: "2026-03-05",
      lines: [
        {
          description: "Credit",
          quantity: 1,
          unitPrice: 100,
          incomeAccountId: income.id,
        },
      ],
    });
    await postCreditMemo(cmDraft.creditMemoId, bookId);

    const applied = await applyCreditMemo({
      creditMemoId: cmDraft.creditMemoId,
      invoiceId: invDraft.invoiceId,
      bookId,
      amount: 100,
      date: "2026-03-06",
    });
    expect(applied.invoiceStatus).toBe("paid");
    expect(applied.creditMemoStatus).toBe("applied");

    const [inv] = await db
      .select()
      .from(invoiceTable)
      .where(eq(invoiceTable.id, invDraft.invoiceId));
    expect(inv?.amountPaid).toBe("100.0000");
    const [cm] = await db
      .select()
      .from(creditMemoTable)
      .where(eq(creditMemoTable.id, cmDraft.creditMemoId));
    expect(cm?.amountApplied).toBe("100.0000");

    // The invoice debited AR 100 and the memo credited AR 100, so the account nets to 0
    const [arBalance] = await db
      .select({
        net: sql<string>`coalesce(sum(${journalLineTable.debit}) - sum(${journalLineTable.credit}), 0)`,
      })
      .from(journalLineTable)
      .where(eq(journalLineTable.accountId, ar.id));
    expect(Number(arBalance?.net)).toBe(0);
  });

  // A caller authorized for one book must not be able to point a credit memo at
  // another book's customer, income account, tax jurisdiction or item, and a
  // draft stored before those checks existed must not post across books
  describe("cross-book references", () => {
    const seedBook = async (org: string) => {
      const { db } = harness;
      const [book] = await db
        .insert(bookTable)
        .values({ organizationId: org, name: "CM XB", type: "llc" })
        .returning();
      const bookId = book!.id;
      await acct(bookId, "AR", "asset", "accounts_receivable");
      const income = await acct(bookId, "Sales", "revenue", "sales");
      const payable = await acct(bookId, "Tax", "liability", "other_liability");
      const [jur] = await db
        .insert(taxJurisdictionTable)
        .values({
          bookId,
          name: "State",
          rate: "0.100000",
          filingFrequency: "annually",
          taxPayableAccountId: payable.id,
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
          incomeAccountId: income.id,
        })
        .returning();
      return {
        bookId,
        incomeId: income.id,
        payableId: payable.id,
        jurId: jur!.id,
        customerId: customer!.id,
        itemId: item!.id,
      };
    };

    type Book = Awaited<ReturnType<typeof seedBook>>;

    const draft = (
      own: Book,
      overrides: {
        customerId?: string;
        incomeAccountId?: string;
        taxJurisdictionId?: string;
        inventoryItemId?: string;
      } = {},
    ) =>
      createCreditMemoDraft({
        bookId: own.bookId,
        customerId: overrides.customerId ?? own.customerId,
        number: "CM-X",
        date: "2026-03-05",
        lines: [
          {
            description: "Refund",
            quantity: 1,
            unitPrice: 100,
            incomeAccountId: overrides.incomeAccountId ?? own.incomeId,
            taxJurisdictionId: overrides.taxJurisdictionId,
            inventoryItemId: overrides.inventoryItemId,
          },
        ],
      });

    const memosIn = (bookId: string) =>
      harness.db
        .select()
        .from(creditMemoTable)
        .where(eq(creditMemoTable.bookId, bookId));

    test("refuses another book's customer", async () => {
      const own = await seedBook("org_cm_xb_cust");
      const other = await seedBook("org_cm_xb_cust_other");

      await expect(
        draft(own, { customerId: other.customerId }),
      ).rejects.toThrow("Customer not found in this book");
      expect(await memosIn(own.bookId)).toHaveLength(0);
    });

    test("refuses another book's income account", async () => {
      const own = await seedBook("org_cm_xb_acct");
      const other = await seedBook("org_cm_xb_acct_other");

      await expect(
        draft(own, { incomeAccountId: other.incomeId }),
      ).rejects.toThrow("Account not found in this book");
      expect(await memosIn(own.bookId)).toHaveLength(0);
    });

    test("refuses another book's tax jurisdiction", async () => {
      const own = await seedBook("org_cm_xb_tax");
      const other = await seedBook("org_cm_xb_tax_other");

      await expect(
        draft(own, { taxJurisdictionId: other.jurId }),
      ).rejects.toThrow("Tax jurisdiction not found in this book");
      expect(await memosIn(own.bookId)).toHaveLength(0);
    });

    test("refuses another book's inventory item", async () => {
      const own = await seedBook("org_cm_xb_item");
      const other = await seedBook("org_cm_xb_item_other");

      await expect(
        draft(own, { inventoryItemId: other.itemId }),
      ).rejects.toThrow("Inventory item not found in this book");
      expect(await memosIn(own.bookId)).toHaveLength(0);
    });

    test("accepts references from the memo's own book", async () => {
      const own = await seedBook("org_cm_xb_ok");

      const result = await draft(own, {
        taxJurisdictionId: own.jurId,
        inventoryItemId: own.itemId,
      });
      expect(result.lineCount).toBe(1);
    });

    // Rows written straight to the table stand in for a draft stored before
    // the draft-time checks existed
    const storeDraft = async (
      own: Book,
      line: { incomeAccountId: string; taxJurisdictionId?: string },
    ) => {
      const [memo] = await harness.db
        .insert(creditMemoTable)
        .values({
          bookId: own.bookId,
          customerId: own.customerId,
          number: "CM-OLD",
          status: "draft",
          date: "2026-03-05",
        })
        .returning();
      await harness.db.insert(creditMemoLineTable).values({
        creditMemoId: memo!.id,
        description: "Refund",
        quantity: "1.0000",
        unitPrice: "100.0000",
        amount: "100.0000",
        ...line,
      });
      return memo!.id;
    };

    const expectNothingPosted = async (bookId: string, memoId: string) => {
      const [memo] = await harness.db
        .select()
        .from(creditMemoTable)
        .where(eq(creditMemoTable.id, memoId));
      expect(memo?.status).toBe("draft");
      expect(memo?.journalEntryId).toBeNull();
      const entries = await harness.db
        .select()
        .from(journalEntryTable)
        .where(eq(journalEntryTable.bookId, bookId));
      expect(entries).toHaveLength(0);
    };

    test("posting refuses a stored draft debiting another book's income account", async () => {
      const own = await seedBook("org_cm_xb_post_acct");
      const other = await seedBook("org_cm_xb_post_acct_other");
      const memoId = await storeDraft(own, { incomeAccountId: other.incomeId });

      await expect(postCreditMemo(memoId, own.bookId)).rejects.toThrow(
        "Account on this credit memo is not in this book",
      );
      await expectNothingPosted(own.bookId, memoId);
    });

    test("posting refuses a stored draft taxed by another book's jurisdiction", async () => {
      const own = await seedBook("org_cm_xb_post_tax");
      const other = await seedBook("org_cm_xb_post_tax_other");
      const memoId = await storeDraft(own, {
        incomeAccountId: own.incomeId,
        taxJurisdictionId: other.jurId,
      });

      await expect(postCreditMemo(memoId, own.bookId)).rejects.toThrow(
        "Tax jurisdiction on this credit memo is not in this book",
      );
      await expectNothingPosted(own.bookId, memoId);
      const otherLines = await harness.db
        .select()
        .from(journalLineTable)
        .where(eq(journalLineTable.accountId, other.payableId));
      expect(otherLines).toHaveLength(0);
    });

    test("posting still works for a stored draft whose references are in the book", async () => {
      const own = await seedBook("org_cm_xb_post_ok");
      const memoId = await storeDraft(own, {
        incomeAccountId: own.incomeId,
        taxJurisdictionId: own.jurId,
      });

      const result = await postCreditMemo(memoId, own.bookId);
      expect(result.alreadyPosted).toBe(false);
      expect(result.total).toBeCloseTo(110, 4);
    });
  });
});
