import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { getTableName, sql } from "drizzle-orm";

import {
  accountTable,
  attachmentTable,
  bookAccessTable,
  bookTable,
  connectedAccountTable,
  customerTable,
  documentTable,
  invoiceTable,
  journalEntryTable,
  journalLineTable,
  payrollConnectionTable,
  vendorTable,
} from "lib/db/schema";
import { createTestDb } from "lib/test/realDb";

import type { TestDb } from "lib/test/realDb";

// The export decrypts stored tax ids; the encryption module reads its key at
// load, so set it before the dynamic imports below
process.env.TOKEN_ENCRYPTION_KEY =
  "00000000000000000000000000000000000000000000000000000000000000aa";

const { encryptToken } = await import("lib/encryption/tokenEncryption");
const { createAccountExportRoutes } = await import(
  "lib/accountExport/accountExportRoutes"
);
const { BOOK_COLLECTIONS, EXPORT_PAGE_SIZE, NOT_INCLUDED } = await import(
  "lib/accountExport/buildAccountExport"
);

const KEY = "export-service-key-for-tests";

const USER = "11111111-1111-4111-8111-111111111111";
const OTHER_USER = "22222222-2222-4222-8222-222222222222";
const PERSONAL_ORG = "33333333-3333-4333-8333-333333333333";
const TEAM_ORG = "44444444-4444-4444-8444-444444444444";
const EMPTY_ORG = "55555555-5555-4555-8555-555555555555";

// Secrets seeded into the database that must never reach an export
const SECRETS = {
  plaidToken: "access-production-PLAID-TOKEN-SEEDED",
  plaidItemId: "PLAID-ITEM-ID-SEEDED",
  plaidCursor: "PLAID-CURSOR-SEEDED",
  gustoAccess: "GUSTO-ACCESS-TOKEN-SEEDED",
  gustoRefresh: "GUSTO-REFRESH-TOKEN-SEEDED",
  gustoCursor: "GUSTO-CURSOR-SEEDED",
  attachmentKey: "books/private/ATTACHMENT-STORAGE-KEY-SEEDED.pdf",
  documentKey: "books/private/DOCUMENT-STORAGE-KEY-SEEDED.pdf",
};

const VENDOR_TIN = "123-45-6789";
const BOOK_EIN = "98-7654321";
const TEAM_MARKER = "TEAM-WORKSPACE-ONLY";

// Enough journal entries to span several pages of the paged reads
const ENTRY_COUNT = EXPORT_PAGE_SIZE * 2 + 37;

let harness: TestDb;
let encryptedTin: string;
let encryptedEin: string;

const app = (serviceKey: () => string | undefined = () => KEY) =>
  createAccountExportRoutes({
    // biome-ignore lint/suspicious/noExplicitAny: PGlite drizzle client stands in for the pool
    db: harness.db as any,
    serviceKey,
  });

const call = (
  path: string,
  headers: Record<string, string> = { authorization: `Bearer ${KEY}` },
  routes = app(),
) => routes.handle(new Request(`http://localhost${path}`, { headers }));

const exportPath = (
  userId = USER,
  workspaceId: string | null = PERSONAL_ORG,
) =>
  workspaceId
    ? `/account-export/${userId}?personalWorkspaceId=${workspaceId}`
    : `/account-export/${userId}`;

