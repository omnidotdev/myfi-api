import { readFileSync } from "node:fs";

import { cors } from "@elysiajs/cors";
import { yoga } from "@elysiajs/graphql-yoga";
import { useParserCache } from "@envelop/parser-cache";
import { useValidationCache } from "@envelop/validation-cache";
import { useDisableIntrospection } from "@graphql-yoga/plugin-disable-introspection";
import { and, desc, eq, sql } from "drizzle-orm";
import { Elysia, t } from "elysia";
import { schema } from "generated/graphql/schema.executable";
import { useGrafast } from "grafast/envelop";

import accountExportRoutes from "lib/accountExport/accountExportRoutes";
import bankDepositRoutes from "lib/banking/bankDepositRoutes";
import billRoutes from "lib/billing/billRoutes";
import startBookAccessSweep from "lib/books/bookAccessSweep";
import generateBudgetTracking from "lib/budgets/budgetTracking";
import bundleRoutes from "lib/bundles/bundleRoutes";
import { runMonthlyClose } from "lib/close";
import startScheduledClose from "lib/close/scheduledClose";
import runYearEndClose from "lib/close/yearEndClose";
import appConfig from "lib/config/app.config";
import {
  CORS_ALLOWED_ORIGINS,
  INTERNAL_JOB_TOKEN,
  PORT,
  isDevEnv,
  isProdEnv,
  validateEnv,
} from "lib/config/env.config";
import creditMemoRoutes from "lib/creditMemo/creditMemoRoutes";
import { cryptoRoutes, lotRoutes } from "lib/crypto";
import customFieldRoutes from "lib/customFields/customFieldRoutes";
import { dbPool, pgPool } from "lib/db/db";
import {
  amortizationEntryTable,
  bookTable,
  loanTable,
  netWorthSnapshotTable,
} from "lib/db/schema";
import { decryptToken } from "lib/encryption/tokenEncryption";
import estimateRoutes from "lib/estimates/estimateRoutes";
import formTemplateRoutes from "lib/formTemplates/formTemplateRoutes";
import createGraphqlContext from "lib/graphql/createGraphqlContext";
import {
  armorPlugin,
  authenticationPlugin,
  denySensitiveFieldsPlugin,
  tenantScopePlugin,
} from "lib/graphql/plugins";
import idpWebhook from "lib/idp/idpWebhook";
import importRoutes from "lib/import/importRoutes";
import profileRoutes from "lib/import/profileRoutes";
import inventoryRoutes from "lib/inventory/inventoryRoutes";
import invoiceRoutes from "lib/invoicing/invoiceRoutes";
import describeError from "lib/logging/describeError";
import publicMessage from "lib/logging/publicMessage";
import safeYogaLogger from "lib/logging/safeYogaLogger";
import { mantleWebhook } from "lib/mantle";
import authMiddleware from "lib/middleware/auth.middleware";
import bookAccessMiddleware from "lib/middleware/bookAccess.middleware";
import migrationRoutes from "lib/migration/migrationRoutes";
import {
  computeNetWorth,
  saveNetWorthSnapshot,
} from "lib/netWorth/netWorthService";
import ofxRoutes from "lib/ofx/ofxRoutes";
import { payrollCallbackRoute, payrollRoutes } from "lib/payroll";
import plaidRoutes from "lib/plaid/plaidRoutes";
import startScheduledSync from "lib/plaid/scheduledSync";
import priceLevelRoutes from "lib/pricing/priceLevelRoutes";
import purchaseOrderRoutes from "lib/purchasing/purchaseOrderRoutes";
import recurringRoutes from "lib/recurring/recurringRoutes";
import startScheduledRecurring from "lib/recurring/scheduledRecurring";
import recurringInvoiceRoutes from "lib/recurringInvoice/recurringInvoiceRoutes";
import startScheduledRecurringInvoices from "lib/recurringInvoice/scheduledRecurringInvoices";
import {
  EXPORT_FORMATS,
  exportReport,
  generateApAging,
  generateArAging,
  generateBalanceSheet,
  generateCashFlow,
  generateComparativeBalanceSheet,
  generateComparativeProfitAndLoss,
  generateGeneralLedger,
  generatePayrollSummary,
  generateProfitAndLoss,
  generateProjectPnl,
  generateProjectSummary,
  generateSalesTaxReport,
  generateStatementOfEquity,
  generateTrialBalance,
  getSalesByState,
} from "lib/reports";
import savedReportRoutes from "lib/reports/savedReportRoutes";
import accountRoutes from "lib/routes/accountRoutes";
import attachmentRoutes from "lib/routes/attachmentRoutes";
import bookAccessRoutes from "lib/routes/bookAccessRoutes";
import bookExportRoutes from "lib/routes/bookExportRoutes";
import bookRoutes from "lib/routes/bookRoutes";
import budgetRoutes from "lib/routes/budgetRoutes";
import categorizationRuleRoutes from "lib/routes/categorizationRuleRoutes";
import categorizationSuggestRoutes from "lib/routes/categorizationSuggestRoutes";
import closeReviewRoutes from "lib/routes/closeReviewRoutes";
import connectionRoutes from "lib/routes/connectionRoutes";
import customerRoutes from "lib/routes/customerRoutes";
import dashboardRoutes from "lib/routes/dashboardRoutes";
import debtRoutes from "lib/routes/debtRoutes";
import documentRoutes from "lib/routes/documentRoutes";
import fixedAssetRoutes from "lib/routes/fixedAssetRoutes";
import journalRoutes from "lib/routes/journalRoutes";
import loanRoutes, { getCurrentBalance } from "lib/routes/loanRoutes";
import mappingRoutes from "lib/routes/mappingRoutes";
import mileageRoutes from "lib/routes/mileageRoutes";
import orgDataRoutes from "lib/routes/orgDataRoutes";
import periodRoutes from "lib/routes/periodRoutes";
import projectRoutes from "lib/routes/projectRoutes";
import rdExpenseRoutes from "lib/routes/rdExpenseRoutes";
import reconciliationRoutes from "lib/routes/reconciliationRoutes";
import savingsRoutes from "lib/routes/savingsRoutes";
import statementReconciliationRoutes from "lib/routes/statementReconciliationRoutes";
import tagRoutes from "lib/routes/tagRoutes";
import taxJurisdictionRoutes from "lib/routes/taxJurisdictionRoutes";
import trackingCategoryRoutes from "lib/routes/trackingCategoryRoutes";
import vendorRoutes from "lib/routes/vendorRoutes";
import {
  detectRecurringTransactions,
  getSpendingByCategory,
  getSpendingTrends,
  getVendorSpend,
} from "lib/spending";
import {
  calculateDelawareFranchiseTax,
  generate1099Nec,
  generate1099NecIrisCsv,
  generateForm8949,
  generateQuarterlyEstimates,
  generateRdCredit,
  generateScheduleC,
  generateTaxLossHarvesting,
  maskForm1099NecReport,
} from "lib/tax";
import timeEntryRoutes from "lib/timeTracking/timeEntryRoutes";
import vendorCreditRoutes from "lib/vendorCredit/vendorCreditRoutes";

