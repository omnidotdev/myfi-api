import { and, eq, inArray } from "drizzle-orm";

import { dbPool } from "lib/db/db";
import {
  accountTable,
  customerTable,
  inventoryItemTable,
  journalEntryTable,
  priceLevelTable,
  projectTable,
  tagGroupTable,
  tagTable,
  taxJurisdictionTable,
  vehicleTable,
  vendorTable,
} from "lib/db/schema";

/** Kinds of book-owned rows a request can point at by id */
type BookRefKind =
  | "account"
  | "customer"
  | "vendor"
  | "taxJurisdiction"
  | "inventoryItem"
  | "project"
  | "priceLevel"
  | "vehicle"
  | "journalEntry"
  | "tag";

/**
 * Ids a write refers to, by kind. Nullish entries (an optional link left empty)
 * are ignored, so callers can pass optional fields straight through
 */
type BookRefs = Partial<
  Record<BookRefKind, Iterable<string | null | undefined>>
>;

const LABELS: Record<BookRefKind, string> = {
  account: "Account",
  customer: "Customer",
  vendor: "Vendor",
  taxJurisdiction: "Tax jurisdiction",
  inventoryItem: "Inventory item",
  project: "Project",
  priceLevel: "Price level",
  vehicle: "Vehicle",
  journalEntry: "Journal entry",
  tag: "Tag",
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Of the given ids, those that exist in the book. Tags hang off a tag group,
 * so they are matched through it; every other kind carries its own book_id
 */
const idsInBook = async (
  kind: BookRefKind,
  bookId: string,
  ids: string[],
): Promise<Set<string>> => {
  if (kind === "tag") {
    const rows = await dbPool
      .select({ id: tagTable.id })
      .from(tagTable)
      .innerJoin(tagGroupTable, eq(tagTable.tagGroupId, tagGroupTable.id))
      .where(and(eq(tagGroupTable.bookId, bookId), inArray(tagTable.id, ids)));
    return new Set(rows.map((row) => row.id));
  }

  const table = {
    account: accountTable,
    customer: customerTable,
    vendor: vendorTable,
    taxJurisdiction: taxJurisdictionTable,
    inventoryItem: inventoryItemTable,
    project: projectTable,
    priceLevel: priceLevelTable,
    vehicle: vehicleTable,
    journalEntry: journalEntryTable,
  }[kind];

  const rows = await dbPool
    .select({ id: table.id })
    .from(table)
    .where(and(eq(table.bookId, bookId), inArray(table.id, ids)));
  return new Set(rows.map((row) => row.id));
};

/**
 * Thrown when a write points at a row outside the book it writes to. The
 * message reads "<Kind> not found in this book" so existing client-error
 * mappers (which match "not found") surface it as a 400
 */
class CrossBookReferenceError extends Error {
  constructor(label: string) {
    super(`${label} not found in this book`);
    this.name = "CrossBookReferenceError";
  }
}

/**
 * Find the first referenced row that is missing or belongs to another book.
 * A caller authorized for one book must never be able to link, post to or
 * relabel another book's accounts, customers, vendors and so on just by
 * knowing their ids
 * @param bookId - The book the write is scoped to
 * @param refs - Referenced ids by kind
 * @returns The offending kind's label, or null when every reference is in the book
 */
export const findForeignBookRef = async (
  bookId: string,
  refs: BookRefs,
): Promise<string | null> => {
  for (const [kind, values] of Object.entries(refs) as [
    BookRefKind,
    Iterable<string | null | undefined>,
  ][]) {
    const ids = [
      ...new Set(
        [...values].filter((id): id is string => id != null && id !== ""),
      ),
    ];
    if (ids.length === 0) continue;

    // A malformed id can match nothing (and would make Postgres reject the
    // uuid cast), so it is foreign by definition
    if (ids.some((id) => !UUID.test(id))) return LABELS[kind];

    const found = await idsInBook(kind, bookId, ids);
    if (ids.some((id) => !found.has(id))) return LABELS[kind];
  }

  return null;
};

/**
 * Throw a CrossBookReferenceError unless every referenced row is in the book
 * @param bookId - The book the write is scoped to
 * @param refs - Referenced ids by kind
 */
export const assertBookRefs = async (
  bookId: string,
  refs: BookRefs,
): Promise<void> => {
  const label = await findForeignBookRef(bookId, refs);
  if (label) throw new CrossBookReferenceError(label);
};
