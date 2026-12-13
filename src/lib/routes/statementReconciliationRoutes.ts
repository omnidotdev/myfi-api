import { and, desc, eq, inArray, lte } from "drizzle-orm";
import { Elysia, t } from "elysia";

import { emitAudit } from "lib/audit";
import { findForeignBookRef } from "lib/books/bookReferences";
import { dbPool } from "lib/db/db";
import {
  journalEntryTable,
  journalLineTable,
  reconciliationStatementTable,
} from "lib/db/schema";
import { authorizeBook } from "lib/middleware/bookAccess.middleware";

import type { SelectReconciliationStatement } from "lib/db/schema";

/**
 * Fetch the account's journal lines through the statement date and compute the
 * cleared balance (beginning balance plus cleared debits minus credits) and the
 * difference from the statement balance. Shared by the detail view and the
 * complete step so both use the same tie-out math
 */
const computeReconciliation = async (
  reconciliation: SelectReconciliationStatement,
) => {
  const lines = await dbPool
    .select({
      lineId: journalLineTable.id,
      journalEntryId: journalLineTable.journalEntryId,
      debit: journalLineTable.debit,
      credit: journalLineTable.credit,
      cleared: journalLineTable.cleared,
      memo: journalLineTable.memo,
      entryDate: journalEntryTable.date,
      entryMemo: journalEntryTable.memo,
      source: journalEntryTable.source,
    })
    .from(journalLineTable)
    .innerJoin(
      journalEntryTable,
      eq(journalLineTable.journalEntryId, journalEntryTable.id),
    )
    .where(
      and(
        eq(journalLineTable.accountId, reconciliation.accountId),
        eq(journalEntryTable.bookId, reconciliation.bookId),
        lte(journalEntryTable.date, reconciliation.statementDate),
      ),
    )
    .orderBy(journalEntryTable.date);

  const beginNum = Number(reconciliation.beginningBalance);
  let clearedSum = 0;
  for (const line of lines) {
    if (line.cleared) {
      clearedSum += Number(line.debit ?? 0) - Number(line.credit ?? 0);
    }
  }
  const clearedBalance = beginNum + clearedSum;
  const difference = Number(reconciliation.statementBalance) - clearedBalance;
  return { lines, clearedBalance, difference };
};

