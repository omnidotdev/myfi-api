/**
 * MyFi's part of a person's "Download your data" archive, which Gatekeeper
 * assembles in the background and fetches from MyFi
 * (`GET /account-export/:userId`, accountExportRoutes.ts).
 *
 * The document is written piece by piece: every table is read a page at a time
 * by primary key and each page is serialized as it arrives, so a book with
 * years of transactions never has to sit in memory as one object.
 *
 * Every column of every book-scoped table is exported except credentials and
 * private storage paths (see `omit` below and `isSecretColumn`). Tax ids MyFi
 * encrypts at rest (a book's EIN, a vendor's TIN) are the holder's own records,
 * so they are decrypted the way the app does for the book's owner. Money is
 * exported exactly as stored (decimal strings), in the book's `currency` unless
 * a document carries its own `currency`
 */

import { and, asc, eq, getTableColumns, gt, inArray } from "drizzle-orm";

import { dbPool } from "lib/db/db";
import {
  accountMappingTable,
  accountTable,
  accountingPeriodTable,
  amortizationEntryTable,
  attachmentTable,
  bankDepositTable,
  billLineTable,
  billPaymentTable,
  billTable,
  bookAccessTable,
  bookTable,
  budgetTable,
  bundleComponentTable,
  categorizationRuleSplitTable,
  categorizationRuleTable,
  connectedAccountTable,
  creditMemoApplicationTable,
  creditMemoLineTable,
  creditMemoTable,
  cryptoAssetTable,
  cryptoLotTable,
  customFieldDefinitionTable,
  customFieldValueTable,
  customerTable,
  documentTable,
  estimateLineTable,
  estimateTable,
  fixedAssetTable,
  formTemplateTable,
  importProfileTable,
  inventoryItemTable,
  inventoryTransactionTable,
  invoiceLineTable,
  invoicePaymentTable,
  invoiceTable,
  itemBundleTable,
  journalEntryTable,
  journalLineProjectTable,
  journalLineTable,
  journalLineTagTable,
  journalLineTrackingCategoryTable,
  loanTable,
  mileageLogTable,
  netWorthSnapshotTable,
  payrollConnectionTable,
  priceLevelTable,
  projectTable,
  purchaseOrderLineTable,
  purchaseOrderTable,
  rdExpenseTable,
  reconciliationQueueTable,
  reconciliationStatementTable,
  recurringInvoiceLineTable,
  recurringInvoiceTable,
  recurringTransactionTable,
  savedReportTable,
  savingsGoalTable,
  tagGroupTable,
  tagTable,
  taxJurisdictionTable,
  timeEntryTable,
  trackingCategoryTable,
  vehicleTable,
  vendorCreditApplicationTable,
  vendorCreditLineTable,
  vendorCreditTable,
  vendorTable,
} from "lib/db/schema";
import { decryptToken } from "lib/encryption/tokenEncryption";

import type { SQL } from "drizzle-orm";
import type { PgColumn, PgTable } from "drizzle-orm/pg-core";

/** Rows read per query */
export const EXPORT_PAGE_SIZE = 1000;

type Db = typeof dbPool;

type Row = Record<string, unknown>;

/** A table read a page at a time, ordered by its `id` primary key */
type PagedTable = PgTable & { id: PgColumn };

/** One book-scoped table as it appears on an exported book */
interface BookCollection {
  /** Key on the exported book */
  key: string;
  table: PagedTable;
  /** Filter selecting the rows of this table that belong to the book */
  inBook: (bookId: string, db: Db) => SQL;
  /** Columns never exported: credentials and private storage paths */
  omit?: readonly string[];
  /** Columns encrypted at rest, decrypted for the holder */
  decrypt?: readonly string[];
}

/**
 * Safety net for columns added later: anything named like a credential or a
 * private storage path is left out even if no collection lists it in `omit`
 */
const SECRET_COLUMN_RE =
  /(token|secret|password|cursor|storagekey|apikey|privatekey)$/i;

const isSecretColumn = (name: string): boolean => SECRET_COLUMN_RE.test(name);

