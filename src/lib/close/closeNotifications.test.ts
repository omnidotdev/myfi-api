import { describe, expect, test } from "bun:test";

import {
  buildBooksReadyEmail,
  buildCloseBlockedEmail,
} from "./closeNotifications";

describe("buildBooksReadyEmail", () => {
  test("names the book and period in the subject", () => {
    const { subject } = buildBooksReadyEmail({
      bookName: "Omni LLC",
      year: 2025,
      month: 8,
    });
    expect(subject).toContain("Omni LLC");
    expect(subject).toContain("August 2025");
    expect(subject.toLowerCase()).toContain("ready");
  });

  test("tells the reader the period closed cleanly", () => {
    const { body } = buildBooksReadyEmail({
      bookName: "Omni LLC",
      year: 2025,
      month: 8,
    });
    expect(body).toContain("August 2025");
    expect(body).toContain("Omni LLC");
    expect(body.toLowerCase()).toContain("closed");
  });

  test("formats the month name from the 1-based month number", () => {
    const { subject } = buildBooksReadyEmail({
      bookName: "Book",
      year: 2024,
      month: 1,
    });
    expect(subject).toContain("January 2024");
  });
});

const WORKSPACE = "https://myfi.omni.dev/@acme/~";

describe("close email links", () => {
  test("books-ready links the workspace reports", () => {
    const { body } = buildBooksReadyEmail({
      bookName: "Omni LLC",
      year: 2025,
      month: 8,
      workspaceUrl: WORKSPACE,
    });
    expect(body).toContain(`${WORKSPACE}/reports`);
  });

  test("books-ready falls back to the app root without a workspace", () => {
    const { body } = buildBooksReadyEmail({
      bookName: "Omni LLC",
      year: 2025,
      month: 8,
    });
    expect(body).toContain("https://myfi.omni.dev");
  });

  test("blocked links each blocker and the close page", () => {
    const { subject, body } = buildCloseBlockedEmail({
      bookName: "Omni LLC",
      year: 2025,
      month: 8,
      blockers: { pendingReviewCount: 3, trialBalanceOff: true },
      workspaceUrl: WORKSPACE,
    });
    expect(subject).toContain("blocked");
    expect(body).toContain("3 items pending review");
    expect(body).toContain(`${WORKSPACE}/reconciliation`);
    expect(body).toContain(`${WORKSPACE}/reports/trial-balance`);
    expect(body).toContain(`${WORKSPACE}/close`);
    // a blocked period is not retried by the schedule, so it must not say so
    expect(body).not.toContain("retry automatically");
  });
});
