import { createHmac, timingSafeEqual } from "node:crypto";

import { Elysia, t } from "elysia";

import { removeDepartedMemberAccess } from "lib/books/bookCustody";
import { deleteOrganizationBooks } from "lib/books/deleteBooks";
import { IDP_WEBHOOK_SECRET } from "lib/config/env.config";
import describeError from "lib/logging/describeError";

import type { DeleteBooksDeps } from "lib/books/deleteBooks";

/** Constant-time check of a hex HMAC-SHA256 signature over the raw body */
const verifySignature = (
  rawBody: string,
  signature: string,
  secret: string,
): boolean => {
  try {
    const expected = createHmac("sha256", secret).update(rawBody).digest("hex");
    const a = Buffer.from(signature, "hex");
    const b = Buffer.from(expected, "hex");
    return a.length === b.length && timingSafeEqual(a, b);
  } catch {
    return false;
  }
};

/** When an event says it happened, as ISO 8601, or null when it carries no readable time */
const eventTime = (timestamp: unknown): string | null => {
  const parsed =
    typeof timestamp === "string" ? Date.parse(timestamp) : Number.NaN;
  return Number.isNaN(parsed) ? null : new Date(parsed).toISOString();
};

/**
 * Events acked without effect: membership and roles are read live from the
 * identity provider on every request, so a join or a role change needs nothing
 * stored here
 */
const IGNORED_EVENTS = new Set(["member.added", "member.role_changed"]);

interface IdpWebhookDeps extends DeleteBooksDeps {
  /**
   * Shared secret Vortex signs identity events with, defaults to
   * IDP_WEBHOOK_SECRET. When unset every request is refused (fail closed)
   */
  webhookSecret?: string;
}

/**
 * `POST /webhooks/idp`: Gatekeeper identity events, delivered by Vortex as
 * HMAC-signed webhooks (`x-idp-signature`, hex HMAC-SHA256 of the raw body).
 *
 * Handles `organization.deleted`: every book the deleted workspace holds is
 * deleted with all of its data, after its bank and payroll connections are
 * revoked and its stored files deleted (see books/deleteBooks). The books are
 * the workspace's own records, kept on its behalf, so they go with it.
 *
 * Handles `member.removed`: the departed member's grants on the workspace's
 * books are deleted (see books/bookCustody), ordered by the event's own time
 * so a grant made after they rejoined survives a late or replayed removal.
 * Book access already requires live membership of the book's workspace, so
 * this cleans up rather than revokes. A book left without an owner passes to
 * the workspace's owners and admins. Other events are acked without effect.
 *
 * No secret is a 503, a missing or bad signature a 401, an unreadable body or
 * a missing organization or user id a 400, and a failed deletion a 500 so
 * Vortex retries it (both deletions are idempotent)
 */
export const createIdpWebhook = ({
  webhookSecret = IDP_WEBHOOK_SECRET,
  ...deps
}: IdpWebhookDeps = {}) =>
  new Elysia({ name: "idp-webhook" }).post(
    "/webhooks/idp",
    async ({ body, headers, set }) => {
      // The raw text the parse hook below captured; the request stream itself
      // is already consumed when a global hook (book access) reads the body
      const rawBody = typeof body === "string" ? body : "";
      const signature = headers["x-idp-signature"];

      if (!webhookSecret) {
        console.warn(
          "IDP_WEBHOOK_SECRET not set, rejecting unverifiable IDP webhook",
        );
        set.status = 503;
        return { error: "Webhook secret not configured" };
      }
      if (!signature) {
        set.status = 401;
        return { error: "Missing signature" };
      }
      if (!verifySignature(rawBody, signature, webhookSecret)) {
        set.status = 401;
        return { error: "Invalid signature" };
      }

      let event: {
        eventType?: unknown;
        organizationId?: unknown;
        userId?: unknown;
        timestamp?: unknown;
      };
      try {
        event = JSON.parse(rawBody);
      } catch {
        set.status = 400;
        return { error: "Invalid JSON" };
      }

      const isRemoval = event.eventType === "member.removed";

      if (event.eventType !== "organization.deleted" && !isRemoval) {
        if (!IGNORED_EVENTS.has(String(event.eventType))) {
          console.warn(
            `[IDP Webhook] Unhandled event type: ${String(event.eventType)}`,
          );
        }
        return { received: true };
      }

      const { organizationId } = event;
      if (typeof organizationId !== "string" || !organizationId) {
        set.status = 400;
        return { error: "Missing organizationId" };
      }

      if (isRemoval) {
        const { userId } = event;
        if (typeof userId !== "string" || !userId) {
          set.status = 400;
          return { error: "Missing userId" };
        }

        // Without a readable time, order the removal at receipt: that can only
        // remove more, and a grant removed wrongly is restored by re-sharing
        const stated = eventTime(event.timestamp);
        if (!stated) {
          console.warn(
            "[IDP Webhook] member.removed without a readable time, ordered at receipt",
          );
        }
        const removedBefore = stated ?? new Date().toISOString();

        try {
          const removed = await removeDepartedMemberAccess(
            { organizationId, userId, removedBefore },
            deps.db,
          );
          // biome-ignore lint/suspicious/noConsole: webhook observability
          console.log(
            `[IDP Webhook] member.removed for ${organizationId}: deleted ${removed} book grants of ${userId} made before ${removedBefore}`,
          );
        } catch (err) {
          console.error(
            `[IDP Webhook] member.removed for ${organizationId} failed`,
            describeError(err),
          );
          set.status = 500;
          return { error: "Internal Server Error" };
        }

        return { received: true };
      }

      try {
        const result = await deleteOrganizationBooks(organizationId, deps);
        // biome-ignore lint/suspicious/noConsole: webhook observability
        console.log(
          `[IDP Webhook] organization.deleted for ${organizationId}: deleted ${result.deletedBookIds.length} books (${result.plaidItems} bank items, ${result.payrollTokens} payroll tokens, ${result.files} files released)`,
        );
      } catch (err) {
        console.error(
          `[IDP Webhook] organization.deleted for ${organizationId} failed`,
          describeError(err),
        );
        set.status = 500;
        return { error: "Internal Server Error" };
      }

      return { received: true };
    },
    {
      headers: t.Object({
        "x-idp-signature": t.Optional(t.String()),
        "x-idp-event": t.Optional(t.String()),
      }),
      // Capture the body as raw text, once, so the signature check sees the
      // exact signed bytes
      parse: ({ request }) => request.text(),
    },
  );

const idpWebhook = createIdpWebhook();

export default idpWebhook;