/** Rows whose `bookId` column is the book */
const byBook =
  (bookId: PgColumn) =>
  (id: string): SQL =>
    eq(bookId, id);

/** Rows whose parent (a table with a `bookId`) belongs to the book */
const viaParent =
  (foreignKey: PgColumn, parentId: PgColumn, parentBookId: PgColumn) =>
  (id: string, db: Db): SQL =>
    inArray(
      foreignKey,
      db
        .select({ id: parentId })
        .from(parentId.table)
        .where(eq(parentBookId, id)),
    );

/** Rows hanging off a journal line of one of the book's journal entries */
const viaJournalLine =
  (journalLineId: PgColumn) =>
  (id: string, db: Db): SQL =>
    inArray(
      journalLineId,
      db
        .select({ id: journalLineTable.id })
        .from(journalLineTable)
        .innerJoin(
          journalEntryTable,
          eq(journalLineTable.journalEntryId, journalEntryTable.id),
        )
        .where(eq(journalEntryTable.bookId, id)),
    );

/**
 * Every table a book owns, in the order it is written on the exported book.
 * The book itself and its members (`book_access`) are written separately. A
 * test asserts that every table in the schema is listed here, so a new table
 * cannot silently drop out of the export
 */
export const BOOK_COLLECTIONS: readonly BookCollection[] = [
  // Chart of accounts and the general ledger
  {
    key: "accounts",
    table: accountTable,
    inBook: byBook(accountTable.bookId),
  },
  {
    key: "journalEntries",
    table: journalEntryTable,
    inBook: byBook(journalEntryTable.bookId),
  },
  {
    key: "journalLines",
    table: journalLineTable,
    inBook: viaParent(
      journalLineTable.journalEntryId,
      journalEntryTable.id,
      journalEntryTable.bookId,
    ),
  },
  {
    key: "journalLineTags",
    table: journalLineTagTable,
    inBook: viaJournalLine(journalLineTagTable.journalLineId),
  },
  {
    key: "journalLineProjects",
    table: journalLineProjectTable,
    inBook: viaJournalLine(journalLineProjectTable.journalLineId),
  },
  {
    key: "journalLineTrackingCategories",
    table: journalLineTrackingCategoryTable,
    inBook: viaJournalLine(journalLineTrackingCategoryTable.journalLineId),
  },
  {
    key: "accountingPeriods",
    table: accountingPeriodTable,
    inBook: byBook(accountingPeriodTable.bookId),
  },
  {
    key: "accountMappings",
    table: accountMappingTable,
    inBook: byBook(accountMappingTable.bookId),
  },
  // Sales
  {
    key: "customers",
    table: customerTable,
    inBook: byBook(customerTable.bookId),
  },
  {
    key: "priceLevels",
    table: priceLevelTable,
    inBook: byBook(priceLevelTable.bookId),
  },
  {
    key: "invoices",
    table: invoiceTable,
    inBook: byBook(invoiceTable.bookId),
  },
  {
    key: "invoiceLines",
    table: invoiceLineTable,
    inBook: viaParent(
      invoiceLineTable.invoiceId,
      invoiceTable.id,
      invoiceTable.bookId,
    ),
  },
  {
    key: "invoicePayments",
    table: invoicePaymentTable,
    inBook: byBook(invoicePaymentTable.bookId),
  },
  {
    key: "recurringInvoices",
    table: recurringInvoiceTable,
    inBook: byBook(recurringInvoiceTable.bookId),
  },
  {
    key: "recurringInvoiceLines",
    table: recurringInvoiceLineTable,
    inBook: viaParent(
      recurringInvoiceLineTable.recurringInvoiceId,
      recurringInvoiceTable.id,
      recurringInvoiceTable.bookId,
    ),
  },
  {
    key: "estimates",
    table: estimateTable,
    inBook: byBook(estimateTable.bookId),
  },
  {
    key: "estimateLines",
    table: estimateLineTable,
    inBook: viaParent(
      estimateLineTable.estimateId,
      estimateTable.id,
      estimateTable.bookId,
    ),
  },
  {
    key: "creditMemos",
    table: creditMemoTable,
    inBook: byBook(creditMemoTable.bookId),
  },
  {
    key: "creditMemoLines",
    table: creditMemoLineTable,
    inBook: viaParent(
      creditMemoLineTable.creditMemoId,
      creditMemoTable.id,
      creditMemoTable.bookId,
    ),
  },
  {
    key: "creditMemoApplications",
    table: creditMemoApplicationTable,
    inBook: byBook(creditMemoApplicationTable.bookId),
  },
  {
    key: "bankDeposits",
    table: bankDepositTable,
    inBook: byBook(bankDepositTable.bookId),
  },
  {
    key: "timeEntries",
    table: timeEntryTable,
    inBook: byBook(timeEntryTable.bookId),
  },
  // Purchases
  {
    key: "vendors",
    table: vendorTable,
    inBook: byBook(vendorTable.bookId),
    // The vendor's taxpayer id, recorded by the holder for 1099 filing
    decrypt: ["taxId"],
  },
  {
    key: "bills",
    table: billTable,
    inBook: byBook(billTable.bookId),
  },
  {
    key: "billLines",
    table: billLineTable,
    inBook: viaParent(billLineTable.billId, billTable.id, billTable.bookId),
  },
  {
    key: "billPayments",
    table: billPaymentTable,
    inBook: byBook(billPaymentTable.bookId),
  },
  {
    key: "purchaseOrders",
    table: purchaseOrderTable,
    inBook: byBook(purchaseOrderTable.bookId),
  },
  {
    key: "purchaseOrderLines",
    table: purchaseOrderLineTable,
    inBook: viaParent(
      purchaseOrderLineTable.purchaseOrderId,
      purchaseOrderTable.id,
      purchaseOrderTable.bookId,
    ),
  },
  {
    key: "vendorCredits",
    table: vendorCreditTable,
    inBook: byBook(vendorCreditTable.bookId),
  },
  {
    key: "vendorCreditLines",
    table: vendorCreditLineTable,
    inBook: viaParent(
      vendorCreditLineTable.vendorCreditId,
      vendorCreditTable.id,
      vendorCreditTable.bookId,
    ),
  },
  {
    key: "vendorCreditApplications",
    table: vendorCreditApplicationTable,
    inBook: byBook(vendorCreditApplicationTable.bookId),
  },
  // Inventory
  {
    key: "inventoryItems",
    table: inventoryItemTable,
    inBook: byBook(inventoryItemTable.bookId),
  },
  {
    key: "inventoryTransactions",
    table: inventoryTransactionTable,
    inBook: byBook(inventoryTransactionTable.bookId),
  },
  {
    key: "itemBundles",
    table: itemBundleTable,
    inBook: byBook(itemBundleTable.bookId),
  },
  {
    key: "bundleComponents",
    table: bundleComponentTable,
    inBook: viaParent(
      bundleComponentTable.bundleId,
      itemBundleTable.id,
      itemBundleTable.bookId,
    ),
  },
  // Tax
  {
    key: "taxJurisdictions",
    table: taxJurisdictionTable,
    inBook: byBook(taxJurisdictionTable.bookId),
  },
  {
    key: "rdExpenses",
    table: rdExpenseTable,
    inBook: byBook(rdExpenseTable.bookId),
  },
  // Planning
  {
    key: "budgets",
    table: budgetTable,
    inBook: byBook(budgetTable.bookId),
  },
  {
    key: "savingsGoals",
    table: savingsGoalTable,
    inBook: byBook(savingsGoalTable.bookId),
  },
  {
    key: "netWorthSnapshots",
    table: netWorthSnapshotTable,
    inBook: byBook(netWorthSnapshotTable.bookId),
  },
  {
    key: "recurringTransactions",
    table: recurringTransactionTable,
    inBook: byBook(recurringTransactionTable.bookId),
  },
  // Assets and liabilities
  {
    key: "fixedAssets",
    table: fixedAssetTable,
    inBook: byBook(fixedAssetTable.bookId),
  },
  {
    key: "loans",
    table: loanTable,
    inBook: byBook(loanTable.bookId),
  },
  {
    key: "amortizationEntries",
    table: amortizationEntryTable,
    inBook: viaParent(
      amortizationEntryTable.loanId,
      loanTable.id,
      loanTable.bookId,
    ),
  },
  {
    key: "cryptoAssets",
    table: cryptoAssetTable,
    inBook: byBook(cryptoAssetTable.bookId),
  },
  {
    key: "cryptoLots",
    table: cryptoLotTable,
    inBook: viaParent(
      cryptoLotTable.cryptoAssetId,
      cryptoAssetTable.id,
      cryptoAssetTable.bookId,
    ),
  },
  {
    key: "vehicles",
    table: vehicleTable,
    inBook: byBook(vehicleTable.bookId),
  },
  {
    key: "mileageLogs",
    table: mileageLogTable,
    inBook: byBook(mileageLogTable.bookId),
  },
  // Classification
  {
    key: "projects",
    table: projectTable,
    inBook: byBook(projectTable.bookId),
  },
  {
    key: "tagGroups",
    table: tagGroupTable,
    inBook: byBook(tagGroupTable.bookId),
  },
  {
    key: "tags",
    table: tagTable,
    inBook: viaParent(
      tagTable.tagGroupId,
      tagGroupTable.id,
      tagGroupTable.bookId,
    ),
  },
  {
    key: "trackingCategories",
    table: trackingCategoryTable,
    inBook: byBook(trackingCategoryTable.bookId),
  },
  {
    key: "customFieldDefinitions",
    table: customFieldDefinitionTable,
    inBook: byBook(customFieldDefinitionTable.bookId),
  },
  {
    key: "customFieldValues",
    table: customFieldValueTable,
    inBook: byBook(customFieldValueTable.bookId),
  },
  // Bank feeds, imports, and review
  {
    // Linked bank accounts: institution, last four digits, status, last sync.
    // The provider access token, the provider's item id, and the sync cursor
    // are credentials for the connection, never exported
    key: "bankConnections",
    table: connectedAccountTable,
    inBook: byBook(connectedAccountTable.bookId),
    omit: ["accessToken", "providerAccountId", "syncCursor"],
  },
  {
    // Payroll provider connections. Synced payroll totals are journal entries
    // (`source` "payroll_sync" / "payroll_import"); the OAuth tokens and sync
    // cursor are credentials, never exported
    key: "payrollConnections",
    table: payrollConnectionTable,
    inBook: byBook(payrollConnectionTable.bookId),
    omit: ["accessToken", "refreshToken", "syncCursor"],
  },
  {
    key: "importProfiles",
    table: importProfileTable,
    inBook: byBook(importProfileTable.bookId),
  },
  {
    key: "categorizationRules",
    table: categorizationRuleTable,
    inBook: byBook(categorizationRuleTable.bookId),
  },
  {
    key: "categorizationRuleSplits",
    table: categorizationRuleSplitTable,
    inBook: viaParent(
      categorizationRuleSplitTable.ruleId,
      categorizationRuleTable.id,
      categorizationRuleTable.bookId,
    ),
  },
  {
    key: "reconciliationQueue",
    table: reconciliationQueueTable,
    inBook: byBook(reconciliationQueueTable.bookId),
  },
  {
    key: "reconciliationStatements",
    table: reconciliationStatementTable,
    inBook: byBook(reconciliationStatementTable.bookId),
  },
  // Files (metadata only) and settings
  {
    // The private object-storage path is left out; the files themselves are
    // listed under notIncluded
    key: "attachments",
    table: attachmentTable,
    inBook: byBook(attachmentTable.bookId),
    omit: ["storageKey"],
  },
  {
    key: "documents",
    table: documentTable,
    inBook: byBook(documentTable.bookId),
    omit: ["storageKey"],
  },
  {
    key: "formTemplates",
    table: formTemplateTable,
    inBook: byBook(formTemplateTable.bookId),
  },
  {
    key: "savedReports",
    table: savedReportTable,
    inBook: byBook(savedReportTable.bookId),
  },
];

