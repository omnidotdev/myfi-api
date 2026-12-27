import { and, asc, eq } from "drizzle-orm";

import { isPeriodLocked } from "lib/accounting/periodLock";
import { assertBookRefs } from "lib/books/bookReferences";
import { dbPool } from "lib/db/db";
import {
  accountTable,
  billLineTable,
  billTable,
  journalEntryTable,
  journalLineTable,
  taxJurisdictionTable,
} from "lib/db/schema";
import {
  applyLineDiscount,
  computeInvoiceTotals,
  computeLineAmount,
  computeLineTax,
  fromUnits,
  toUnits,
} from "lib/invoicing/invoicePosting";
import namedError from "lib/logging/namedError";
import { buildBillPostings } from "./billPosting";

import type { InferInsertModel } from "drizzle-orm";
import type { PricedBillLine } from "./billPosting";

/** Journal-entry source marking a posted vendor bill */
const BILL_SOURCE = "bill";

interface PostBillResult {
  billId: string;
  journalEntryId: string;
  total: number;
  alreadyPosted: boolean;
}

/**
 * Post a draft bill to the ledger: credit the book's Accounts Payable for the
 * total and debit each line's expense account and each taxed line's jurisdiction
 * payable account (input tax). Mirror of postInvoice. Sets vendorId on the
 * journal entry so AP aging groups by vendor. Idempotent
 */
export const postBill = async (
  billId: string,
  bookId: string,
): Promise<PostBillResult> => {
  const [bill] = await dbPool
    .select()
    .from(billTable)
    .where(eq(billTable.id, billId));

  if (!bill) {
    throw new Error("Bill not found");
  }
  // Generic ownership guard (IDOR)
  if (bill.bookId !== bookId) {
    throw new Error("Bill not found");
  }

  if (bill.status !== "draft") {
    if (!bill.journalEntryId) {
      throw new Error("Bill is not draft but has no journal entry");
    }
    return {
      billId,
      journalEntryId: bill.journalEntryId,
      total: Number(bill.total),
      alreadyPosted: true,
    };
  }

  // Posting writes an AP/expense entry dated at the bill date, so refuse a
  // closed period just like manual journal entries
  if (await isPeriodLocked(bookId, bill.billDate)) {
    throw namedError("PeriodClosed", "Cannot post a bill into a closed period");
  }

  const lineRows = await dbPool
    .select({
      quantity: billLineTable.quantity,
      unitPrice: billLineTable.unitPrice,
      expenseAccountId: billLineTable.expenseAccountId,
      taxJurisdictionId: billLineTable.taxJurisdictionId,
      discountPercent: billLineTable.discountPercent,
      taxRate: taxJurisdictionTable.rate,
      taxPayableAccountId: taxJurisdictionTable.taxPayableAccountId,
    })
    .from(billLineTable)
    .leftJoin(
      taxJurisdictionTable,
      and(
        eq(billLineTable.taxJurisdictionId, taxJurisdictionTable.id),
        eq(taxJurisdictionTable.bookId, bill.bookId),
      ),
    )
    .where(eq(billLineTable.billId, billId));

  if (lineRows.length === 0) {
    throw new Error("Bill has no lines to post");
  }

  // A draft stored before draft creation checked references could still point
  // at another book's vendor, expense account or jurisdiction, so re-check
  // before anything is posted
  await assertBookRefs(bill.bookId, {
    vendor: [bill.vendorId],
    account: lineRows.map((row) => row.expenseAccountId),
    taxJurisdiction: lineRows.map((row) => row.taxJurisdictionId),
  });

  const [apAccount] = await dbPool
    .select({ id: accountTable.id })
    .from(accountTable)
    .where(
      and(
        eq(accountTable.bookId, bill.bookId),
        eq(accountTable.subType, "accounts_payable"),
        eq(accountTable.isActive, true),
      ),
    )
    // Deterministic pick so posting and payment resolve the same AP account
    // if a book ever has more than one active one
    .orderBy(asc(accountTable.createdAt))
    .limit(1);

  if (!apAccount) {
    throw new Error("No active Accounts Payable account exists for this book");
  }

  const priced: PricedBillLine[] = lineRows.map((row) => {
    const amount = applyLineDiscount(
      computeLineAmount(Number(row.quantity), Number(row.unitPrice)),
      row.discountPercent === null ? null : Number(row.discountPercent),
    );
    const rate = row.taxRate === null ? 0 : Number(row.taxRate);
    const taxAmount = rate > 0 ? computeLineTax(amount, rate) : 0;
    return {
      amount,
      taxAmount,
      expenseAccountId: row.expenseAccountId,
      taxPayableAccountId: row.taxPayableAccountId,
    };
  });

  const totals = computeInvoiceTotals(
    priced.map((p) => ({
      amount: p.amount,
      taxAmount: p.taxAmount,
      incomeAccountId: p.expenseAccountId,
    })),
  );
  const postings = buildBillPostings({
    apAccountId: apAccount.id,
    lines: priced,
  });

  return dbPool.transaction(async (tx) => {
    const [entryRow] = await tx
      .insert(journalEntryTable)
      .values({
        bookId: bill.bookId,
        date: bill.billDate,
        memo: `Bill ${bill.number}`,
        source: BILL_SOURCE,
        sourceReferenceId: billId,
        vendorId: bill.vendorId,
      } satisfies InferInsertModel<typeof journalEntryTable>)
      .returning();

    if (!entryRow) {
      throw new Error("Failed to write the bill journal entry");
    }

    // Convert the expense/AP postings from the bill currency to the book's home
    // currency at the bill rate. Each expense debit is rounded to home currency
    // and the single AP credit is set to their sum, so the entry balances
    // exactly. Rate 1 (a home-currency bill) leaves every amount unchanged
    const rate = Number(bill.exchangeRate) || 1;
    let apHomeUnits = 0;
    for (const posting of postings) {
      if (posting.debit <= 0) continue;
      const homeUnits = Math.round(toUnits(posting.debit) * rate);
      apHomeUnits += homeUnits;
      await tx.insert(journalLineTable).values({
        journalEntryId: entryRow.id,
        accountId: posting.accountId,
        debit: fromUnits(homeUnits).toFixed(4),
        credit: "0.0000",
      } satisfies InferInsertModel<typeof journalLineTable>);
    }
    const apPosting = postings.find((p) => p.credit > 0);
    if (apPosting) {
      await tx.insert(journalLineTable).values({
        journalEntryId: entryRow.id,
        accountId: apPosting.accountId,
        debit: "0.0000",
        credit: fromUnits(apHomeUnits).toFixed(4),
      } satisfies InferInsertModel<typeof journalLineTable>);
    }

    await tx
      .update(billTable)
      .set({
        status: "open",
        subtotal: totals.subtotal.toFixed(4),
        taxAmount: totals.taxAmount.toFixed(4),
        total: totals.total.toFixed(4),
        journalEntryId: entryRow.id,
        updatedAt: new Date().toISOString(),
      })
      .where(eq(billTable.id, billId));

    return {
      billId,
      journalEntryId: entryRow.id,
      total: totals.total,
      alreadyPosted: false,
    };
  });
};