import type { ExportFormat } from "lib/reports";

// Fail loudly at startup if the required environment is missing or malformed,
// rather than booting healthy and 500ing on the first request that needs it
validateEnv();

const commit = (() => {
  try {
    return readFileSync("/app/.git-sha", "utf-8").trim();
  } catch {
    return "unknown";
  }
})();

// Signed inbound webhooks (Mantle invoicing events, Gatekeeper identity events)
// and Gatekeeper's account export call share one mount, ahead of the user auth
// boundary: each authenticates the caller with its own shared secret and
// accepts no user token. The root mount chain below sits at TypeScript's
// type-instantiation-depth limit, so the group keeps the Mantle webhook's own
// type and the chain typechecks exactly as before the identity webhook joined
const publicWebhooks = new Elysia()
  .use(mantleWebhook)
  .use(idpWebhook)
  .use(accountExportRoutes) as unknown as typeof mantleWebhook;

/**
 * Elysia server.
 */
// Group the connection and organization-data routes under one unprefixed plugin
// so the root app's mount chain gains no extra link (each child keeps its own
// absolute prefix). Adding a separate root-level mount tips the whole builder
// past TypeScript's type-instantiation-depth limit
const connectionAndOrgRoutes = new Elysia()
  .use(connectionRoutes)
  .use(orgDataRoutes)
  .use(vendorCreditRoutes)
  .use(purchaseOrderRoutes)
  .use(recurringInvoiceRoutes)
  .use(bankDepositRoutes)
  .use(trackingCategoryRoutes)
  .use(customFieldRoutes)
  .use(priceLevelRoutes)
  .use(timeEntryRoutes)
  .use(bundleRoutes)
  .use(savedReportRoutes)
  .use(formTemplateRoutes);

