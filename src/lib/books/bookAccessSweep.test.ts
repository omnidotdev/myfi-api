import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";

import { eq } from "drizzle-orm";

import {
  createWardenMembershipCheck,
  sweepDepartedBookAccess,
} from "lib/books/bookAccessSweep";
import { bookAccessTable, bookTable } from "lib/db/schema";
import { createTestDb } from "lib/test/realDb";

import type { TestDb } from "lib/test/realDb";

// The sweep is the backstop for a missed member.removed: it deletes the grants
// of people the workspace directory says have left, and nothing on any doubt

let harness: TestDb;

const ACME = "org-acme";
const OTHER = "org-other";

const seedGrant = async (
  organizationId: string,
  userId: string,
  createdAt = "2026-12-01T00:00:00.000Z",
) => {
  const [book] = await harness.db
    .insert(bookTable)
    .values({
      organizationId,
      name: `${organizationId}-${userId}`,
      type: "llc",
    })
    .returning();
  if (!book) throw new Error("book not seeded");
  await harness.db
    .insert(bookAccessTable)
    .values({ bookId: book.id, userId, role: "owner", createdAt });
  return book.id;
};

const grantsOf = async (userId: string) =>
  (
    await harness.db
      .select({ bookId: bookAccessTable.bookId })
      .from(bookAccessTable)
      .where(eq(bookAccessTable.userId, userId))
  )
    .map((row) => row.bookId)
    .sort();

/** A directory answering from a fixed table of `user@org` verdicts */
const directory =
  (verdicts: Record<string, boolean | null>) =>
  async (userId: string, organizationId: string) => {
    const key = `${userId}@${organizationId}`;
    return key in verdicts ? (verdicts[key] ?? null) : true;
  };

const sweep = (verdicts: Record<string, boolean | null>, now?: string) =>
  sweepDepartedBookAccess({
    isMember: directory(verdicts),
    // biome-ignore lint/suspicious/noExplicitAny: PGlite drizzle client stands in for the pool
    db: harness.db as any,
    now: () => (now ? new Date(now) : new Date()),
  });

describe("sweepDepartedBookAccess", () => {
  beforeAll(async () => {
    harness = await createTestDb();
  });

  afterAll(async () => {
    await harness.client.close();
  });

  beforeEach(async () => {
    await harness.db.delete(bookTable);
  });

  test("deletes the grants of someone who left that workspace only", async () => {
    await seedGrant(ACME, "gone");
    const kept = await seedGrant(OTHER, "gone");
    const colleague = await seedGrant(ACME, "stays");

    const result = await sweep({ "gone@org-acme": false });

    expect(result).toMatchObject({ departed: 1, removed: 1, heldBack: false });
    expect(await grantsOf("gone")).toEqual([kept]);
    expect(await grantsOf("stays")).toEqual([colleague]);
  });

  test("deletes nothing when the directory cannot answer", async () => {
    await seedGrant(ACME, "unknown");

    const result = await sweep({ "unknown@org-acme": null });

    expect(result).toMatchObject({ unknown: 1, removed: 0 });
    expect(await grantsOf("unknown")).toHaveLength(1);
  });

  test("keeps a grant made after the sweep began", async () => {
    const regranted = await seedGrant(
      ACME,
      "rejoined",
      "2026-12-15T12:00:00.000Z",
    );

    await sweep({ "rejoined@org-acme": false }, "2026-12-15T11:00:00.000Z");

    expect(await grantsOf("rejoined")).toEqual([regranted]);
  });

  test("holds back when most grant holders look departed (a directory fault)", async () => {
    const verdicts: Record<string, boolean> = {};
    for (let i = 0; i < 12; i++) {
      await seedGrant(ACME, `user-${i}`);
      verdicts[`user-${i}@org-acme`] = false;
    }

    const result = await sweep(verdicts);

    expect(result).toMatchObject({ departed: 12, removed: 0, heldBack: true });
    expect(await grantsOf("user-0")).toHaveLength(1);
  });
});

describe("createWardenMembershipCheck", () => {
  const seen: { url: string; headers: Headers; body: unknown }[] = [];

  const check = (respond: () => Response | Promise<Response>) =>
    createWardenMembershipCheck({
      apiUrl: "https://warden.test/",
      serviceKey: "svc-key",
      fetchFn: async (url, init) => {
        seen.push({
          url,
          headers: new Headers(init.headers),
          body: JSON.parse(String(init.body)),
        });
        return respond();
      },
    });

  beforeEach(() => {
    seen.length = 0;
  });

  test("asks Warden as MyFi's service whether the user is a workspace member", async () => {
    const isMember = check(() => Response.json({ allowed: false }));

    expect(await isMember("user-1", "org-1")).toBe(false);
    expect(seen[0]?.url).toBe("https://warden.test/check");
    expect(seen[0]?.headers.get("x-service-key")).toBe("svc-key");
    expect(seen[0]?.body).toEqual({
      user: "user:user-1",
      relation: "member",
      object: "organization:org-1",
    });
  });

  test("passes a yes through", async () => {
    expect(
      await check(() => Response.json({ allowed: true }))("user-1", "org-1"),
    ).toBe(true);
  });

  test("is unknown on a refusal, a malformed answer, or a network error", async () => {
    expect(
      await check(() => new Response("no", { status: 401 }))("u", "o"),
    ).toBeNull();
    expect(
      await check(() => Response.json({ allowed: "no" }))("u", "o"),
    ).toBeNull();
    expect(
      await check(() => {
        throw new Error("down");
      })("u", "o"),
    ).toBeNull();
  });
});