beforeAll(async () => {
  harness = await createTestDb();
  const { db } = harness;
  encryptedTin = encryptToken(VENDOR_TIN);
  encryptedEin = encryptToken(BOOK_EIN);

  const [book] = await db
    .insert(bookTable)
    .values({
      organizationId: PERSONAL_ORG,
      name: "Personal Books",
      type: "personal",
      currency: "EUR",
      ein: encryptedEin,
    })
    .returning();
  const [teamBook] = await db
    .insert(bookTable)
    .values({ organizationId: TEAM_ORG, name: TEAM_MARKER, type: "llc" })
    .returning();

  await db.insert(bookAccessTable).values([
    { bookId: book.id, userId: USER, role: "owner" },
    { bookId: teamBook.id, userId: USER, role: "viewer", invitedBy: "x" },
    { bookId: teamBook.id, userId: OTHER_USER, role: "owner" },
  ]);

  const [cash] = await db
    .insert(accountTable)
    .values({ bookId: book.id, name: "Cash", type: "asset", subType: "cash" })
    .returning();
  await db.insert(accountTable).values({
    bookId: teamBook.id,
    name: `${TEAM_MARKER} account`,
    type: "asset",
    subType: "cash",
  });

  const entries = await db
    .insert(journalEntryTable)
    .values(
      Array.from({ length: ENTRY_COUNT }, (_, i) => ({
        bookId: book.id,
        date: "2026-03-04T05:06:07.000Z",
        memo: `entry ${i}`,
        source: "csv_import",
      })),
    )
    .returning({ id: journalEntryTable.id });
  await db.insert(journalLineTable).values({
    journalEntryId: entries[0].id,
    accountId: cash.id,
    debit: "12.3400",
    credit: "0",
  });
  await db.insert(journalEntryTable).values({
    bookId: teamBook.id,
    date: "2026-01-01T00:00:00.000Z",
    memo: `${TEAM_MARKER} entry`,
  });

  const [customer] = await db
    .insert(customerTable)
    .values({ bookId: book.id, name: "Acme Customer" })
    .returning();
  await db.insert(invoiceTable).values({
    bookId: book.id,
    customerId: customer.id,
    number: "INV-1",
    issueDate: "2026-02-01",
    dueDate: "2026-03-01",
    total: "250.5000",
    currency: "EUR",
  });
  await db.insert(vendorTable).values({
    bookId: book.id,
    name: "Contractor",
    taxIdType: "ssn",
    taxId: encryptedTin,
  });

  await db.insert(connectedAccountTable).values({
    bookId: book.id,
    provider: "plaid",
    institutionName: "First Bank",
    mask: "4321",
    accessToken: encryptToken(SECRETS.plaidToken),
    providerAccountId: SECRETS.plaidItemId,
    syncCursor: SECRETS.plaidCursor,
  });
  await db.insert(payrollConnectionTable).values({
    bookId: book.id,
    provider: "gusto",
    companyId: "company-1",
    accessToken: SECRETS.gustoAccess,
    refreshToken: SECRETS.gustoRefresh,
    syncCursor: SECRETS.gustoCursor,
  });
  await db.insert(attachmentTable).values({
    bookId: book.id,
    journalEntryId: entries[0].id,
    filename: "receipt.pdf",
    contentType: "application/pdf",
    sizeBytes: 1234,
    storageKey: SECRETS.attachmentKey,
    createdBy: USER,
  });
  await db.insert(documentTable).values({
    bookId: book.id,
    name: "W9",
    filename: "w9.pdf",
    contentType: "application/pdf",
    sizeBytes: 99,
    storageKey: SECRETS.documentKey,
    createdBy: USER,
  });
}, 60_000);

afterAll(async () => {
  await harness.client.close();
});

