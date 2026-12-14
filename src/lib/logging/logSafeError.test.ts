import { describe, expect, test } from "bun:test";

import { DrizzleQueryError } from "drizzle-orm";

import { logSafeError } from "./logSafeError";

describe("logSafeError", () => {
  test("never logs a failed query's parameters", () => {
    const error = new DrizzleQueryError(
      'insert into "journal_entry" ("memo", "amount") values ($1, $2)',
      ["Rent to Jane Doe", "2450.00"],
      new Error("deadlock detected"),
    );

    const logged = logSafeError(error);

    expect(logged).toBe("failed query: deadlock detected");
    expect(logged).not.toContain("Jane Doe");
    expect(logged).not.toContain("2450.00");
  });

  test("names any other error by its message", () => {
    expect(logSafeError(new TypeError("boom"))).toBe("TypeError: boom");
    expect(logSafeError("thrown string")).toBe("unknown error");
  });
});
