import { beforeEach, describe, expect, mock, test } from "bun:test";

import { Elysia } from "elysia";

// Control what checkBookAccess sees: the access rows returned for a user/book
let accessRows: { role: string }[] = [];

mock.module("lib/db/db", () => ({
  dbPool: {
    select: () => ({
      from: () => ({
        where: () => Promise.resolve(accessRows),
      }),
    }),
  },
}));

mock.module("lib/auth", () => ({
  extractBearerToken: (h: string | null) =>
    h?.startsWith("Bearer ") ? h.slice(7) : null,
  resolveUserFromToken: () => Promise.resolve({ id: "user-1" }),
}));

const { default: bookAccessMiddleware } = await import(
  "./bookAccess.middleware"
);

// Mount the middleware ahead of a protected route, mirroring server.ts, and
// exercise it over real requests — the unit test never mounts it, which is how
// the dead-scope bug slipped through
const app = new Elysia()
  .use(bookAccessMiddleware)
  .get("/api/thing", () => ({ ok: true }))
  .post("/api/thing", ({ body }) => ({ ok: true, body }))
  .post("/api/books/:bookId/thing", ({ params }) => ({ ok: true, params }));

const call = (method: string, url: string, json?: unknown) =>
  app.handle(
    new Request(`http://localhost${url}`, {
      method,
      headers: {
        authorization: "Bearer t",
        ...(json !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: json !== undefined ? JSON.stringify(json) : undefined,
    }),
  );

describe("bookAccessMiddleware (mounted)", () => {
  beforeEach(() => {
    accessRows = [];
  });

  test("blocks a book the user has no access to (guard must run)", async () => {
    accessRows = [];
    const res = await call("GET", "/api/thing?bookId=b1");
    expect(res.status).toBe(403);
  });

  test("allows a book the user can view", async () => {
    accessRows = [{ role: "viewer" }];
    const res = await call("GET", "/api/thing?bookId=b1");
    expect(res.status).toBe(200);
  });

  test("a write requires more than viewer", async () => {
    accessRows = [{ role: "viewer" }];
    const res = await call("POST", "/api/thing?bookId=b1");
    expect(res.status).toBe(403);
  });

  test("a write is allowed for an editor", async () => {
    accessRows = [{ role: "editor" }];
    const res = await call("POST", "/api/thing?bookId=b1");
    expect(res.status).toBe(200);
  });

  test("a request with no bookId is not gated", async () => {
    const res = await call("GET", "/api/thing");
    expect(res.status).toBe(200);
  });

  // The guard and the handler must agree on ONE bookId: authorizing the query
  // while the handler writes the body's let any caller write into another book
  test("rejects a body bookId that differs from the authorized query bookId", async () => {
    accessRows = [{ role: "owner" }];
    const res = await call("POST", "/api/thing?bookId=own", {
      bookId: "victim",
    });
    expect(res.status).toBe(400);
  });

  test("rejects a route bookId that differs from the query bookId", async () => {
    accessRows = [{ role: "owner" }];
    const res = await call("POST", "/api/books/victim/thing?bookId=own");
    expect(res.status).toBe(400);
  });

  test("rejects a route bookId that differs from the body bookId", async () => {
    accessRows = [{ role: "owner" }];
    const res = await call("POST", "/api/books/victim/thing", {
      bookId: "own",
    });
    expect(res.status).toBe(400);
  });

  test("rejects an empty query bookId paired with a body bookId", async () => {
    accessRows = [{ role: "owner" }];
    const res = await call("POST", "/api/thing?bookId=", { bookId: "victim" });
    expect(res.status).toBe(400);
  });

  test("rejects a repeated query bookId", async () => {
    accessRows = [{ role: "owner" }];
    const res = await call("GET", "/api/thing?bookId=own&bookId=victim");
    expect(res.status).toBe(400);
  });

  test("rejects a non-string body bookId", async () => {
    accessRows = [{ role: "owner" }];
    const res = await call("POST", "/api/thing", { bookId: ["own", "victim"] });
    expect(res.status).toBe(400);
  });

  test("allows matching query and body bookIds", async () => {
    accessRows = [{ role: "editor" }];
    const res = await call("POST", "/api/thing?bookId=b1", { bookId: "b1" });
    expect(res.status).toBe(200);
  });

  test("gates a route bookId on its own", async () => {
    accessRows = [];
    const res = await call("POST", "/api/books/b1/thing");
    expect(res.status).toBe(403);
  });
});
