import { and, eq, like, sql } from "drizzle-orm";
import { Elysia, t } from "elysia";

import { isPeriodLocked, periodFromDate } from "lib/accounting/periodLock";
import { emitAudit } from "lib/audit";
import { findForeignBookRef } from "lib/books/bookReferences";
import { dbPool } from "lib/db/db";
import {
  fixedAssetTable,
  journalEntryTable,
  journalLineTable,
  reconciliationQueueTable,
} from "lib/db/schema";
import {
  buildDisposalLines,
  calculateMonthlyDepreciation,
  postDepreciation,
} from "lib/depreciation";
import { validateJournalLines } from "lib/journal/validateEntry";
import { authorizeBook } from "lib/middleware/bookAccess.middleware";

import type { InferInsertModel } from "drizzle-orm";

/**
 * Sum total depreciation posted for a given asset by querying journal lines
 * linked to depreciation entries whose sourceReferenceId starts with the asset ID.
 */
const getTotalDepreciated = async (assetId: string): Promise<number> => {
  const [result] = await dbPool
    .select({
      total: sql<string>`coalesce(sum(${journalLineTable.credit}), 0)`,
    })
    .from(journalLineTable)
    .innerJoin(
      journalEntryTable,
      eq(journalLineTable.journalEntryId, journalEntryTable.id),
    )
    .where(
      and(
        eq(journalEntryTable.source, "depreciation"),
        like(journalEntryTable.sourceReferenceId, `${assetId}:%`),
      ),
    );

  return Number(result?.total ?? 0);
};

