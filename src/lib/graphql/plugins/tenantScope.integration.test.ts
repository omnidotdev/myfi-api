import { beforeEach, describe, expect, mock, test } from "bun:test";

import { buildSchema } from "graphql";
import { createYoga } from "graphql-yoga";

// Control checkBookAccess + org membership per test
let accessibleBooks = new Set<string>();
let memberOrgs = new Set<string>();

import * as bookAccessMiddlewareModule from "lib/middleware/bookAccess.middleware";

// Spread the real module so only checkBookAccess is overridden: a partial mock
// here leaks (bun mock.module is process-global) and strips the default
// middleware export, breaking the middleware's own mounted integration test
// The caller each book check was made for
let checkedFor: unknown[] = [];

mock.module("lib/middleware/bookAccess.middleware", () => ({
  ...bookAccessMiddlewareModule,
  checkBookAccess: (caller: unknown, bookId: string) => {
    checkedFor.push(caller);
    return Promise.resolve(accessibleBooks.has(bookId) ? "viewer" : null);
  },
}));

const { default: tenantScopePlugin } = await import("./tenantScope.plugin");

const schema = buildSchema(`
  scalar UUID
  input AccountCondition { bookId: UUID }
  input BookCondition { organizationId: String }
  type Query {
    accounts(condition: AccountCondition): [String]
    books(condition: BookCondition): [String]
    vendors: [String]
  }
`);

const yoga = createYoga({
  schema,
  plugins: [tenantScopePlugin],
  // Stand in for the authentication plugin: inject the observer (with its live
  // workspaces) + request
  context: ({ request }) => ({
    observer: {
      id: "user-1",
      organizations: [...memberOrgs].map((id) => ({ id, roles: ["member"] })),
    },
    request,
  }),
});

const run = async (query: string) => {
  const res = await yoga.fetch("http://localhost/graphql", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer t",
    },
    body: JSON.stringify({ query }),
  });
  return res.json() as Promise<{
    data?: Record<string, unknown> | null;
    errors?: { message: string }[];
  }>;
};

describe("tenantScopePlugin (yoga pipeline)", () => {
  beforeEach(() => {
    accessibleBooks = new Set();
    memberOrgs = new Set();
    checkedFor = [];
  });

  test("checks a book against the caller's live workspaces", async () => {
    accessibleBooks = new Set(["b1"]);
    memberOrgs = new Set(["org-1"]);
    await run('{ accounts(condition: { bookId: "b1" }) }');
    expect(checkedFor).toEqual([
      { id: "user-1", organizations: [{ id: "org-1", roles: ["member"] }] },
    ]);
  });

  test("allows a query scoped to a book the user can access", async () => {
    accessibleBooks = new Set(["b1"]);
    const res = await run('{ accounts(condition: { bookId: "b1" }) }');
    expect(res.errors).toBeUndefined();
  });

  test("blocks a query scoped to a book the user cannot access", async () => {
    accessibleBooks = new Set(["b1"]);
    const res = await run('{ accounts(condition: { bookId: "other" }) }');
    expect(res.errors?.[0]?.message).toBe("Forbidden");
    expect(res.data?.accounts ?? null).toBeNull();
  });

  test("blocks an un-allowlisted cross-tenant field", async () => {
    const res = await run("{ vendors }");
    expect(res.errors?.[0]?.message).toMatch(/not permitted/);
  });

  test("allows books for an org the user belongs to, blocks otherwise", async () => {
    memberOrgs = new Set(["org-1"]);
    const ok = await run('{ books(condition: { organizationId: "org-1" }) }');
    expect(ok.errors).toBeUndefined();
    const no = await run('{ books(condition: { organizationId: "org-2" }) }');
    expect(no.errors?.[0]?.message).toBe("Forbidden");
  });
});