/** What the export leaves out, and how the holder can get it */
export const NOT_INCLUDED: ReadonlyArray<{ what: string; how: string }> = [
  {
    what: "Files attached to transactions and files in a book's document vault (receipts, statements, tax documents). Each one is listed by name, type, and size under attachments and documents",
    how: "Open the book in MyFi and download each file from its transaction or from the Documents page",
  },
  {
    what: "Access tokens and identifiers MyFi uses to sync linked bank and payroll accounts. These are credentials, not records; each connection's institution, account mask, status, and last sync are included",
    how: "Not available. Connect your bank or payroll provider again wherever you move your books",
  },
  {
    what: "The original bank statement, CSV, and OFX files you imported. MyFi does not keep them after import; every transaction they created is included under journalEntries",
    how: "Download the statements again from your bank",
  },
  {
    what: "Books in team workspaces you belong to. Your membership in them is listed under bookMemberships",
    how: "A book owner can download a full copy of a book from the workspace's Settings, Data page in MyFi",
  },
];

/* -------------------------------------------------------------------------- */
/* Rows                                                                       */
/* -------------------------------------------------------------------------- */

/** ISO 8601 for a stored timestamp (Postgres text or a Date), else null */
const isoTimestamp = (value: unknown): string | null => {
  if (value === null || value === undefined) return null;
  const date =
    value instanceof Date
      ? value
      : // Postgres writes `2026-01-02 03:04:05.123456+00`; spell the offset
        // `+00:00` so every parser reads it
        new Date(
          String(value)
            .replace(" ", "T")
            .replace(/([+-]\d{2})$/, "$1:00"),
        );
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
};

