import { assertBookRefs } from "lib/books/bookReferences";
import { dbPool } from "lib/db/db";
import { billLineTable, billTable } from "lib/db/schema";
import {
  applyLineDiscount,
  computeLineAmount,
  fromUnits,
  toUnits,
} from "lib/invoicing/invoicePosting";

import type { InferInsertModel } from "drizzle-orm";

interface DraftBillLineInput {
  description: string;
  quantity: number;
  unitPrice: number;
  expenseAccountId: string;
  taxJurisdictionId?: string | null;
  /** optional line discount as a fraction (0.1 = 10% off), applied before tax */
  discountPercent?: number | null;
}

interface CreateBillDraftOptions {
  bookId: string;
  vendorId: string;
  number: string;
  billDate: string;
  dueDate: string;
  memo?: string | null;
  /** Bill currency; defaults to the book's home currency (USD) */
  currency?: string | null;
  /** Home-currency units per one unit of `currency` at the bill date; 1 for home */
  exchangeRate?: number | null;
  lines: DraftBillLineInput[];
}

interface CreateBillDraftResult {
  billId: string;
  number: string;
  subtotal: number;
  lineCount: number;
}

/**
 * Create a draft bill with its line items. Records the pre-tax subtotal; tax and
 * the final total are computed when the bill is posted. Mirror of
 * createInvoiceDraft
 */
export const createBillDraft = async (
  opts: CreateBillDraftOptions,
): Promise<CreateBillDraftResult> => {
  const {
    bookId,
    vendorId,
    number,
    billDate,
    dueDate,
    memo,
    currency,
    exchangeRate,
    lines,
  } = opts;

  if (lines.length === 0) {
    throw new Error("A bill needs at least one line");
  }

  // Every referenced row must belong to the bill's own book
  await assertBookRefs(bookId, {
    vendor: [vendorId],
    account: lines.map((line) => line.expenseAccountId),
    taxJurisdiction: lines.map((line) => line.taxJurisdictionId),
  });

  const priced = lines.map((line, index) => ({
    ...line,
    amount: applyLineDiscount(
      computeLineAmount(line.quantity, line.unitPrice),
      line.discountPercent,
    ),
    sortOrder: index,
  }));

  let subtotalUnits = 0;
  for (const line of priced) subtotalUnits += toUnits(line.amount);
  const subtotal = fromUnits(subtotalUnits);

  return dbPool.transaction(async (tx) => {
    const [billRow] = await tx
      .insert(billTable)
      .values({
        bookId,
        vendorId,
        number,
        status: "draft",
        billDate,
        dueDate,
        subtotal: subtotal.toFixed(4),
        taxAmount: "0.0000",
        total: subtotal.toFixed(4),
        memo: memo ?? null,
        ...(currency ? { currency } : {}),
        ...(exchangeRate != null
          ? { exchangeRate: exchangeRate.toFixed(8) }
          : {}),
      } satisfies InferInsertModel<typeof billTable>)
      .returning();
    if (!billRow) {
      throw new Error("Failed to create the bill");
    }

    for (const line of priced) {
      await tx.insert(billLineTable).values({
        billId: billRow.id,
        description: line.description,
        quantity: line.quantity.toFixed(4),
        unitPrice: line.unitPrice.toFixed(4),
        amount: line.amount.toFixed(4),
        discountPercent:
          line.discountPercent != null ? line.discountPercent.toFixed(6) : null,
        expenseAccountId: line.expenseAccountId,
        taxJurisdictionId: line.taxJurisdictionId ?? null,
        sortOrder: line.sortOrder,
      } satisfies InferInsertModel<typeof billLineTable>);
    }

    return { billId: billRow.id, number, subtotal, lineCount: priced.length };
  });
};