describe("account export auth", () => {
  test("refuses every call while the key is unset or blank", async () => {
    for (const key of [undefined, "", "   "]) {
      const res = await call(
        exportPath(),
        undefined,
        app(() => key),
      );
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({
        error: "Account export is unavailable",
      });
    }
  });

  test("reads the key from the environment on every request", async () => {
    const routes = createAccountExportRoutes({
      // biome-ignore lint/suspicious/noExplicitAny: PGlite drizzle client stands in for the pool
      db: harness.db as any,
    });
    const previous = process.env.ACCOUNT_EXPORT_SERVICE_KEY;
    try {
      delete process.env.ACCOUNT_EXPORT_SERVICE_KEY;
      expect((await call(exportPath(), undefined, routes)).status).toBe(503);

      process.env.ACCOUNT_EXPORT_SERVICE_KEY = KEY;
      expect((await call(exportPath(), undefined, routes)).status).toBe(200);
    } finally {
      if (previous === undefined) delete process.env.ACCOUNT_EXPORT_SERVICE_KEY;
      else process.env.ACCOUNT_EXPORT_SERVICE_KEY = previous;
    }
  });

  test("a missing or wrong key is a 401", async () => {
    const attempts: Record<string, string>[] = [
      {},
      { authorization: "Bearer wrong-key" },
      { authorization: `Bearer ${KEY}x` },
      { authorization: KEY },
      { authorization: `Basic ${KEY}` },
      { authorization: "Bearer " },
      // The key in any other header is not accepted
      { "x-api-key": KEY },
    ];
    for (const headers of attempts) {
      const res = await call(exportPath(), headers);
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: "Unauthorized" });
    }
  });

  test("a user token is refused", async () => {
    const userJwt = [
      Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString(
        "base64url",
      ),
      Buffer.from(JSON.stringify({ sub: USER })).toString("base64url"),
      "signature",
    ].join(".");

    const res = await call(exportPath(), {
      authorization: `Bearer ${userJwt}`,
    });
    expect(res.status).toBe(401);
  });

  test("ids must be UUIDs", async () => {
    expect((await call(exportPath("not-a-uuid"))).status).toBe(400);
    expect((await call(exportPath(USER, "org_123"))).status).toBe(400);
  });

  test("a database failure is a generic 500", async () => {
    const unreachable = {
      select: () => {
        throw new Error("connection refused at db-host:5432");
      },
    };
    const routes = createAccountExportRoutes({
      // biome-ignore lint/suspicious/noExplicitAny: a client whose every read fails
      db: unreachable as any,
      serviceKey: () => KEY,
    });
    const res = await call(exportPath(), undefined, routes);
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(text).not.toContain("db-host");
    expect(JSON.parse(text)).toEqual({
      error: "Account export failed, try again later",
    });
  });

  test("a failure part way through breaks the stream", async () => {
    let reads = 0;
    const failing = new Proxy(harness.db, {
      get(target, prop, receiver) {
        if (prop === "select") {
          return (...args: unknown[]) => {
            reads++;
            if (reads > 5) throw new Error("connection lost");
            // biome-ignore lint/suspicious/noExplicitAny: forwarding to the real client
            return (target.select as any)(...args);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const routes = createAccountExportRoutes({
      // biome-ignore lint/suspicious/noExplicitAny: PGlite drizzle client stands in for the pool
      db: failing as any,
      serviceKey: () => KEY,
    });

    const res = await call(exportPath(), undefined, routes);
    expect(res.status).toBe(200);
    // The truncated body is never handed over as a complete document
    await expect(res.text()).rejects.toThrow();
  });
});

describe("account export document", () => {
  let res: Response;
  let raw: string;
  let chunkCount = 0;
  // biome-ignore lint/suspicious/noExplicitAny: parsed export document
  let doc: any;

  beforeAll(async () => {
    res = await call(exportPath());
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    const decoder = new TextDecoder();
    raw = "";
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      chunkCount++;
      raw += decoder.decode(value, { stream: true });
    }
    doc = JSON.parse(raw);
  }, 60_000);

  test("is streamed JSON with no Content-Length", () => {
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toStartWith("application/json");
    expect(res.headers.get("content-length")).toBeNull();
    expect(chunkCount).toBeGreaterThan(3);
  });

  test("has the contract's shape", () => {
    expect(Object.keys(doc)).toEqual([
      "product",
      "exportedAt",
      "user",
      "workspace",
      "notIncluded",
    ]);
    expect(doc.product).toBe("MyFi");
    expect(new Date(doc.exportedAt).toISOString()).toBe(doc.exportedAt);
    expect(doc.notIncluded).toEqual(NOT_INCLUDED);
    for (const entry of doc.notIncluded) {
      expect(Object.keys(entry)).toEqual(["what", "how"]);
    }
    expect(doc.workspace.organizationId).toBe(PERSONAL_ORG);
    expect(doc.workspace.books).toHaveLength(1);

    const [book] = doc.workspace.books;
    for (const { key } of BOOK_COLLECTIONS) {
      expect(Array.isArray(book[key])).toBe(true);
    }
  });

  test("lists the person's book memberships in every workspace", () => {
    expect(doc.user.userId).toBe(USER);
    const roles = doc.user.bookMemberships.map(
      (m: { organizationId: string; role: string }) =>
        `${m.organizationId}:${m.role}`,
    );
    expect(roles.sort()).toEqual(
      [`${PERSONAL_ORG}:owner`, `${TEAM_ORG}:viewer`].sort(),
    );
    for (const membership of doc.user.bookMemberships) {
      expect(new Date(membership.createdAt).toISOString()).toBe(
        membership.createdAt,
      );
    }
  });

  test("pages through every row of a large table", () => {
    const [book] = doc.workspace.books;
    expect(book.journalEntries).toHaveLength(ENTRY_COUNT);
    const ids = new Set(book.journalEntries.map((e: { id: string }) => e.id));
    expect(ids.size).toBe(ENTRY_COUNT);
  });

  test("exports records in camelCase with ISO dates and stored amounts", () => {
    const [book] = doc.workspace.books;
    expect(book.name).toBe("Personal Books");
    expect(book.currency).toBe("EUR");
    expect(book.fiscalYearStartMonth).toBe(1);
    expect(book.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z$/);

    const [entry] = book.journalEntries;
    expect(entry.date).toBe("2026-03-04T05:06:07.000Z");
    expect(entry.source).toBe("csv_import");
    expect(entry.bookId).toBe(book.id);

    expect(book.journalLines).toHaveLength(1);
    expect(book.journalLines[0].debit).toBe("12.3400");
    expect(book.invoices[0]).toMatchObject({
      number: "INV-1",
      total: "250.5000",
      currency: "EUR",
      issueDate: "2026-02-01",
    });
    expect(book.customers[0].name).toBe("Acme Customer");
    expect(book.accounts.map((a: { name: string }) => a.name)).toEqual([
      "Cash",
    ]);
  });

  test("decrypts the taxpayer ids the holder recorded", () => {
    const [book] = doc.workspace.books;
    expect(book.ein).toBe(BOOK_EIN);
    expect(book.vendors[0].taxId).toBe(VENDOR_TIN);
    expect(raw).not.toContain(encryptedTin);
    expect(raw).not.toContain(encryptedEin);
  });

  test("lists connections and files without credentials or storage paths", () => {
    const [book] = doc.workspace.books;
    expect(book.bankConnections[0]).toMatchObject({
      provider: "plaid",
      institutionName: "First Bank",
      mask: "4321",
    });
    expect(book.bankConnections[0]).not.toHaveProperty("accessToken");
    expect(book.bankConnections[0]).not.toHaveProperty("providerAccountId");
    expect(book.bankConnections[0]).not.toHaveProperty("syncCursor");
    expect(book.payrollConnections[0]).toMatchObject({ provider: "gusto" });
    expect(book.payrollConnections[0]).not.toHaveProperty("refreshToken");

    expect(book.attachments[0]).toMatchObject({
      filename: "receipt.pdf",
      contentType: "application/pdf",
      sizeBytes: 1234,
    });
    expect(book.attachments[0]).not.toHaveProperty("storageKey");
    expect(book.documents[0]).not.toHaveProperty("storageKey");

    for (const secret of Object.values(SECRETS)) {
      expect(raw).not.toContain(secret);
    }
    expect(raw).not.toContain("storageKey");
    expect(raw).not.toMatch(/https?:\/\//);
  });

  test("holds only the given workspace's books", () => {
    expect(raw).not.toContain(`${TEAM_MARKER} account`);
    expect(raw).not.toContain(`${TEAM_MARKER} entry`);
    expect(
      doc.workspace.books.every(
        (b: { organizationId: string }) => b.organizationId === PERSONAL_ORG,
      ),
    ).toBe(true);
  });
});

describe("account export empty cases", () => {
  test("a person with no MyFi data", async () => {
    const res = await call(
      exportPath("66666666-6666-4666-8666-666666666666", null),
    );
    expect(res.status).toBe(200);
    const doc = JSON.parse(await res.text());
    expect(doc.user).toEqual({
      userId: "66666666-6666-4666-8666-666666666666",
      bookMemberships: [],
    });
    expect(doc.workspace).toBeNull();
  });

  test("a personal workspace with no books", async () => {
    const res = await call(exportPath(USER, EMPTY_ORG));
    const doc = JSON.parse(await res.text());
    expect(doc.workspace).toEqual({ organizationId: EMPTY_ORG, books: [] });
  });
});

test("every table in the database is exported", async () => {
  const exported = new Set([
    getTableName(bookTable),
    getTableName(bookAccessTable),
    ...BOOK_COLLECTIONS.map((c) => getTableName(c.table)),
  ]);
  const { rows } = await harness.db.execute<{ table_name: string }>(
    sql`select table_name from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE'`,
  );
  const missing = rows
    .map((row) => row.table_name)
    .filter((name) => !exported.has(name));
  expect(missing).toEqual([]);
});
