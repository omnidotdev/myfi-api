import { and, desc, eq, sql } from "drizzle-orm";
import { Elysia, t } from "elysia";

import { isPeriodLocked, periodFromDate } from "lib/accounting/periodLock";
import { calculateSchedule } from "lib/amortization/calculateSchedule";
import { emitAudit } from "lib/audit";
import { findForeignBookRef } from "lib/books/bookReferences";
import { dbPool } from "lib/db/db";
import {
  accountTable,
  amortizationEntryTable,
  journalEntryTable,
  journalLineTable,
  loanTable,
  reconciliationQueueTable,
} from "lib/db/schema";
import { buildLoanPayoffLines } from "lib/loans/buildLoanPayoffLines";
import { authorizeBook } from "lib/middleware/bookAccess.middleware";

import type { InferInsertModel } from "drizzle-orm";

/**
 * Compute current balance for a loan: originalPrincipal minus sum of posted
 * principal amounts from amortization entries.
 */
const getCurrentBalance = async (loan: {
  id: string;
  originalPrincipal: string;
}): Promise<number> => {
  const [result] = await dbPool
    .select({
      total: sql<string>`coalesce(sum(${amortizationEntryTable.principalAmount}::numeric + ${amortizationEntryTable.extraPrincipal}::numeric), 0)`,
    })
    .from(amortizationEntryTable)
    .where(
      and(
        eq(amortizationEntryTable.loanId, loan.id),
        eq(amortizationEntryTable.status, "posted"),
      ),
    );

  return Number(loan.originalPrincipal) - Number(result?.total ?? 0);
};