// Fixed asset CRUD and disposal routes
const fixedAssetRoutes = new Elysia({ prefix: "/api/fixed-assets" })
  .get("/", async ({ query, set }) => {
    const { bookId } = query;

    if (!bookId) {
      set.status = 400;
      return { error: "bookId is required" };
    }

    const assets = await dbPool
      .select()
      .from(fixedAssetTable)
      .where(eq(fixedAssetTable.bookId, bookId));

    const now = new Date();
    const currentYear = now.getFullYear();
    const currentMonth = now.getMonth() + 1;

    const enriched = await Promise.all(
      assets.map(async (asset) => {
        const totalDepreciated = await getTotalDepreciated(asset.id);
        const bookValue = Number(asset.acquisitionCost) - totalDepreciated;

        const monthlyDepreciation = calculateMonthlyDepreciation({
          acquisitionCost: Number(asset.acquisitionCost),
          salvageValue: Number(asset.salvageValue),
          usefulLifeMonths: asset.usefulLifeMonths,
          depreciationMethod: asset.depreciationMethod,
          macrsClass: asset.macrsClass,
          acquisitionDate: asset.acquisitionDate,
          targetYear: currentYear,
          targetMonth: currentMonth,
        });

        return {
          ...asset,
          totalDepreciated,
          bookValue,
          monthlyDepreciation,
        };
      }),
    );

    return { assets: enriched };
  })
  .post(
    "/",
    async ({ body, set }) => {
      // Depreciation and disposal post to these accounts, so all three must be
      // the book's own
      const foreign = await findForeignBookRef(body.bookId, {
        account: [
          body.assetAccountId,
          body.depreciationExpenseAccountId,
          body.accumulatedDepreciationAccountId,
        ],
      });
      if (foreign) {
        set.status = 400;
        return { error: `${foreign} not found in this book` };
      }

      const [asset] = await dbPool
        .insert(fixedAssetTable)
        .values({
          bookId: body.bookId,
          name: body.name,
          description: body.description ?? null,
          assetAccountId: body.assetAccountId,
          depreciationExpenseAccountId: body.depreciationExpenseAccountId,
          accumulatedDepreciationAccountId:
            body.accumulatedDepreciationAccountId,
          acquisitionDate: body.acquisitionDate,
          acquisitionCost: body.acquisitionCost,
          salvageValue: body.salvageValue ?? "0.0000",
          usefulLifeMonths: body.usefulLifeMonths,
          depreciationMethod: body.depreciationMethod,
          macrsClass: body.macrsClass ?? null,
        })
        .returning();

      set.status = 201;

      emitAudit({
        type: "myfi.asset.created",
        organizationId: body.bookId,
        resource: { type: "fixed_asset", id: asset.id, name: asset.name },
        data: { bookId: body.bookId },
      });

      return { asset };
    },
    {
      body: t.Object({
        bookId: t.String(),
        name: t.String(),
        description: t.Optional(t.String()),
        assetAccountId: t.String(),
        depreciationExpenseAccountId: t.String(),
        accumulatedDepreciationAccountId: t.String(),
        acquisitionDate: t.String(),
        acquisitionCost: t.String(),
        salvageValue: t.Optional(t.String()),
        usefulLifeMonths: t.Number(),
        depreciationMethod: t.String(),
        macrsClass: t.Optional(t.String()),
      }),
    },
  )
  .patch(
    "/:id",
    async ({ params, body, set }) => {
      const { id } = params;

      const [asset] = await dbPool
        .select()
        .from(fixedAssetTable)
        .where(eq(fixedAssetTable.id, id));

      if (!asset || asset.bookId !== body.bookId) {
        set.status = 404;
        return { error: "Asset not found" };
      }

      const foreign = await findForeignBookRef(asset.bookId, {
        account: [
          body.assetAccountId,
          body.depreciationExpenseAccountId,
          body.accumulatedDepreciationAccountId,
        ],
      });
      if (foreign) {
        set.status = 400;
        return { error: `${foreign} not found in this book` };
      }

      // Fields that change the depreciation schedule cannot be edited once any
      // depreciation has been posted or the asset has been disposed, since that
      // would leave already-posted entries inconsistent with the new basis
      const scheduleFields = {
        assetAccountId: body.assetAccountId,
        depreciationExpenseAccountId: body.depreciationExpenseAccountId,
        accumulatedDepreciationAccountId: body.accumulatedDepreciationAccountId,
        acquisitionDate: body.acquisitionDate,
        acquisitionCost: body.acquisitionCost,
        salvageValue: body.salvageValue,
        usefulLifeMonths: body.usefulLifeMonths,
        depreciationMethod: body.depreciationMethod,
        macrsClass: body.macrsClass,
      };
      const editsSchedule = Object.values(scheduleFields).some(
        (value) => value !== undefined,
      );

      if (editsSchedule) {
        if (asset.disposedAt) {
          set.status = 409;
          return { error: "Cannot change a disposed asset" };
        }
        const [depEntry] = await dbPool
          .select({ id: journalEntryTable.id })
          .from(journalEntryTable)
          .where(
            and(
              eq(journalEntryTable.source, "depreciation"),
              like(journalEntryTable.sourceReferenceId, `${id}:%`),
            ),
          )
          .limit(1);
        if (depEntry) {
          set.status = 409;
          return {
            error:
              "Cannot change the depreciation basis of an asset with posted depreciation",
          };
        }
      }

      const updates: Partial<InferInsertModel<typeof fixedAssetTable>> = {};
      if (body.name !== undefined) updates.name = body.name;
      if (body.description !== undefined)
        updates.description = body.description;
      if (body.assetAccountId !== undefined)
        updates.assetAccountId = body.assetAccountId;
      if (body.depreciationExpenseAccountId !== undefined)
        updates.depreciationExpenseAccountId =
          body.depreciationExpenseAccountId;
      if (body.accumulatedDepreciationAccountId !== undefined)
        updates.accumulatedDepreciationAccountId =
          body.accumulatedDepreciationAccountId;
      if (body.acquisitionDate !== undefined)
        updates.acquisitionDate = body.acquisitionDate;
      if (body.acquisitionCost !== undefined)
        updates.acquisitionCost = body.acquisitionCost;
      if (body.salvageValue !== undefined)
        updates.salvageValue = body.salvageValue;
      if (body.usefulLifeMonths !== undefined)
        updates.usefulLifeMonths = body.usefulLifeMonths;
      if (body.depreciationMethod !== undefined)
        updates.depreciationMethod = body.depreciationMethod;
      if (body.macrsClass !== undefined) updates.macrsClass = body.macrsClass;

      if (Object.keys(updates).length === 0) {
        return { asset };
      }

      const [updated] = await dbPool
        .update(fixedAssetTable)
        .set(updates)
        .where(eq(fixedAssetTable.id, id))
        .returning();

      emitAudit({
        type: "myfi.asset.updated",
        organizationId: asset.bookId,
        resource: { type: "fixed_asset", id: updated.id, name: updated.name },
        data: { bookId: asset.bookId },
      });

      return { asset: updated };
    },
    {
      params: t.Object({ id: t.String() }),
      body: t.Object({
        bookId: t.String(),
        name: t.Optional(t.String()),
        description: t.Optional(t.Nullable(t.String())),
        assetAccountId: t.Optional(t.String()),
        depreciationExpenseAccountId: t.Optional(t.String()),
        accumulatedDepreciationAccountId: t.Optional(t.String()),
        acquisitionDate: t.Optional(t.String()),
        acquisitionCost: t.Optional(t.String()),
        salvageValue: t.Optional(t.String()),
        usefulLifeMonths: t.Optional(t.Number()),
        depreciationMethod: t.Optional(t.String()),
        macrsClass: t.Optional(t.Nullable(t.String())),
      }),
    },
  )
  .delete(
    "/:id",
    async ({ params, set, request }) => {
      const { id } = params;

      const [asset] = await dbPool
        .select()
        .from(fixedAssetTable)
        .where(eq(fixedAssetTable.id, id));

      if (!asset) {
        set.status = 404;
        return { error: "Asset not found" };
      }

      // Addressed by asset id, not a `bookId` field, so the global middleware
      // does not guard it: require editor on the asset's own book
      const auth = await authorizeBook(request, asset.bookId, "editor", set);
      if (!auth) return { error: "Forbidden" };

      // Check for existing depreciation entries
      const [depEntry] = await dbPool
        .select({ id: journalEntryTable.id })
        .from(journalEntryTable)
        .where(
          and(
            eq(journalEntryTable.source, "depreciation"),
            like(journalEntryTable.sourceReferenceId, `${id}:%`),
          ),
        )
        .limit(1);

      if (depEntry) {
        set.status = 409;
        return { error: "Cannot delete asset with depreciation entries" };
      }

      await dbPool.delete(fixedAssetTable).where(eq(fixedAssetTable.id, id));

      emitAudit({
        type: "myfi.asset.deleted",
        organizationId: asset.bookId,
        resource: { type: "fixed_asset", id: asset.id, name: asset.name },
      });

      return { success: true };
    },
    {
      params: t.Object({ id: t.String() }),
    },
  )
  .post(
    "/:id/dispose",
    async ({ params, body, set, request }) => {
      const { id } = params;

      const [asset] = await dbPool
        .select()
        .from(fixedAssetTable)
        .where(eq(fixedAssetTable.id, id));

      if (!asset) {
        set.status = 404;
        return { error: "Asset not found" };
      }

      // Addressed by asset id, not a `bookId` field, so the global middleware
      // does not guard it: require editor on the asset's own book
      const auth = await authorizeBook(request, asset.bookId, "editor", set);
      if (!auth) return { error: "Forbidden" };

      if (asset.disposedAt) {
        set.status = 409;
        return { error: "Asset is already disposed" };
      }

      const proceeds = Number(body.disposalProceeds);
      if (Number.isNaN(proceeds) || proceeds < 0) {
        set.status = 400;
        return { error: "disposalProceeds must be a non-negative number" };
      }

      // The disposal entry posts to these accounts, so both must be in the
      // asset's book
      const foreign = await findForeignBookRef(asset.bookId, {
        account: [body.proceedsAccountId, body.gainLossAccountId],
      });
      if (foreign) {
        set.status = 400;
        return { error: `${foreign} not found in this book` };
      }

      // Disposal writes to the ledger, so it must respect the period lock
      if (await isPeriodLocked(asset.bookId, body.disposedAt)) {
        set.status = 409;
        return { error: "Cannot dispose into a closed period" };
      }

      const totalDepreciated = await getTotalDepreciated(asset.id);
      const acquisitionCost = Number(asset.acquisitionCost);
      const bookValue = acquisitionCost - totalDepreciated;
      const gainLoss = proceeds - bookValue;

      // Build journal lines for the disposal entry
      const disposalDate = `${body.disposedAt}T00:00:00.000000+00`;

      const { journalEntry } = await dbPool.transaction(async (tx) => {
        const [entry] = await tx
          .insert(journalEntryTable)
          .values({
            bookId: asset.bookId,
            date: disposalDate,
            memo: `Disposal: ${asset.name}`,
            source: "disposal",
            sourceReferenceId: `${asset.id}:disposal`,
            isReviewed: true,
          } satisfies InferInsertModel<typeof journalEntryTable>)
          .returning();

        // Build balanced disposal lines in integer units (the gain/loss line
        // absorbs the exact residual), then validate before posting so a
        // disposal can never write an unbalanced entry to the ledger
        const disposalLines = buildDisposalLines({
          acquisitionCost,
          totalDepreciated,
          proceeds,
          assetAccountId: asset.assetAccountId,
          accumulatedDepreciationAccountId:
            asset.accumulatedDepreciationAccountId,
          proceedsAccountId: body.proceedsAccountId,
          gainLossAccountId: body.gainLossAccountId,
        });
        validateJournalLines(disposalLines);

        const lines: InferInsertModel<typeof journalLineTable>[] =
          disposalLines.map((line) => ({ ...line, journalEntryId: entry.id }));

        await tx.insert(journalLineTable).values(lines);

        const period = periodFromDate(body.disposedAt);
        await tx.insert(reconciliationQueueTable).values({
          bookId: asset.bookId,
          journalEntryId: entry.id,
          status: "approved",
          categorizationSource: "rule",
          confidence: "1.00",
          priority: 0,
          periodYear: period.year,
          periodMonth: period.month,
        } satisfies InferInsertModel<typeof reconciliationQueueTable>);

        return { journalEntry: entry };
      });

      // Update the asset record
      const [updatedAsset] = await dbPool
        .update(fixedAssetTable)
        .set({
          disposedAt: body.disposedAt,
          disposalProceeds: body.disposalProceeds,
        })
        .where(eq(fixedAssetTable.id, id))
        .returning();

      emitAudit({
        type: "myfi.asset.disposed",
        organizationId: asset.bookId,
        resource: { type: "fixed_asset", id: asset.id, name: asset.name },
        data: {
          disposedAt: body.disposedAt,
          proceeds,
          bookValue,
          gainLoss,
        },
      });

      return { asset: updatedAsset, journalEntry };
    },
    {
      params: t.Object({ id: t.String() }),
      body: t.Object({
        disposedAt: t.String(),
        disposalProceeds: t.String(),
        proceedsAccountId: t.String(),
        gainLossAccountId: t.String(),
      }),
    },
  )
  .post(
    "/run-depreciation",
    async ({ body, set }) => {
      // Posting depreciation writes to the ledger, so refuse a closed period
      const periodDate = `${body.year}-${String(body.month).padStart(2, "0")}-01`;
      if (await isPeriodLocked(body.bookId, periodDate)) {
        set.status = 409;
        return { error: "Cannot run depreciation for a closed period" };
      }
      const result = await postDepreciation(body.bookId, body.year, body.month);
      return { result };
    },
    {
      body: t.Object({
        bookId: t.String(),
        year: t.Number(),
        month: t.Number(),
      }),
    },
  );

export default fixedAssetRoutes;
