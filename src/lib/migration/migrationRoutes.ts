import { Elysia, t } from "elysia";

import { findForeignBookRef } from "lib/books/bookReferences";
import describeError from "lib/logging/describeError";
import publicMessage from "lib/logging/publicMessage";
import {
  createAccountsForUnmatched,
  inferAccountType,
} from "./createMigrationAccounts";
import { importOpeningBalances } from "./importOpeningBalances";
import { parseTrialBalanceCsv } from "./parseTrialBalanceCsv";
import { resolveTrialBalanceAccounts } from "./resolveTrialBalanceAccounts";

import type { OpeningBalanceLine } from "./importOpeningBalances";

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const MONEY_SCALE = 10000;

/** Whether a set of debit/credit amounts balances in integer ten-thousandths */
const isBalanced = (rows: { debit: number; credit: number }[]): boolean => {
  let debitUnits = 0;
  let creditUnits = 0;
  for (const row of rows) {
    debitUnits += Math.round(row.debit * MONEY_SCALE);
    creditUnits += Math.round(row.credit * MONEY_SCALE);
  }
  return debitUnits === creditUnits;
};

/**
 * File-based QuickBooks migration routes.
 *
 * A customer exports their QuickBooks "Trial Balance" as CSV and uploads it;
 * MyFi imports it as a single balanced opening-balance entry dated the cutover.
 * No QuickBooks API is involved. Book access is enforced by the global
 * bookAccessMiddleware (bookId is read from the multipart body).
 */
const migrationRoutes = new Elysia({ prefix: "/api/migration" })
  // Preview: parse + auto-match, no writes. Drives the UI's review step
  .post(
    "/opening-balances/preview",
    async ({ body, set }) => {
      const { bookId, file } = body;

      let parsed: ReturnType<typeof parseTrialBalanceCsv>;
      try {
        parsed = parseTrialBalanceCsv(await file.text());
      } catch (err) {
        set.status = 400;
        return {
          error: publicMessage(err, "Could not parse the Trial Balance"),
        };
      }

      const { mapped, unmatched } = await resolveTrialBalanceAccounts({
        bookId,
        parsed,
      });

      return {
        asOf: parsed.asOf ?? null,
        accountCount: parsed.accounts.length,
        balances: isBalanced(parsed.accounts),
        matched: mapped.map((m) => ({
          name: m.name,
          debit: m.debit,
          credit: m.credit,
        })),
        // Accounts with no confident match are created on import (mirroring the
        // QuickBooks chart); surface them with their inferred type so the user
        // can review before committing
        toCreate: unmatched.map((a) => ({
          name: a.name,
          accountNum: a.accountNum,
          debit: a.debit,
          credit: a.credit,
          type: inferAccountType(a.accountNum, a.name, a.debit, a.credit),
        })),
      };
    },
    {
      body: t.Object({ bookId: t.String(), file: t.File() }),
    },
  )
  // Commit: import the opening balances (idempotent replace). Requires every
  // account to be mapped, either auto-matched or via `mappings` (name->accountId)
  .post(
    "/opening-balances",
    async ({ body, set }) => {
      const { bookId, file, asOf, mappings } = body;

      if (!ISO_DATE.test(asOf)) {
        set.status = 400;
        return { error: "asOf must be a YYYY-MM-DD date" };
      }

      let parsed: ReturnType<typeof parseTrialBalanceCsv>;
      try {
        parsed = parseTrialBalanceCsv(await file.text());
      } catch (err) {
        set.status = 400;
        return {
          error: publicMessage(err, "Could not parse the Trial Balance"),
        };
      }

      const { mapped, unmatched } = await resolveTrialBalanceAccounts({
        bookId,
        parsed,
      });

      // Manual resolutions for accounts auto-match could not place, keyed by
      // account name -> MyFi account id. Elysia may deliver a JSON-looking
      // multipart field already parsed into an object, so accept both a string
      // and an object
      let manual: Record<string, string> = {};
      if (typeof mappings === "string") {
        try {
          manual = JSON.parse(mappings);
        } catch {
          set.status = 400;
          return { error: "Invalid account mappings" };
        }
        if (
          typeof manual !== "object" ||
          manual === null ||
          Array.isArray(manual)
        ) {
          set.status = 400;
          return { error: "Invalid account mappings" };
        }
      } else if (mappings) {
        manual = mappings;
      }

      // The opening-balance entry posts to every mapped account, so each must
      // be the book's own. Checked before any account is created or written
      const foreign = await findForeignBookRef(bookId, {
        account: Object.values(manual),
      });
      if (foreign) {
        set.status = 400;
        return { error: `${foreign} not found in this book` };
      }

      const lines: OpeningBalanceLine[] = [...mapped];
      // Accounts auto-match could not place are created to mirror the QuickBooks
      // chart, UNLESS the user explicitly mapped one onto an existing account
      const toCreate: typeof unmatched = [];
      for (const account of unmatched) {
        const accountId = manual[account.name];
        if (accountId) {
          lines.push({
            accountId,
            debit: account.debit,
            credit: account.credit,
            name: account.name,
          });
        } else {
          toCreate.push(account);
        }
      }

      if (toCreate.length > 0) {
        lines.push(
          ...(await createAccountsForUnmatched({ bookId, accounts: toCreate })),
        );
      }

      try {
        const result = await importOpeningBalances({
          bookId,
          asOf: `${asOf}T00:00:00.000Z`,
          lines,
        });
        return {
          imported: result.lineCount,
          created: toCreate.length,
          replaced: result.replaced,
          asOf,
        };
      } catch (err) {
        // e.g. the trial balance does not balance
        const message = publicMessage(err, "");
        if (!message)
          console.error("[migration] import failed:", describeError(err));
        set.status = message ? 400 : 500;
        return { error: message || "Import failed" };
      }
    },
    {
      body: t.Object({
        bookId: t.String(),
        file: t.File(),
        asOf: t.String(),
        mappings: t.Optional(
          t.Union([t.String(), t.Record(t.String(), t.String())]),
        ),
      }),
    },
  );

export default migrationRoutes;