// Loan CRUD routes with amortization schedule management
const loanRoutes = new Elysia({ prefix: "/api/loans" })
  .get("/", async ({ query, set }) => {
    const { bookId } = query;

    if (!bookId) {
      set.status = 400;
      return { error: "bookId is required" };
    }

    const loans = await dbPool
      .select()
      .from(loanTable)
      .where(eq(loanTable.bookId, bookId));

    const enriched = await Promise.all(
      loans.map(async (loan) => {
        const currentBalance = await getCurrentBalance(loan);
        return { ...loan, currentBalance };
      }),
    );

    return { loans: enriched };
  })
  .post(
    "/",
    async ({ body, set }) => {
      // Amortization and payoff post to these accounts, so all three must be
      // the book's own
      const foreign = await findForeignBookRef(body.bookId, {
        account: [
          body.liabilityAccountId,
          body.interestAccountId,
          body.paymentAccountId,
        ],
      });
      if (foreign) {
        set.status = 400;
        return { error: `${foreign} not found in this book` };
      }

      const [loan] = await dbPool
        .insert(loanTable)
        .values({
          bookId: body.bookId,
          name: body.name,
          liabilityAccountId: body.liabilityAccountId,
          interestAccountId: body.interestAccountId,
          paymentAccountId: body.paymentAccountId,
          originalPrincipal: body.originalPrincipal,
          annualRate: body.annualRate,
          termMonths: body.termMonths,
          startDate: body.startDate,
          paymentDay: body.paymentDay,
          paymentAmount: body.paymentAmount ?? null,
          extraPrincipal: body.extraPrincipal ?? "0.0000",
          notes: body.notes ?? null,
        })
        .returning();

      // Generate full amortization schedule
      const schedule = calculateSchedule({
        principal: Number(body.originalPrincipal),
        annualRate: Number(body.annualRate),
        termMonths: body.termMonths,
        startDate: body.startDate,
        paymentDay: body.paymentDay,
        paymentAmount: body.paymentAmount ? Number(body.paymentAmount) : null,
        extraPrincipal: body.extraPrincipal
          ? Number(body.extraPrincipal)
          : undefined,
      });

      if (schedule.length > 0) {
        await dbPool.insert(amortizationEntryTable).values(
          schedule.map((entry) => ({
            loanId: loan.id,
            sequenceNumber: entry.sequenceNumber,
            dueDate: entry.dueDate,
            paymentAmount: entry.paymentAmount.toFixed(4),
            principalAmount: entry.principalAmount.toFixed(4),
            interestAmount: entry.interestAmount.toFixed(4),
            extraPrincipal: entry.extraPrincipal.toFixed(4),
            balanceAfter: entry.balanceAfter.toFixed(4),
          })),
        );
      }

      set.status = 201;

      emitAudit({
        type: "myfi.loan.created",
        organizationId: body.bookId,
        actor: { id: "unknown" },
        resource: { type: "loan", id: loan.id, name: loan.name },
        data: { bookId: body.bookId },
      });

      return { loan, scheduleCount: schedule.length };
    },
    {
      body: t.Object({
        bookId: t.String(),
        name: t.String(),
        liabilityAccountId: t.String(),
        interestAccountId: t.String(),
        paymentAccountId: t.String(),
        originalPrincipal: t.String(),
        annualRate: t.String(),
        termMonths: t.Number(),
        startDate: t.String(),
        paymentDay: t.Number(),
        paymentAmount: t.Optional(t.String()),
        extraPrincipal: t.Optional(t.String()),
        notes: t.Optional(t.String()),
      }),
    },
  )
  .patch(
    "/:id",
    async ({ params, body, set, request }) => {
      const { id } = params;

      const [existing] = await dbPool
        .select()
        .from(loanTable)
        .where(eq(loanTable.id, id));

      if (!existing) {
        set.status = 404;
        return { error: "Loan not found" };
      }

      // Addressed by loan id, not a `bookId` field, so the global middleware
      // does not guard it: require editor on the loan's own book
      const auth = await authorizeBook(request, existing.bookId, "editor", set);
      if (!auth) return { error: "Forbidden" };

      const updates: Record<string, unknown> = {};
      if (body.name !== undefined) updates.name = body.name;
      if (body.notes !== undefined) updates.notes = body.notes;
      if (body.paymentAmount !== undefined)
        updates.paymentAmount = body.paymentAmount;
      if (body.extraPrincipal !== undefined)
        updates.extraPrincipal = body.extraPrincipal;
      if (body.status !== undefined) updates.status = body.status;
      updates.updatedAt = new Date().toISOString();

      const [loan] = await dbPool
        .update(loanTable)
        .set(updates)
        .where(eq(loanTable.id, id))
        .returning();

      // Regenerate schedule if payment terms changed
      const paymentChanged =
        body.paymentAmount !== undefined || body.extraPrincipal !== undefined;

      if (paymentChanged) {
        // Delete all scheduled (unposted) entries
        await dbPool
          .delete(amortizationEntryTable)
          .where(
            and(
              eq(amortizationEntryTable.loanId, id),
              eq(amortizationEntryTable.status, "scheduled"),
            ),
          );

        // Find the last posted entry to get remaining balance
        const [lastPosted] = await dbPool
          .select()
          .from(amortizationEntryTable)
          .where(
            and(
              eq(amortizationEntryTable.loanId, id),
              eq(amortizationEntryTable.status, "posted"),
            ),
          )
          .orderBy(desc(amortizationEntryTable.sequenceNumber))
          .limit(1);

        const remainingBalance = lastPosted
          ? Number(lastPosted.balanceAfter)
          : Number(loan.originalPrincipal);
        const lastSequence = lastPosted ? lastPosted.sequenceNumber : 0;
        const remainingTerm = loan.termMonths - lastSequence;

        if (remainingBalance > 0.005 && remainingTerm > 0) {
          const schedule = calculateSchedule({
            principal: remainingBalance,
            annualRate: Number(loan.annualRate),
            termMonths: remainingTerm,
            startDate: loan.startDate,
            paymentDay: loan.paymentDay,
            paymentAmount: loan.paymentAmount
              ? Number(loan.paymentAmount)
              : null,
            extraPrincipal: loan.extraPrincipal
              ? Number(loan.extraPrincipal)
              : undefined,
          });

          if (schedule.length > 0) {
            await dbPool.insert(amortizationEntryTable).values(
              schedule.map((entry) => ({
                loanId: id,
                // Offset sequence numbers to continue from last posted
                sequenceNumber: lastSequence + entry.sequenceNumber,
                dueDate: entry.dueDate,
                paymentAmount: entry.paymentAmount.toFixed(4),
                principalAmount: entry.principalAmount.toFixed(4),
                interestAmount: entry.interestAmount.toFixed(4),
                extraPrincipal: entry.extraPrincipal.toFixed(4),
                balanceAfter: entry.balanceAfter.toFixed(4),
              })),
            );
          }
        }
      }

      emitAudit({
        type: "myfi.loan.updated",
        organizationId: existing.bookId,
        actor: { id: auth.userId },
        resource: { type: "loan", id: loan.id, name: loan.name },
        data: { updatedFields: Object.keys(updates) },
      });

      return { loan };
    },
    {
      params: t.Object({ id: t.String() }),
      body: t.Object({
        name: t.Optional(t.String()),
        notes: t.Optional(t.String()),
        paymentAmount: t.Optional(t.String()),
        extraPrincipal: t.Optional(t.String()),
        status: t.Optional(t.String()),
      }),
    },
  )
  .delete(
    "/:id",
    async ({ params, set, request }) => {
      const { id } = params;

      const [loan] = await dbPool
        .select()
        .from(loanTable)
        .where(eq(loanTable.id, id));

      if (!loan) {
        set.status = 404;
        return { error: "Loan not found" };
      }

      // Addressed by loan id, not a `bookId` field, so the global middleware
      // does not guard it: require editor on the loan's own book
      const auth = await authorizeBook(request, loan.bookId, "editor", set);
      if (!auth) return { error: "Forbidden" };

      // Check for posted entries
      const [postedEntry] = await dbPool
        .select({ id: amortizationEntryTable.id })
        .from(amortizationEntryTable)
        .where(
          and(
            eq(amortizationEntryTable.loanId, id),
            eq(amortizationEntryTable.status, "posted"),
          ),
        )
        .limit(1);

      if (postedEntry) {
        set.status = 409;
        return { error: "Cannot delete loan with posted entries" };
      }

      await dbPool.delete(loanTable).where(eq(loanTable.id, id));

      emitAudit({
        type: "myfi.loan.deleted",
        organizationId: loan.bookId,
        actor: { id: auth.userId },
        resource: { type: "loan", id: loan.id, name: loan.name },
      });

      return { success: true };
    },
    {
      params: t.Object({ id: t.String() }),
    },
  )
  .get(
    "/:id/schedule",
    async ({ params, set, request }) => {
      const { id } = params;

      const [loan] = await dbPool
        .select({ id: loanTable.id, bookId: loanTable.bookId })
        .from(loanTable)
        .where(eq(loanTable.id, id));

      if (!loan) {
        set.status = 404;
        return { error: "Loan not found" };
      }

      // Addressed by loan id, not a `bookId` field, so the global middleware
      // does not guard it: require viewer on the loan's own book
      const auth = await authorizeBook(request, loan.bookId, "viewer", set);
      if (!auth) return { error: "Forbidden" };

      const schedule = await dbPool
        .select()
        .from(amortizationEntryTable)
        .where(eq(amortizationEntryTable.loanId, id))
        .orderBy(amortizationEntryTable.sequenceNumber);

      return { schedule };
    },
    {
      params: t.Object({ id: t.String() }),
    },
  )
  .post(
    "/:id/payoff",
    async ({ params, body, set, request }) => {
      const { id } = params;

      const [loan] = await dbPool
        .select()
        .from(loanTable)
        .where(eq(loanTable.id, id));

      if (!loan) {
        set.status = 404;
        return { error: "Loan not found" };
      }

      // Addressed by loan id and posts journal entries: gate on book access
      // before revealing anything about the loan
      const auth = await authorizeBook(request, loan.bookId, "editor", set);
      if (!auth) return { error: "Forbidden" };

      if (loan.status === "paid_off") {
        set.status = 409;
        return { error: "Loan is already paid off" };
      }

      const currentBalance = await getCurrentBalance(loan);
      const payoffAmount = Number(body.payoffAmount);
      if (Number.isNaN(payoffAmount) || payoffAmount <= 0) {
        set.status = 400;
        return { error: "payoffAmount must be a positive number" };
      }

      // The payoff posts to this account, so it must be in the loan's book
      const foreign = await findForeignBookRef(loan.bookId, {
        account: [body.payoffAccountId],
      });
      if (foreign) {
        set.status = 400;
        return { error: `${foreign} not found in this book` };
      }

      // Posting the payoff writes to the ledger, so refuse a closed period
      if (await isPeriodLocked(loan.bookId, body.payoffDate)) {
        set.status = 409;
        return { error: "Cannot post a loan payoff in a closed period" };
      }

      // A settlement (payoff below the balance) books the forgiven difference
      // to an equity account, so resolve one (preferring owners' equity)
      const equityAccounts = await dbPool
        .select({ id: accountTable.id, subType: accountTable.subType })
        .from(accountTable)
        .where(
          and(
            eq(accountTable.bookId, loan.bookId),
            eq(accountTable.type, "equity"),
            eq(accountTable.isPlaceholder, false),
          ),
        );
      const equityAccountId =
        (
          equityAccounts.find((a) => a.subType === "owners_equity") ??
          equityAccounts[0]
        )?.id ?? null;

      const payoffLines = buildLoanPayoffLines({
        liabilityAccountId: loan.liabilityAccountId,
        interestAccountId: loan.interestAccountId,
        paymentAccountId: body.payoffAccountId,
        equityAccountId,
        currentBalance,
        payoffAmount,
      });
      if (!payoffLines) {
        set.status = 400;
        return {
          error:
            "Settling below the balance needs an equity account to record the forgiveness",
        };
      }

      const { journalEntry, updatedLoan } = await dbPool.transaction(
        async (tx) => {
          const payoffDate = `${body.payoffDate}T00:00:00.000000+00`;

          const [entry] = await tx
            .insert(journalEntryTable)
            .values({
              bookId: loan.bookId,
              date: payoffDate,
              memo: `Loan payoff: ${loan.name}`,
              source: "amortization",
              sourceReferenceId: `${loan.id}:payoff`,
              isReviewed: true,
            } satisfies InferInsertModel<typeof journalEntryTable>)
            .returning();

          await tx.insert(journalLineTable).values(
            payoffLines.map(
              (line) =>
                ({
                  journalEntryId: entry.id,
                  ...line,
                }) satisfies InferInsertModel<typeof journalLineTable>,
            ),
          );

          await tx.insert(reconciliationQueueTable).values({
            bookId: loan.bookId,
            journalEntryId: entry.id,
            status: "approved",
            categorizationSource: "rule",
            confidence: "1.00",
            priority: 0,
            periodYear: periodFromDate(body.payoffDate).year,
            periodMonth: periodFromDate(body.payoffDate).month,
          } satisfies InferInsertModel<typeof reconciliationQueueTable>);

          // Mark remaining scheduled entries as skipped
          await tx
            .update(amortizationEntryTable)
            .set({ status: "skipped" })
            .where(
              and(
                eq(amortizationEntryTable.loanId, id),
                eq(amortizationEntryTable.status, "scheduled"),
              ),
            );

          // Mark loan as paid off
          const [updated] = await tx
            .update(loanTable)
            .set({
              status: "paid_off",
              updatedAt: new Date().toISOString(),
            })
            .where(eq(loanTable.id, id))
            .returning();

          return { journalEntry: entry, updatedLoan: updated };
        },
      );

      emitAudit({
        type: "myfi.loan.paid_off",
        organizationId: loan.bookId,
        actor: { id: auth.userId },
        resource: { type: "loan", id: loan.id, name: loan.name },
        data: {
          payoffDate: body.payoffDate,
          payoffAmount: body.payoffAmount,
          remainingBalance: currentBalance,
        },
      });

      return { loan: updatedLoan, journalEntry };
    },
    {
      params: t.Object({ id: t.String() }),
      body: t.Object({
        payoffDate: t.String(),
        payoffAmount: t.String(),
        payoffAccountId: t.String(),
      }),
    },
  )
  .post(
    "/run-amortization",
    async ({ body }) => {
      // Lazy import: postAmortization pulls the audit/CloudEvents chain, and
      // statically importing it alongside another async-init module here makes
      // bun's bundler emit an undefined __promiseAll helper (see Dockerfile guard)
      const { default: postAmortization } = await import(
        "lib/amortization/postAmortization"
      );
      const result = await postAmortization(body.bookId, body.year, body.month);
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

export { getCurrentBalance };
export default loanRoutes;