const statementReconciliationRoutes = new Elysia({
  prefix: "/api/statement-reconciliations",
})
  // List reconciliations for a book
  .get("/", async ({ query, set }) => {
    const { bookId, accountId } = query;

    if (!bookId) {
      set.status = 400;
      return { error: "bookId is required" };
    }

    const conditions = [eq(reconciliationStatementTable.bookId, bookId)];

    if (accountId) {
      conditions.push(eq(reconciliationStatementTable.accountId, accountId));
    }

    const reconciliations = await dbPool
      .select()
      .from(reconciliationStatementTable)
      .where(and(...conditions))
      .orderBy(desc(reconciliationStatementTable.createdAt));

    return { reconciliations };
  })
  // Start new reconciliation
  .post(
    "/",
    async ({ body, set }) => {
      const { bookId, accountId, statementDate, statementBalance } = body;

      const foreign = await findForeignBookRef(bookId, {
        account: [accountId],
      });
      if (foreign) {
        set.status = 400;
        return { error: `${foreign} not found in this book` };
      }

      // Look up previous completed reconciliation for beginning balance
      const [previous] = await dbPool
        .select()
        .from(reconciliationStatementTable)
        .where(
          and(
            eq(reconciliationStatementTable.bookId, bookId),
            eq(reconciliationStatementTable.accountId, accountId),
            eq(reconciliationStatementTable.status, "completed"),
          ),
        )
        .orderBy(desc(reconciliationStatementTable.createdAt));

      const beginningBalance = previous?.statementBalance ?? "0";

      const [reconciliation] = await dbPool
        .insert(reconciliationStatementTable)
        .values({
          bookId,
          accountId,
          statementDate,
          statementBalance,
          beginningBalance,
          status: "in_progress",
        })
        .returning();

      return { reconciliation };
    },
    {
      body: t.Object({
        bookId: t.String(),
        accountId: t.String(),
        statementDate: t.String(),
        statementBalance: t.String(),
      }),
    },
  )
  // Get reconciliation detail with lines
  .get("/:id", async ({ params, set, request }) => {
    const { id } = params;

    const [reconciliation] = await dbPool
      .select()
      .from(reconciliationStatementTable)
      .where(eq(reconciliationStatementTable.id, id));

    if (!reconciliation) {
      set.status = 404;
      return { error: "Reconciliation not found" };
    }

    // Addressed by reconciliation id, not a `bookId` field, so the global
    // middleware does not guard it: require viewer on its own book
    const auth = await authorizeBook(
      request,
      reconciliation.bookId,
      "viewer",
      set,
    );
    if (!auth) return { error: "Forbidden" };

    const { lines, clearedBalance, difference } =
      await computeReconciliation(reconciliation);

    return {
      reconciliation,
      lines,
      clearedBalance: clearedBalance.toFixed(4),
      difference: difference.toFixed(4),
    };
  })
  // Toggle cleared status on a line
  .patch(
    "/:id/lines/:lineId",
    async ({ params, body, set, request }) => {
      const { id, lineId } = params;

      const [reconciliation] = await dbPool
        .select()
        .from(reconciliationStatementTable)
        .where(eq(reconciliationStatementTable.id, id));

      if (!reconciliation) {
        set.status = 404;
        return { error: "Reconciliation not found" };
      }

      // Addressed by reconciliation id, not a `bookId` field, so the global
      // middleware does not guard it: require editor on its own book
      const auth = await authorizeBook(
        request,
        reconciliation.bookId,
        "editor",
        set,
      );
      if (!auth) return { error: "Forbidden" };

      if (reconciliation.status === "completed") {
        set.status = 409;
        return { error: "Reconciliation is already completed" };
      }

      // The line is addressed by its own id, so scope the write to the
      // reconciliation: a line on the reconciled account, in an entry of the
      // reconciliation's book. Anything else (another book's line, or another
      // account's) matches no row and is reported as not found
      const updated = await dbPool
        .update(journalLineTable)
        .set({ cleared: body.cleared })
        .where(
          and(
            eq(journalLineTable.id, lineId),
            eq(journalLineTable.accountId, reconciliation.accountId),
            inArray(
              journalLineTable.journalEntryId,
              dbPool
                .select({ id: journalEntryTable.id })
                .from(journalEntryTable)
                .where(eq(journalEntryTable.bookId, reconciliation.bookId)),
            ),
          ),
        )
        .returning({ id: journalLineTable.id });

      if (updated.length === 0) {
        set.status = 404;
        return { error: "Line not found in this reconciliation" };
      }

      return { success: true };
    },
    {
      params: t.Object({ id: t.String(), lineId: t.String() }),
      body: t.Object({ cleared: t.Boolean() }),
    },
  )
  // Complete reconciliation
  .post("/:id/complete", async ({ params, set, request }) => {
    const { id } = params;

    const [existing] = await dbPool
      .select()
      .from(reconciliationStatementTable)
      .where(eq(reconciliationStatementTable.id, id));

    if (!existing) {
      set.status = 404;
      return { error: "Reconciliation not found" };
    }

    // Addressed by reconciliation id, not a `bookId` field, so the global
    // middleware does not guard it: require editor on its own book
    const auth = await authorizeBook(request, existing.bookId, "editor", set);
    if (!auth) return { error: "Forbidden" };

    if (existing.status === "completed") {
      set.status = 409;
      return { error: "Reconciliation is already completed" };
    }

    // A reconciliation may only be completed when the cleared items tie out to
    // the statement balance. Never finalize an out-of-balance reconciliation
    const { difference } = await computeReconciliation(existing);
    if (Math.abs(difference) >= 0.005) {
      set.status = 409;
      return {
        error:
          "Reconciliation does not balance; clear or add items until the difference is zero",
        difference: difference.toFixed(4),
      };
    }

    const [reconciliation] = await dbPool
      .update(reconciliationStatementTable)
      .set({
        status: "completed",
        completedAt: new Date().toISOString(),
        discrepancy: "0.0000",
      })
      .where(eq(reconciliationStatementTable.id, id))
      .returning();

    emitAudit({
      type: "myfi.statement_reconciliation.completed",
      organizationId: existing.bookId,
      resource: {
        type: "statement_reconciliation",
        id,
      },
      data: {
        accountId: existing.accountId,
        statementDate: existing.statementDate,
        statementBalance: existing.statementBalance,
      },
    });

    return { reconciliation };
  });

export default statementReconciliationRoutes;
