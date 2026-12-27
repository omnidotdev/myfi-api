import { describe, expect, test } from "bun:test";

import { DrizzleQueryError } from "drizzle-orm/errors";
import { DatabaseError } from "pg";

import publicMessage from "./publicMessage";

describe("publicMessage", () => {
  test("keeps a message the app wrote for the user", () => {
    expect(publicMessage(new Error("Invoice not found"), "Failed")).toBe(
      "Invoice not found",
    );
  });

  test("keeps a refused reference to another book", () => {
    class CrossBookReferenceError extends Error {
      override name = "CrossBookReferenceError";
    }

    expect(
      publicMessage(
        new CrossBookReferenceError("Account not found in this book"),
        "Failed",
      ),
    ).toBe("Account not found in this book");
  });

  test.each([
    [
      "a failed query",
      new DrizzleQueryError(
        'update "invoice" set "balance" = $1',
        ["ada@example.com"],
        new Error("not found"),
      ),
    ],
    ["a database error", new DatabaseError("balance not found", 1, "error")],
    [
      "a network error",
      Object.assign(new Error("connect ECONNREFUSED 10.0.0.1:5432"), {
        code: "ECONNREFUSED",
      }),
    ],
    ["an error with a cause", new Error("payments", { cause: "db" })],
    ["a runtime error", new TypeError("undefined is not an object")],
    ["an empty message", new Error("")],
    ["a thrown string", "balance"],
  ])("replaces %s", (_label, err) => {
    expect(publicMessage(err, "Failed")).toBe("Failed");
  });
});
