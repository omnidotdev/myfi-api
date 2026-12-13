import { eq } from "drizzle-orm";
import { Elysia, t } from "elysia";
import { CountryCode, Products } from "plaid";

import { dbPool } from "lib/db/db";
import { connectedAccountTable } from "lib/db/schema";
import { encryptToken } from "lib/encryption/tokenEncryption";
import {
  authorizeBook,
  resolveCallerId,
} from "lib/middleware/bookAccess.middleware";
import { rateLimit } from "lib/middleware/rateLimit";
import plaidClient from "./plaidClient";
import syncTransactions from "./syncTransactions";

// Syncing pulls transactions from Plaid (a paid, rate-limited upstream) and
// writes them, so cap per-caller sync frequency. Generous for manual refreshes,
// 20 syncs/minute/identity (scheduled background syncs do not go through here)
const syncRateLimit = rateLimit({
  name: "plaid-sync",
  windowMs: 60_000,
  max: 20,
});

// Plaid REST routes for link token creation, token exchange, and sync
const plaidRoutes = new Elysia({ prefix: "/api/plaid" })
  .post(
    "/create-link-token",
    async ({ request, set }) => {
      // Plaid ties the link to this id, so it is the caller, never a request
      // field
      const userId = await resolveCallerId(request);
      if (!userId) {
        set.status = 401;
        return { error: "Unauthorized" };
      }

      const response = await plaidClient.linkTokenCreate({
        user: { client_user_id: userId },
        client_name: "MyFi",
        products: [Products.Transactions],
        country_codes: [CountryCode.Us],
        language: "en",
      });

      return { linkToken: response.data.link_token };
    },
    {
      body: t.Object({
        bookId: t.String(),
      }),
    },
  )
  .post(
    "/exchange-token",
    async ({ body }) => {
      const { publicToken, bookId, institutionName, accountMask } = body;

      const response = await plaidClient.itemPublicTokenExchange({
        public_token: publicToken,
      });

      const accessToken = encryptToken(response.data.access_token);
      const itemId = response.data.item_id;

      const [connected] = await dbPool
        .insert(connectedAccountTable)
        .values({
          bookId,
          provider: "plaid",
          providerAccountId: itemId,
          institutionName: institutionName ?? null,
          mask: accountMask ?? null,
          accessToken,
          status: "active",
        })
        .returning();

      return { connectedAccountId: connected.id };
    },
    {
      body: t.Object({
        publicToken: t.String(),
        bookId: t.String(),
        institutionName: t.Optional(t.String()),
        accountMask: t.Optional(t.String()),
      }),
    },
  )
  .post(
    "/sync",
    async ({ request, body, set }) => {
      const { connectedAccountId } = body;

      const [account] = await dbPool
        .select()
        .from(connectedAccountTable)
        .where(eq(connectedAccountTable.id, connectedAccountId));

      if (!account) {
        set.status = 404;
        return { error: "Connected account not found" };
      }

      // Addressed by id, not bookId: verify access before syncing (which
      // decrypts and uses the stored Plaid credentials)
      const auth = await authorizeBook(request, account.bookId, "editor", set);
      if (!auth) return { error: "Forbidden" };

      const result = await syncTransactions(account);

      return result;
    },
    {
      beforeHandle: ({ request, server, set }) =>
        syncRateLimit({ request, server, set }),
      body: t.Object({
        connectedAccountId: t.String(),
      }),
    },
  );

export default plaidRoutes;