const isTimestampColumn = (column: PgColumn | undefined) =>
  column?.columnType === "PgTimestamp" ||
  column?.columnType === "PgTimestampString";

/**
 * Decrypt a value MyFi encrypts at rest. A value that cannot be decrypted (a
 * rotated key, a corrupt row) is exported as null, never as ciphertext
 */
const decryptField = (value: unknown): string | null => {
  if (typeof value !== "string" || !value) return null;
  try {
    return decryptToken(value);
  } catch {
    console.warn("[account export] a stored tax id could not be decrypted");
    return null;
  }
};

/** The columns of a table the export reads, credentials left out */
const exportedColumns = (
  table: PgTable,
  omit: readonly string[] = [],
): Record<string, PgColumn> =>
  Object.fromEntries(
    Object.entries(getTableColumns(table)).filter(
      ([name]) => !omit.includes(name) && !isSecretColumn(name),
    ),
  );

/** A stored row as exported: ISO timestamps, encrypted fields decrypted */
const serializeRow = (
  row: Row,
  columns: Record<string, PgColumn>,
  decrypt: readonly string[] = [],
): Row => {
  const out: Row = {};
  for (const [name, value] of Object.entries(row)) {
    if (decrypt.includes(name)) out[name] = decryptField(value);
    else if (isTimestampColumn(columns[name])) out[name] = isoTimestamp(value);
    else out[name] = value;
  }
  return out;
};

