import { desc, eq } from "drizzle-orm";
import { Elysia, t } from "elysia";

import { findForeignBookRef } from "lib/books/bookReferences";
import { dbPool } from "lib/db/db";
import { inventoryItemTable, inventoryTransactionTable } from "lib/db/schema";
import describeError from "lib/logging/describeError";
import {
  MANTLE_MANAGED_MESSAGE,
  isMantleManaged,
} from "lib/mantle/invoiceSource";
import { adjustInventory } from "./adjustInventory";
import { ITEM_TYPES, isValidItemType, resolveItemAccounts } from "./itemType";
import { receiveStock } from "./receiveStock";
import { recordInventorySale } from "./recordInventorySale";

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

const isClientError = (message: string): boolean =>
  /not found|must be positive|cannot be negative|enough stock|Source account/i.test(
    message,
  );

/**
 * Inventory item CRUD plus stock movements (receive, sell). Receiving and
 * selling post to the ledger and maintain weighted-average cost. Book access is
 * enforced by the global bookAccessMiddleware; movements re-check ownership
 */
const inventoryRoutes = new Elysia({ prefix: "/api/inventory-items" })
  .get("/", async ({ query, set }) => {
    const { bookId } = query;
    if (!bookId) {
      set.status = 400;
      return { error: "bookId is required" };
    }
    const items = await dbPool
      .select()
      .from(inventoryItemTable)
      .where(eq(inventoryItemTable.bookId, bookId));
    return { items };
  })
  .get(
    "/:id/transactions",
    async ({ params, query, set }) => {
      const { bookId } = query;
      if (!bookId) {
        set.status = 400;
        return { error: "bookId is required" };
      }
      const [item] = await dbPool
        .select()
        .from(inventoryItemTable)
        .where(eq(inventoryItemTable.id, params.id));
      if (!item || item.bookId !== bookId) {
        set.status = 404;
        return { error: "Inventory item not found" };
      }
      const transactions = await dbPool
        .select()
        .from(inventoryTransactionTable)
        .where(eq(inventoryTransactionTable.itemId, params.id))
        .orderBy(desc(inventoryTransactionTable.date));
      return { item, transactions };
    },
    { params: t.Object({ id: t.String() }) },
  )
  .post(
    "/",
    async ({ body, set }) => {
      if (await isMantleManaged(body.bookId)) {
        set.status = 409;
        return { error: MANTLE_MANAGED_MESSAGE };
      }
      const itemType = body.itemType ?? "inventory";
      if (!isValidItemType(itemType)) {
        set.status = 400;
        return { error: `itemType must be one of ${ITEM_TYPES.join(", ")}` };
      }
      let accounts: {
        assetAccountId: string | null;
        cogsAccountId: string | null;
      };
      try {
        accounts = resolveItemAccounts(itemType, {
          assetAccountId: body.assetAccountId,
          cogsAccountId: body.cogsAccountId,
        });
      } catch (err) {
        set.status = 400;
        return {
          error: err instanceof Error ? err.message : "Invalid item accounts",
        };
      }
      // Every account the item posts to must belong to the item's own book
      const foreign = await findForeignBookRef(body.bookId, {
        account: [
          accounts.assetAccountId,
          accounts.cogsAccountId,
          body.incomeAccountId,
        ],
      });
      if (foreign) {
        set.status = 400;
        return { error: `${foreign} not found in this book` };
      }
      const [item] = await dbPool
        .insert(inventoryItemTable)
        .values({
          bookId: body.bookId,
          sku: body.sku ?? null,
          name: body.name,
          description: body.description ?? null,
          itemType,
          salePrice: (body.salePrice ?? 0).toFixed(4),
          reorderPoint:
            body.reorderPoint !== undefined
              ? body.reorderPoint.toFixed(4)
              : null,
          assetAccountId: accounts.assetAccountId,
          cogsAccountId: accounts.cogsAccountId,
          incomeAccountId: body.incomeAccountId,
        })
        .returning();
      set.status = 201;
      return { item };
    },
    {
      body: t.Object({
        bookId: t.String(),
        name: t.String(),
        itemType: t.Optional(t.String()),
        sku: t.Optional(t.String()),
        description: t.Optional(t.String()),
        salePrice: t.Optional(t.Number()),
        reorderPoint: t.Optional(t.Number()),
        assetAccountId: t.Optional(t.String()),
        cogsAccountId: t.Optional(t.String()),
        incomeAccountId: t.String(),
      }),
    },
  )
  .patch(
    "/:id",
    async ({ params, body, set }) => {
      const [existing] = await dbPool
        .select()
        .from(inventoryItemTable)
        .where(eq(inventoryItemTable.id, params.id));
      if (!existing || existing.bookId !== body.bookId) {
        set.status = 404;
        return { error: "Inventory item not found" };
      }
      const updates: Record<string, unknown> = {
        updatedAt: new Date().toISOString(),
      };
      if (body.name !== undefined) updates.name = body.name;
      if (body.sku !== undefined) updates.sku = body.sku;
      if (body.description !== undefined)
        updates.description = body.description;
      if (body.salePrice !== undefined)
        updates.salePrice = body.salePrice.toFixed(4);
      if (body.reorderPoint !== undefined)
        updates.reorderPoint =
          body.reorderPoint === null ? null : body.reorderPoint.toFixed(4);
      if (body.isActive !== undefined) updates.isActive = body.isActive;

      const [item] = await dbPool
        .update(inventoryItemTable)
        .set(updates)
        .where(eq(inventoryItemTable.id, params.id))
        .returning();
      return { item };
    },
    {
      params: t.Object({ id: t.String() }),
      body: t.Object({
        bookId: t.String(),
        name: t.Optional(t.String()),
        sku: t.Optional(t.String()),
        description: t.Optional(t.String()),
        salePrice: t.Optional(t.Number()),
        reorderPoint: t.Optional(t.Union([t.Number(), t.Null()])),
        isActive: t.Optional(t.Boolean()),
      }),
    },
  )
  .post(
    "/:id/receive",
    async ({ params, body, set }) => {
      if (!ISO_DATE.test(body.date)) {
        set.status = 400;
        return { error: "date must be a YYYY-MM-DD date" };
      }
      if (await isMantleManaged(body.bookId)) {
        set.status = 409;
        return { error: MANTLE_MANAGED_MESSAGE };
      }
      try {
        return await receiveStock({
          itemId: params.id,
          bookId: body.bookId,
          quantity: body.quantity,
          unitCost: body.unitCost,
          date: body.date,
          sourceAccountId: body.sourceAccountId,
          note: body.note,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : "Receive failed";
        if (isClientError(message)) {
          set.status = /not found/i.test(message) ? 404 : 400;
          return { error: message };
        }
        console.error("[inventory] receive failed:", describeError(err));
        set.status = 500;
        return { error: "Could not receive stock" };
      }
    },
    {
      params: t.Object({ id: t.String() }),
      body: t.Object({
        bookId: t.String(),
        quantity: t.Number(),
        unitCost: t.Number(),
        date: t.String(),
        sourceAccountId: t.String(),
        note: t.Optional(t.String()),
      }),
    },
  )
  .post(
    "/:id/sell",
    async ({ params, body, set }) => {
      if (!ISO_DATE.test(body.date)) {
        set.status = 400;
        return { error: "date must be a YYYY-MM-DD date" };
      }
      if (await isMantleManaged(body.bookId)) {
        set.status = 409;
        return { error: MANTLE_MANAGED_MESSAGE };
      }
      try {
        return await recordInventorySale({
          itemId: params.id,
          bookId: body.bookId,
          quantity: body.quantity,
          date: body.date,
          note: body.note,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : "Sale failed";
        if (isClientError(message)) {
          set.status = /not found/i.test(message) ? 404 : 400;
          return { error: message };
        }
        console.error("[inventory] sale failed:", describeError(err));
        set.status = 500;
        return { error: "Could not record the sale" };
      }
    },
    {
      params: t.Object({ id: t.String() }),
      body: t.Object({
        bookId: t.String(),
        quantity: t.Number(),
        date: t.String(),
        note: t.Optional(t.String()),
      }),
    },
  )
  // Adjust an item's quantity on hand to a counted value (shrinkage/recount)
  .post(
    "/:id/adjust",
    async ({ params, body, set }) => {
      if (await isMantleManaged(body.bookId)) {
        set.status = 409;
        return { error: MANTLE_MANAGED_MESSAGE };
      }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(body.date)) {
        set.status = 400;
        return { error: "date must be a YYYY-MM-DD date" };
      }
      try {
        return await adjustInventory({
          itemId: params.id,
          bookId: body.bookId,
          newQuantityOnHand: body.newQuantityOnHand,
          date: body.date,
          note: body.note,
        });
      } catch (err) {
        const message =
          err instanceof Error ? err.message : "Adjustment failed";
        if (/not found|negative|closed period/i.test(message)) {
          set.status = /not found/i.test(message) ? 404 : 400;
          return { error: message };
        }
        console.error("[inventory] adjust failed:", describeError(err));
        set.status = 500;
        return { error: "Could not adjust inventory" };
      }
    },
    {
      params: t.Object({ id: t.String() }),
      body: t.Object({
        bookId: t.String(),
        newQuantityOnHand: t.Number({ minimum: 0 }),
        date: t.String(),
        note: t.Optional(t.String()),
      }),
    },
  );

export default inventoryRoutes;
