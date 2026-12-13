import { and, eq, inArray } from "drizzle-orm";

import { dbPool } from "lib/db/db";
import {
  customFieldDefinitionTable,
  customFieldValueTable,
  customerTable,
  inventoryItemTable,
  invoiceTable,
  vendorTable,
} from "lib/db/schema";

interface ValueInput {
  definitionId: string;
  value: string | null;
}

// The table behind each definition entityType, and how a miss reads to the
// caller. A definition of any other type names no row, so it never matches
const ENTITIES = {
  customer: { table: customerTable, label: "Customer" },
  invoice: { table: invoiceTable, label: "Invoice" },
  vendor: { table: vendorTable, label: "Vendor" },
  item: { table: inventoryItemTable, label: "Item" },
} as const;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Whether the entity row a value hangs off is a row of the given type in the
 * book. entityId carries no FK, so without this a caller could attach values
 * to another book's customer (or to a vendor through a customer field)
 */
const isEntityInBook = async (
  entityType: string,
  entityId: string,
  bookId: string,
): Promise<boolean> => {
  if (!Object.hasOwn(ENTITIES, entityType) || !UUID.test(entityId)) {
    return false;
  }
  const { table } = ENTITIES[entityType as keyof typeof ENTITIES];
  const [row] = await dbPool
    .select({ id: table.id })
    .from(table)
    .where(and(eq(table.bookId, bookId), eq(table.id, entityId)));
  return !!row;
};

/**
 * Upsert custom-field values for one entity row. Each value targets a field
 * definition that must belong to the same book (guards against writing values
 * against another tenant's field), and the entity must be a row of each
 * definition's entity type in that book. A null or empty value clears the
 * field. Returns the number of definitions written
 */
export const setCustomFieldValues = async (params: {
  bookId: string;
  entityId: string;
  values: ValueInput[];
}): Promise<number> => {
  const { bookId, entityId, values } = params;
  if (values.length === 0) return 0;

  const definitionIds = [...new Set(values.map((v) => v.definitionId))];
  const defs = await dbPool
    .select({
      id: customFieldDefinitionTable.id,
      entityType: customFieldDefinitionTable.entityType,
    })
    .from(customFieldDefinitionTable)
    .where(
      and(
        eq(customFieldDefinitionTable.bookId, bookId),
        inArray(customFieldDefinitionTable.id, definitionIds),
      ),
    );
  if (defs.length !== definitionIds.length) {
    throw new Error("One or more custom fields do not belong to this book");
  }

  for (const entityType of new Set(defs.map((def) => def.entityType))) {
    if (!(await isEntityInBook(entityType, entityId, bookId))) {
      const label =
        ENTITIES[entityType as keyof typeof ENTITIES]?.label ?? "Record";
      throw new Error(`${label} not found in this book`);
    }
  }

  for (const v of values) {
    const normalized = v.value?.trim() ? v.value : null;
    await dbPool
      .insert(customFieldValueTable)
      .values({
        bookId,
        definitionId: v.definitionId,
        entityId,
        value: normalized,
      })
      .onConflictDoUpdate({
        target: [
          customFieldValueTable.definitionId,
          customFieldValueTable.entityId,
        ],
        set: { value: normalized, updatedAt: new Date().toISOString() },
      });
  }

  return values.length;
};