/**
 * Every row matching `where`, a page at a time, ordered by primary key. Keyset
 * paging (`id > last`) keeps each query cheap however deep the table goes
 */
async function* pagedRows(
  db: Db,
  table: PagedTable,
  columns: Record<string, PgColumn>,
  where: SQL,
): AsyncGenerator<Row[]> {
  let after: string | undefined;
  while (true) {
    const rows: Row[] = await db
      .select(columns)
      .from(table)
      .where(after ? and(where, gt(table.id, after)) : where)
      .orderBy(asc(table.id))
      .limit(EXPORT_PAGE_SIZE);

    if (rows.length) yield rows;
    if (rows.length < EXPORT_PAGE_SIZE) return;
    after = String(rows[rows.length - 1].id);
  }
}

/** A JSON array, written a page at a time */
async function* jsonArray(
  pages: AsyncIterable<Row[]>,
  serialize: (row: Row) => Row,
): AsyncGenerator<string> {
  yield "[";
  let first = true;
  for await (const page of pages) {
    const body = page.map((row) => JSON.stringify(serialize(row))).join(",");
    yield first ? body : `,${body}`;
    first = false;
  }
  yield "]";
}

/* -------------------------------------------------------------------------- */
/* Document                                                                   */
/* -------------------------------------------------------------------------- */

