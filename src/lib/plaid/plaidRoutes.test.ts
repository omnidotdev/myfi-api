import { beforeEach, describe, expect, mock, test } from "bun:test";

// The bearer token IS the user id here, so each request names its caller
mock.module("lib/auth", () => ({
  extractBearerToken: (h: string | null) =>
    h?.startsWith("Bearer ") ? h.slice(7) : null,
  resolveUserFromToken: (token: string) => Promise.resolve({ id: token }),
  cachedVerifiedSubject: () => null,
}));

const linkTokenCreate = mock(async (_request: unknown) => ({
  data: { link_token: "link-sandbox-token" },
}));
mock.module("./plaidClient", () => ({ default: { linkTokenCreate } }));

const { default: plaidRoutes } = await import("./plaidRoutes");

describe("POST /api/plaid/create-link-token", () => {
  beforeEach(() => {
    linkTokenCreate.mockClear();
  });

  test("links the bank under the caller, never a user id from the request", async () => {
    const res = await plaidRoutes.handle(
      new Request("http://localhost/api/plaid/create-link-token", {
        method: "POST",
        headers: {
          authorization: "Bearer user-caller",
          "content-type": "application/json",
        },
        body: JSON.stringify({ bookId: "book-1", userId: "user-someone-else" }),
      }),
    );

    expect(res.status).toBe(200);
    expect(linkTokenCreate).toHaveBeenCalledTimes(1);
    const request = linkTokenCreate.mock.calls[0]![0] as {
      user: { client_user_id: string };
    };
    expect(request.user.client_user_id).toBe("user-caller");
  });
});
