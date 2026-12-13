import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";

import {
  accountTable,
  bookTable,
  customerTable,
  tagGroupTable,
  tagTable,
} from "lib/db/schema";
import { createTestDb } from "lib/test/realDb";

import type { TestDb } from "lib/test/realDb";

let harness: TestDb;
let findForeignBookRef: typeof import("./bookReferences").findForeignBookRef;
let assertBookRefs: typeof import("./bookReferences").assertBookRefs;

const seedBook = async (name: string) => {
  const [book] = await harness.db
    .insert(bookTable)
    .values({ organizationId: `org_${name}`, name, type: "llc" })
    .returning();
  const bookId = book!.id;
  const [account] = await harness.db
    .insert(accountTable)
    .values({ bookId, name: "Cash", type: "asset", subType: "cash" })
    .returning();
  const [customer] = await harness.db
    .insert(customerTable)
    .values({ bookId, name: "Buyer" })
    .returning();
  const [group] = await harness.db
    .insert(tagGroupTable)
    .values({ bookId, name: "Region" })
    .returning();
  const [tag] = await harness.db
    .insert(tagTable)
    .values({ tagGroupId: group!.id, name: "West" })
    .returning();
  return {
    bookId,
    accountId: account!.id,
    customerId: customer!.id,
    tagId: tag!.id,
  };
};

describe("book references", () => {
  let own: Awaited<ReturnType<typeof seedBook>>;
  let other: Awaited<ReturnType<typeof seedBook>>;

  beforeAll(async () => {
    harness = await createTestDb();
    mock.module("lib/db/db", () => ({
      dbPool: harness.db,
      pgPool: harness.client,
    }));
    ({ findForeignBookRef, assertBookRefs } = await import("./bookReferences"));
    own = await seedBook("own");
    other = await seedBook("other");
  });

  afterAll(async () => {
    await harness.client.close();
  });

  test("passes when every reference is in the book", async () => {
    expect(
      await findForeignBookRef(own.bookId, {
        account: [own.accountId, own.accountId],
        customer: [own.customerId],
        tag: [own.tagId],
      }),
    ).toBeNull();
  });

  test("ignores empty optional links", async () => {
    expect(
      await findForeignBookRef(own.bookId, {
        account: [null, undefined, ""],
        customer: [],
      }),
    ).toBeNull();
  });

  test("names the kind of a reference from another book", async () => {
    expect(
      await findForeignBookRef(own.bookId, {
        account: [own.accountId],
        customer: [other.customerId],
      }),
    ).toBe("Customer");
  });

  test("matches tags through their group's book", async () => {
    expect(await findForeignBookRef(own.bookId, { tag: [other.tagId] })).toBe(
      "Tag",
    );
  });

  test("treats an unknown or malformed id as foreign", async () => {
    expect(
      await findForeignBookRef(own.bookId, {
        account: ["00000000-0000-4000-8000-000000000000"],
      }),
    ).toBe("Account");
    expect(
      await findForeignBookRef(own.bookId, { account: ["not-a-uuid"] }),
    ).toBe("Account");
  });

  test("assertBookRefs throws a not-found error naming the kind", async () => {
    const attempt = assertBookRefs(own.bookId, { account: [other.accountId] });
    await expect(attempt).rejects.toThrow("Account not found in this book");
  });
});