/** Records tied to the person themself, wherever the book lives */
interface ExportUser {
  userId: string;
  /** Every book the person has been given a role on, in any workspace */
  bookMemberships: Row[];
}

/**
 * The person's own records: the books they hold a role on (their personal
 * workspace's and any team's), with the role and who invited them. Read up
 * front, so a database that cannot be reached fails the request before any
 * of the document is sent
 */
export const exportUserRecords = async (
  userId: string,
  db: Db = dbPool,
): Promise<ExportUser> => {
  const memberships: Row[] = [];
  let after: string | undefined;

  while (true) {
    const rows = await db
      .select({
        id: bookAccessTable.id,
        bookId: bookAccessTable.bookId,
        bookName: bookTable.name,
        organizationId: bookTable.organizationId,
        role: bookAccessTable.role,
        invitedBy: bookAccessTable.invitedBy,
        invitedAt: bookAccessTable.invitedAt,
        createdAt: bookAccessTable.createdAt,
      })
      .from(bookAccessTable)
      .innerJoin(bookTable, eq(bookAccessTable.bookId, bookTable.id))
      .where(
        after
          ? and(
              eq(bookAccessTable.userId, userId),
              gt(bookAccessTable.id, after),
            )
          : eq(bookAccessTable.userId, userId),
      )
      .orderBy(asc(bookAccessTable.id))
      .limit(EXPORT_PAGE_SIZE);

    for (const { id: _id, ...row } of rows) {
      memberships.push({
        ...row,
        invitedAt: isoTimestamp(row.invitedAt),
        createdAt: isoTimestamp(row.createdAt),
      });
    }
    if (rows.length < EXPORT_PAGE_SIZE) break;
    after = rows[rows.length - 1].id;
  }

  return { userId, bookMemberships: memberships };
};

const bookColumns = exportedColumns(bookTable);

/** One book, its own fields first, then each of its tables in turn */
async function* bookChunks(db: Db, book: Row): AsyncGenerator<string> {
  // The book's own fields as an open object (its closing brace dropped), so
  // each table can be appended to it as it is read
  const fields = JSON.stringify(serializeRow(book, bookColumns, ["ein"]));
  yield fields.slice(0, -1);

  const bookId = String(book.id);
  for (const collection of BOOK_COLLECTIONS) {
    const columns = exportedColumns(collection.table, collection.omit);
    yield `,${JSON.stringify(collection.key)}:`;
    yield* jsonArray(
      pagedRows(db, collection.table, columns, collection.inBook(bookId, db)),
      (row) => serializeRow(row, columns, collection.decrypt),
    );
  }

  yield "}";
}

/** The personal workspace: every book it holds, with everything in it */
async function* workspaceChunks(
  db: Db,
  organizationId: string,
): AsyncGenerator<string> {
  yield `{"organizationId":${JSON.stringify(organizationId)},"books":[`;

  let first = true;
  for await (const books of pagedRows(
    db,
    bookTable,
    bookColumns,
    eq(bookTable.organizationId, organizationId),
  )) {
    for (const book of books) {
      if (!first) yield ",";
      first = false;
      yield* bookChunks(db, book);
    }
  }

  yield "]}";
}

interface ExportDocumentInput {
  user: ExportUser;
  /** Gatekeeper organization id of the person's personal workspace */
  personalWorkspaceId?: string;
  exportedAt?: Date;
  db?: Db;
}

/**
 * The export document as a sequence of JSON text pieces that concatenate to
 * one valid JSON value:
 * `{ product, exportedAt, user, workspace, notIncluded }`
 */
export async function* exportDocumentChunks({
  user,
  personalWorkspaceId,
  exportedAt = new Date(),
  db = dbPool,
}: ExportDocumentInput): AsyncGenerator<string> {
  yield `{"product":"MyFi","exportedAt":${JSON.stringify(exportedAt.toISOString())}`;
  yield `,"user":${JSON.stringify(user)},"workspace":`;

  if (personalWorkspaceId) yield* workspaceChunks(db, personalWorkspaceId);
  else yield "null";

  yield `,"notIncluded":${JSON.stringify(NOT_INCLUDED)}}`;
}