const app = new Elysia()
  .onAfterHandle(({ set }) => {
    set.headers["X-Content-Type-Options"] = "nosniff";
    set.headers["X-Frame-Options"] = "DENY";
    set.headers["X-XSS-Protection"] = "1; mode=block";
    set.headers["Referrer-Policy"] = "strict-origin-when-cross-origin";
  })
  .use(
    cors({
      origin: CORS_ALLOWED_ORIGINS?.split(",") ?? [],
      methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    }),
  )
  .get("/health", () => ({
    status: "ok",
    timestamp: Date.now(),
    service: appConfig.name,
    commit,
  }))
  .get("/ready", async ({ set }) => {
    try {
      await dbPool.execute(sql`SELECT 1`);

      return {
        status: "ready",
        database: "connected",
        timestamp: Date.now(),
      };
    } catch {
      set.status = 503;
      return {
        status: "not ready",
        database: "disconnected",
        timestamp: Date.now(),
      };
    }
  })
  // Public (no auth)
  .use(publicWebhooks)
  .use(payrollCallbackRoute)
  // GraphQL (has its own @envelop/generic-auth plugin)
  .use(
    yoga({
      schema,
      context: createGraphqlContext,
      graphiql: isDevEnv,
      // without the messages of the errors it masks
      logging: safeYogaLogger,
      plugins: [
        ...armorPlugin,
        authenticationPlugin,
        denySensitiveFieldsPlugin,
        tenantScopePlugin,
        isProdEnv && useDisableIntrospection(),
        useParserCache(),
        useValidationCache(),
        useGrafast(),
      ],
    }),
  )
  // Auth boundary
  .use(authMiddleware)
  // Book access authorization (checks book_access table for role-based permissions)
  .use(bookAccessMiddleware)
  // Protected routes
  .use(plaidRoutes)
  .use(cryptoRoutes)
  .use(lotRoutes)
  .use(bookRoutes)
  .use(bookExportRoutes)
  .use(bookAccessRoutes)
  .use(accountRoutes)
  .use(journalRoutes)
  .use(budgetRoutes)
  .use(savingsRoutes)
  .use(reconciliationRoutes)
  .use(statementReconciliationRoutes)
  .use(connectionAndOrgRoutes)
  .use(mappingRoutes)
  .use(mileageRoutes)
  .use(categorizationRuleRoutes)
  .use(categorizationSuggestRoutes)
  .use(dashboardRoutes)
  .use(fixedAssetRoutes)
  .use(loanRoutes)
  .use(debtRoutes)
  .use(attachmentRoutes)
  .use(documentRoutes)
  .use(importRoutes)
  .use(invoiceRoutes)
  .use(billRoutes)
  .use(creditMemoRoutes)
  .use(estimateRoutes)
  .use(inventoryRoutes)
  .use(recurringRoutes)
  .use(migrationRoutes)
  .use(profileRoutes)
  .use(ofxRoutes)
  .use(periodRoutes)
  .use(closeReviewRoutes)
  .use(projectRoutes)
  .use(rdExpenseRoutes)
  .use(tagRoutes)
  .use(taxJurisdictionRoutes)
  .use(customerRoutes)
  .use(vendorRoutes)
  .use(payrollRoutes)
  // Report REST endpoints
  .get("/api/reports/profit-and-loss", async ({ query }) => {
    const { bookId, startDate, endDate } = query;
    if (!bookId || !startDate || !endDate) {
      return new Response(
        JSON.stringify({
          error: "bookId, startDate, and endDate are required",
        }),
        { status: 400, headers: { "Content-Type": "application/json" } },
      );
    }
    const tagIds = query.tagIds
      ? query.tagIds.split(",").filter(Boolean)
      : undefined;
    const projectIds = query.projectIds
      ? query.projectIds.split(",").filter(Boolean)
      : undefined;
    const trackingCategoryIds = query.trackingCategoryIds
      ? query.trackingCategoryIds.split(",").filter(Boolean)
      : undefined;
    return generateProfitAndLoss({
      bookId,
      startDate,
      endDate,
      tagIds,
      projectIds,
      trackingCategoryIds,
      basis: query.basis === "cash" ? "cash" : "accrual",
    });
  })
  .get("/api/reports/balance-sheet", async ({ query }) => {
    const { bookId, asOfDate } = query;
    if (!bookId || !asOfDate) {
      return new Response(
        JSON.stringify({ error: "bookId and asOfDate are required" }),
        { status: 400, headers: { "Content-Type": "application/json" } },
      );
    }
    const tagIds = query.tagIds
      ? query.tagIds.split(",").filter(Boolean)
      : undefined;
    const projectIds = query.projectIds
      ? query.projectIds.split(",").filter(Boolean)
      : undefined;
    return generateBalanceSheet({
      bookId,
      asOfDate,
      tagIds,
      projectIds,
      basis: query.basis === "cash" ? "cash" : "accrual",
    });
  })
  .get("/api/reports/comparative-profit-and-loss", async ({ query }) => {
    const { bookId, startDate, endDate, priorStartDate, priorEndDate } = query;
    if (!bookId || !startDate || !endDate || !priorStartDate || !priorEndDate) {
      return new Response(
        JSON.stringify({
          error:
            "bookId, startDate, endDate, priorStartDate, and priorEndDate are required",
        }),
        { status: 400, headers: { "Content-Type": "application/json" } },
      );
    }
    const tagIds = query.tagIds
      ? query.tagIds.split(",").filter(Boolean)
      : undefined;
    return generateComparativeProfitAndLoss({
      bookId,
      startDate,
      endDate,
      priorStartDate,
      priorEndDate,
      tagIds,
    });
  })
  .get("/api/reports/comparative-balance-sheet", async ({ query }) => {
    const { bookId, asOfDate, priorAsOfDate } = query;
    if (!bookId || !asOfDate || !priorAsOfDate) {
      return new Response(
        JSON.stringify({
          error: "bookId, asOfDate, and priorAsOfDate are required",
        }),
        { status: 400, headers: { "Content-Type": "application/json" } },
      );
    }
    const tagIds = query.tagIds
      ? query.tagIds.split(",").filter(Boolean)
      : undefined;
    return generateComparativeBalanceSheet({
      bookId,
      asOfDate,
      priorAsOfDate,
      tagIds,
    });
  })
  .get("/api/reports/trial-balance", async ({ query }) => {
    const { bookId, startDate, endDate } = query;
    if (!bookId || !startDate || !endDate) {
      return new Response(
        JSON.stringify({
          error: "bookId, startDate, and endDate are required",
        }),
        { status: 400, headers: { "Content-Type": "application/json" } },
      );
    }
    const tagIds = query.tagIds
      ? query.tagIds.split(",").filter(Boolean)
      : undefined;
    const projectIds = query.projectIds
      ? query.projectIds.split(",").filter(Boolean)
      : undefined;
    return generateTrialBalance({
      bookId,
      startDate,
      endDate,
      tagIds,
      projectIds,
    });
  })
  .get("/api/reports/cash-flow", async ({ query }) => {
    const { bookId, startDate, endDate } = query;
    if (!bookId || !startDate || !endDate) {
      return new Response(
        JSON.stringify({
          error: "bookId, startDate, and endDate are required",
        }),
        { status: 400, headers: { "Content-Type": "application/json" } },
      );
    }
    const tagIds = query.tagIds
      ? query.tagIds.split(",").filter(Boolean)
      : undefined;
    const projectIds = query.projectIds
      ? query.projectIds.split(",").filter(Boolean)
      : undefined;
    return generateCashFlow({ bookId, startDate, endDate, tagIds, projectIds });
  })
  .get("/api/reports/statement-of-equity", async ({ query }) => {
    const { bookId, startDate, endDate } = query;
    if (!bookId || !startDate || !endDate) {
      return new Response(
        JSON.stringify({
          error: "bookId, startDate, and endDate are required",
        }),
        { status: 400, headers: { "Content-Type": "application/json" } },
      );
    }
    return generateStatementOfEquity({ bookId, startDate, endDate });
  })
  .get("/api/reports/general-ledger", async ({ query }) => {
    const { bookId, accountId, startDate, endDate } = query;
    if (!bookId || !accountId || !startDate || !endDate) {
      return new Response(
        JSON.stringify({
          error: "bookId, accountId, startDate, and endDate are required",
        }),
        { status: 400, headers: { "Content-Type": "application/json" } },
      );
    }
    const tagIds = query.tagIds
      ? query.tagIds.split(",").filter(Boolean)
      : undefined;
    const projectIds = query.projectIds
      ? query.projectIds.split(",").filter(Boolean)
      : undefined;
    return generateGeneralLedger({
      bookId,
      accountId,
      startDate,
      endDate,
      tagIds,
      projectIds,
    });
  })
  .get("/api/reports/sales-tax", async ({ query }) => {
    const { bookId, year } = query;
    if (!bookId || !year) {
      return new Response(
        JSON.stringify({ error: "bookId and year are required" }),
        { status: 400, headers: { "Content-Type": "application/json" } },
      );
    }
    return generateSalesTaxReport({
      bookId,
      year: Number.parseInt(year, 10),
      jurisdictionId: query.jurisdictionId || undefined,
    });
  })
  .get("/api/reports/sales-by-state", async ({ query }) => {
    const { bookId, year } = query;
    if (!bookId || !year) {
      return new Response(
        JSON.stringify({ error: "bookId and year are required" }),
        { status: 400, headers: { "Content-Type": "application/json" } },
      );
    }
    return getSalesByState({
      bookId,
      year: Number.parseInt(year, 10),
      thresholdAmount: query.thresholdAmount
        ? Number.parseFloat(query.thresholdAmount)
        : undefined,
      thresholdTransactions: query.thresholdTransactions
        ? Number.parseInt(query.thresholdTransactions, 10)
        : undefined,
    });
  })
  .get("/api/reports/payroll", async ({ query }) => {
    const { bookId, year } = query;
    if (!bookId || !year) {
      return new Response(
        JSON.stringify({ error: "bookId and year are required" }),
        { status: 400, headers: { "Content-Type": "application/json" } },
      );
    }
    return generatePayrollSummary({
      bookId,
      year: Number.parseInt(year, 10),
    });
  })
  .get("/api/reports/project-pnl", async ({ query }) => {
    const { bookId, projectId, startDate, endDate } = query;
    if (!bookId || !projectId) {
      return new Response(
        JSON.stringify({ error: "bookId and projectId are required" }),
        { status: 400, headers: { "Content-Type": "application/json" } },
      );
    }
    return generateProjectPnl({ bookId, projectId, startDate, endDate });
  })
  .get("/api/reports/project-summary", async ({ query }) => {
    const { bookId } = query;
    if (!bookId) {
      return new Response(JSON.stringify({ error: "bookId is required" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }
    return generateProjectSummary(bookId);
  })
  .get("/api/reports/ap-aging", async ({ query }) => {
    const { bookId, asOfDate } = query;
    if (!bookId || !asOfDate) {
      return new Response(
        JSON.stringify({
          error: "bookId and asOfDate are required",
        }),
        {
          status: 400,
          headers: { "Content-Type": "application/json" },
        },
      );
    }
    return generateApAging({ bookId, asOfDate });
  })
  .get("/api/reports/ar-aging", async ({ query }) => {
    const { bookId, asOfDate } = query;
    if (!bookId || !asOfDate) {
      return new Response(
        JSON.stringify({
          error: "bookId and asOfDate are required",
        }),
        {
          status: 400,
          headers: { "Content-Type": "application/json" },
        },
      );
    }
    return generateArAging({ bookId, asOfDate });
  })
  .get("/api/reports/loan-summary", async ({ query }) => {
    const { bookId } = query;
    if (!bookId) {
      return new Response(JSON.stringify({ error: "bookId is required" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }

    const loans = await dbPool
      .select()
      .from(loanTable)
      .where(eq(loanTable.bookId, bookId));

    const summaries = await Promise.all(
      loans.map(async (loan) => {
        const currentBalance = await getCurrentBalance(loan);

        // Total interest paid (from posted entries)
        const [paidResult] = await dbPool
          .select({
            total: sql<string>`coalesce(sum(${amortizationEntryTable.interestAmount}::numeric), 0)`,
          })
          .from(amortizationEntryTable)
          .where(
            and(
              eq(amortizationEntryTable.loanId, loan.id),
              eq(amortizationEntryTable.status, "posted"),
            ),
          );
        const totalInterestPaid = Number(paidResult?.total ?? 0);

        // Total interest remaining (from scheduled entries)
        const [remainingResult] = await dbPool
          .select({
            total: sql<string>`coalesce(sum(${amortizationEntryTable.interestAmount}::numeric), 0)`,
          })
          .from(amortizationEntryTable)
          .where(
            and(
              eq(amortizationEntryTable.loanId, loan.id),
              eq(amortizationEntryTable.status, "scheduled"),
            ),
          );
        const totalInterestRemaining = Number(remainingResult?.total ?? 0);

        // Next payment (first scheduled entry)
        const [nextPayment] = await dbPool
          .select()
          .from(amortizationEntryTable)
          .where(
            and(
              eq(amortizationEntryTable.loanId, loan.id),
              eq(amortizationEntryTable.status, "scheduled"),
            ),
          )
          .orderBy(amortizationEntryTable.sequenceNumber)
          .limit(1);

        return {
          ...loan,
          currentBalance,
          totalInterestPaid,
          totalInterestRemaining,
          nextPayment: nextPayment ?? null,
        };
      }),
    );

    return { loans: summaries };
  })
  .get("/api/budgets/tracking", async ({ query }) => {
    const { bookId, period } = query;
    if (!bookId) {
      return new Response(JSON.stringify({ error: "bookId is required" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }
    return generateBudgetTracking({ bookId, period });
  })
  // Spending analysis endpoints
  .get("/api/spending/categories", async ({ query }) => {
    const { bookId, startDate, endDate } = query;
    if (!bookId || !startDate || !endDate) {
      return new Response(
        JSON.stringify({
          error: "bookId, startDate, and endDate are required",
        }),
        { status: 400, headers: { "Content-Type": "application/json" } },
      );
    }
    return getSpendingByCategory({ bookId, startDate, endDate });
  })
  .get("/api/spending/trends", async ({ query }) => {
    const { bookId, months } = query;
    if (!bookId) {
      return new Response(JSON.stringify({ error: "bookId is required" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }
    return getSpendingTrends({
      bookId,
      months: months ? Number.parseInt(months, 10) : 12,
    });
  })
  .get("/api/spending/recurring", async ({ query }) => {
    const { bookId } = query;
    if (!bookId) {
      return new Response(JSON.stringify({ error: "bookId is required" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }
    return detectRecurringTransactions({ bookId });
  })
  .get("/api/spending/vendors", async ({ query }) => {
    const { bookId, startDate, endDate } = query;
    if (!bookId || !startDate || !endDate) {
      return new Response(
        JSON.stringify({
          error: "bookId, startDate, and endDate are required",
        }),
        { status: 400, headers: { "Content-Type": "application/json" } },
      );
    }
    return getVendorSpend({ bookId, startDate, endDate });
  })
  // Net worth endpoints
  .get("/api/net-worth", async ({ query }) => {
    const { bookId } = query;
    if (!bookId) {
      return new Response(JSON.stringify({ error: "bookId is required" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }
    return computeNetWorth({ bookId });
  })
  .post(
    "/api/net-worth/snapshot",
    async ({ body }) => {
      return saveNetWorthSnapshot({ bookId: body.bookId });
    },
    {
      body: t.Object({ bookId: t.String() }),
    },
  )
  .get("/api/net-worth/history", async ({ query }) => {
    const { bookId, limit } = query;
    if (!bookId) {
      return new Response(JSON.stringify({ error: "bookId is required" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }
    const take = limit ? Number.parseInt(limit, 10) : 24;
    const snapshots = await dbPool
      .select()
      .from(netWorthSnapshotTable)
      .where(eq(netWorthSnapshotTable.bookId, bookId))
      .orderBy(desc(netWorthSnapshotTable.date))
      .limit(take);
    return { snapshots: snapshots.reverse() };
  })
  // Tax report endpoints
  .get("/api/tax/1099-nec", async ({ query }) => {
    const { bookId, year } = query;
    if (!bookId || !year) {
      return new Response(
        JSON.stringify({ error: "bookId and year are required" }),
        { status: 400, headers: { "Content-Type": "application/json" } },
      );
    }
    // Mask recipient TINs; full TINs are only emitted by the IRIS CSV export
    const report = await generate1099Nec({
      bookId,
      year: Number.parseInt(year, 10),
    });
    return maskForm1099NecReport(report);
  })
  .get("/api/tax/1099-nec/iris-csv", async ({ query, set }) => {
    const { bookId, year } = query;
    if (!bookId || !year) {
      return new Response(
        JSON.stringify({ error: "bookId and year are required" }),
        { status: 400, headers: { "Content-Type": "application/json" } },
      );
    }

    const [book] = await dbPool
      .select()
      .from(bookTable)
      .where(eq(bookTable.id, bookId));
    if (!book) {
      return new Response(JSON.stringify({ error: "Book not found" }), {
        status: 404,
        headers: { "Content-Type": "application/json" },
      });
    }

    const report = await generate1099Nec({
      bookId,
      year: Number.parseInt(year, 10),
    });

    let ein: string | null = null;
    if (book.ein) {
      try {
        ein = decryptToken(book.ein);
      } catch {
        ein = null;
      }
    }

    const csv = generate1099NecIrisCsv(report, {
      ein,
      name: book.legalName ?? book.name,
      address: book.address,
      city: book.city,
      state: book.state,
      zip: book.zip,
      phone: book.phone,
    });

    set.headers["Content-Type"] = "text/csv";
    set.headers["Content-Disposition"] =
      `attachment; filename="1099-nec-iris-${year}.csv"`;
    return csv;
  })
  .get("/api/tax/schedule-c", async ({ query }) => {
    const { bookId, year } = query;
    if (!bookId || !year) {
      return new Response(
        JSON.stringify({ error: "bookId and year are required" }),
        { status: 400, headers: { "Content-Type": "application/json" } },
      );
    }
    return generateScheduleC({ bookId, year: Number.parseInt(year, 10) });
  })
  .get("/api/tax/form-8949", async ({ query }) => {
    const { bookId, year } = query;
    if (!bookId || !year) {
      return new Response(
        JSON.stringify({ error: "bookId and year are required" }),
        { status: 400, headers: { "Content-Type": "application/json" } },
      );
    }
    return generateForm8949({ bookId, year: Number.parseInt(year, 10) });
  })
  .get("/api/tax/quarterly-estimates", async ({ query }) => {
    const { bookId, year } = query;
    if (!bookId || !year) {
      return new Response(
        JSON.stringify({ error: "bookId and year are required" }),
        { status: 400, headers: { "Content-Type": "application/json" } },
      );
    }
    return generateQuarterlyEstimates({
      bookId,
      year: Number.parseInt(year, 10),
    });
  })
  .get("/api/tax/loss-harvesting", async ({ query }) => {
    const { bookId } = query;
    if (!bookId) {
      return new Response(JSON.stringify({ error: "bookId is required" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }
    return generateTaxLossHarvesting({ bookId });
  })
  .get("/api/tax/delaware-franchise-tax", async ({ query }) => {
    // bookId scopes access (each book files its own DE return); the remaining
    // inputs feed the pure calculator.
    const {
      bookId,
      authorizedShares,
      issuedShares,
      totalGrossAssets,
      parValuePerShare,
    } = query;
    if (
      !bookId ||
      !authorizedShares ||
      !issuedShares ||
      totalGrossAssets == null
    ) {
      return new Response(
        JSON.stringify({
          error:
            "bookId, authorizedShares, issuedShares and totalGrossAssets are required",
        }),
        { status: 400, headers: { "Content-Type": "application/json" } },
      );
    }
    return calculateDelawareFranchiseTax({
      authorizedShares: Number.parseInt(authorizedShares, 10),
      issuedShares: Number.parseInt(issuedShares, 10),
      totalGrossAssets: Number.parseFloat(totalGrossAssets),
      parValuePerShare: parValuePerShare
        ? Number.parseFloat(parValuePerShare)
        : 0,
    });
  })
  .get("/api/tax/rd-credit", async ({ query }) => {
    const { bookId, year } = query;
    if (!bookId || !year) {
      return new Response(
        JSON.stringify({ error: "bookId and year are required" }),
        { status: 400, headers: { "Content-Type": "application/json" } },
      );
    }
    return generateRdCredit({ bookId, year: Number.parseInt(year, 10) });
  })
  // Report export (HTML, CSV, XLSX, PDF)
  .get("/api/reports/export", async ({ query }) => {
    const { type, format, bookId } = query;

    if (!type || !format || !bookId) {
      return new Response(
        JSON.stringify({
          error: "type, format, and bookId are required",
        }),
        { status: 400, headers: { "Content-Type": "application/json" } },
      );
    }

    if (!EXPORT_FORMATS.includes(format as ExportFormat)) {
      return new Response(
        JSON.stringify({ error: "format must be html, csv, xlsx, or pdf" }),
        { status: 400, headers: { "Content-Type": "application/json" } },
      );
    }

    try {
      const tagIds = query.tagIds
        ? query.tagIds.split(",").filter(Boolean)
        : undefined;
      const projectIds = query.projectIds
        ? query.projectIds.split(",").filter(Boolean)
        : undefined;

      const result = await exportReport({
        type,
        format: format as ExportFormat,
        bookId,
        startDate: query.startDate,
        endDate: query.endDate,
        asOfDate: query.asOfDate,
        year: query.year,
        tagIds,
        projectId: query.projectId,
        projectIds,
        accountId: query.accountId,
        jurisdictionId: query.jurisdictionId,
        basis: query.basis === "cash" ? "cash" : undefined,
      });

      // content is a string (html/csv) or bytes (xlsx/pdf); the cast bridges the
      // TS lib variance between Uint8Array<ArrayBufferLike> and BlobPart
      const body = new Blob([result.content as BlobPart], {
        type: result.contentType,
      });

      return new Response(body, {
        status: 200,
        headers: {
          "Content-Type": result.contentType,
          "Content-Disposition": `attachment; filename="${result.filename}"`,
        },
      });
    } catch (err) {
      const message = publicMessage(err, "");
      if (!message)
        console.error("[export] report failed:", describeError(err));

      return new Response(
        JSON.stringify({ error: message || "Export failed" }),
        {
          status: message ? 400 : 500,
          headers: { "Content-Type": "application/json" },
        },
      );
    }
  })
  // Job trigger endpoints
  .post("/api/jobs/monthly-close", async ({ request, set }) => {
    // System-wide (all books), so gate behind an internal ops token rather than
    // letting any authenticated user trigger it. Scheduled runs go through the
    // in-process scheduler, not this endpoint. Fail closed if unconfigured
    if (
      !INTERNAL_JOB_TOKEN ||
      request.headers.get("x-internal-token") !== INTERNAL_JOB_TOKEN
    ) {
      set.status = 403;
      return { error: "Forbidden" };
    }

    const results = await runMonthlyClose();
    return { results };
  })
  .post("/api/jobs/year-end-close", async ({ query }) => {
    const { bookId, year } = query;
    if (!bookId || !year) {
      return new Response(
        JSON.stringify({
          error: "bookId and year are required",
        }),
        {
          status: 400,
          headers: { "Content-Type": "application/json" },
        },
      );
    }
    const result = await runYearEndClose({
      bookId,
      year: Number.parseInt(year, 10),
    });
    return { result };
  });

app.listen(PORT);

console.info(
  `🦊 ${appConfig.name} Elysia server running at ${app.server?.url.toString().slice(0, -1)}`,
);
console.info(
  `🧘 ${appConfig.name} GraphQL Yoga API running at ${app.server?.url}graphql`,
);

const stopSync = startScheduledSync();
const stopClose = startScheduledClose();
const stopRecurring = startScheduledRecurring();
const stopRecurringInvoices = startScheduledRecurringInvoices();
const stopBookAccessSweep = startBookAccessSweep();

/**
 * Graceful shutdown handler.
 */
const shutdown = async (signal: string) => {
  console.info(`[Server] Received ${signal}, shutting down gracefully...`);
  stopSync();
  stopClose();
  stopRecurring();
  stopRecurringInvoices();
  stopBookAccessSweep();
  app.stop();
  await pgPool.end();
  console.info("[Server] Shutdown complete");
  process.exit(0);
};

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
