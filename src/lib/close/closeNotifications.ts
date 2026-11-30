/**
 * Pure builders for month-end close notification emails, kept free of DB and
 * provider imports so they are cheap to unit test. Both are plain text, so
 * every link is written out in full.
 */

import { MYFI_APP_URL } from "./closeLinks";

const periodLabel = (year: number, month: number): string =>
  `${new Date(year, month - 1).toLocaleString("en-US", { month: "long" })} ${year}`;

/** A page in the book's workspace, or the app root when the workspace is unknown */
const pageUrl = (workspaceUrl: string | null, path: string): string =>
  workspaceUrl ? `${workspaceUrl}/${path}` : MYFI_APP_URL;

/** The "your books are ready" email sent when a period closes with no blockers. */
export const buildBooksReadyEmail = (params: {
  bookName: string;
  year: number;
  month: number;
  /** The workspace's admin root (`.../@{slug}/~`), or null when unknown */
  workspaceUrl?: string | null;
}): { subject: string; body: string } => {
  const { bookName, year, month, workspaceUrl = null } = params;
  const label = periodLabel(year, month);

  const subject = `[MyFi] Books are ready for "${bookName}" (${label})`;
  const body = [
    `The books for "${bookName}" are closed and ready for ${label}.`,
    "",
    "The period passed close review (trial balance ties out and no items were left pending), so its financial statements are final.",
    "",
    `Review the closed period's reports: ${pageUrl(workspaceUrl, "reports")}`,
  ].join("\n");

  return { subject, body };
};

/** The email sent when a period's close is blocked. */
export const buildCloseBlockedEmail = (params: {
  bookName: string;
  year: number;
  month: number;
  blockers: { pendingReviewCount: number; trialBalanceOff?: boolean };
  /** The workspace's admin root (`.../@{slug}/~`), or null when unknown */
  workspaceUrl?: string | null;
}): { subject: string; body: string } => {
  const { bookName, year, month, blockers, workspaceUrl = null } = params;
  const label = periodLabel(year, month);

  const reasons: string[] = [];
  if (blockers.pendingReviewCount > 0) {
    reasons.push(
      `${blockers.pendingReviewCount} item${blockers.pendingReviewCount > 1 ? "s" : ""} pending review in the reconciliation queue: ${pageUrl(workspaceUrl, "reconciliation")}`,
    );
  }
  if (blockers.trialBalanceOff) {
    reasons.push(
      `trial balance is out of balance: ${pageUrl(workspaceUrl, "reports/trial-balance")}`,
    );
  }

  const subject = `[MyFi] Monthly close blocked for "${bookName}" (${label})`;
  // the scheduled close only targets the month just ended, so a blocked
  // period is closed by hand once it is fixed
  const body = [
    `The monthly close for "${bookName}" could not complete for ${label}.`,
    "",
    "Blocking issues:",
    ...reasons.map((r) => `  - ${r}`),
    "",
    `Once these are resolved, close the period from the Close page: ${pageUrl(workspaceUrl, "close")}`,
  ].join("\n");

  return { subject, body };
};
