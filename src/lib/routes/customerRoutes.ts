import { eq } from "drizzle-orm";
import { Elysia, t } from "elysia";

import { emitAudit } from "lib/audit";
import { findForeignBookRef } from "lib/books/bookReferences";
import { dbPool } from "lib/db/db";
import { customerTable, invoiceTable } from "lib/db/schema";
import describeError from "lib/logging/describeError";
import publicMessage from "lib/logging/publicMessage";
import { authorizeBook } from "lib/middleware/bookAccess.middleware";
import generateCustomerStatement from "lib/reports/customerStatement";

// Customer CRUD routes. Book access is enforced by the global
// bookAccessMiddleware from the bookId in the query or body
const customerRoutes = new Elysia({ prefix: "/api/customers" })
  // List customers for a book
  .get("/", async ({ query, set }) => {
    const { bookId } = query;
    if (!bookId) {
      set.status = 400;
      return { error: "bookId is required" };
    }

    const customers = await dbPool
      .select()
      .from(customerTable)
      .where(eq(customerTable.bookId, bookId));

    return { customers };
  })
  // Get a single customer
  .get(
    "/:id",
    async ({ params, set, request }) => {
      const [customer] = await dbPool
        .select()
        .from(customerTable)
        .where(eq(customerTable.id, params.id));

      if (!customer) {
        set.status = 404;
        return { error: "Customer not found" };
      }

      // Addressed by customer id, not a `bookId` field, so the global
      // middleware does not guard it: require viewer on the customer's own book
      const auth = await authorizeBook(request, customer.bookId, "viewer", set);
      if (!auth) return { error: "Forbidden" };

      return { customer };
    },
    { params: t.Object({ id: t.String() }) },
  )
  // Create a customer
  .post(
    "/",
    async ({ body, set }) => {
      const foreign = await findForeignBookRef(body.bookId, {
        priceLevel: [body.priceLevelId],
      });
      if (foreign) {
        set.status = 400;
        return { error: `${foreign} not found in this book` };
      }

      const [customer] = await dbPool
        .insert(customerTable)
        .values({
          bookId: body.bookId,
          name: body.name,
          businessName: body.businessName ?? null,
          email: body.email ?? null,
          phone: body.phone ?? null,
          address: body.address ?? null,
          city: body.city ?? null,
          state: body.state ?? null,
          zip: body.zip ?? null,
          notes: body.notes ?? null,
          priceLevelId: body.priceLevelId ?? null,
        })
        .returning();

      set.status = 201;

      emitAudit({
        type: "myfi.customer.created",
        organizationId: body.bookId,
        resource: { type: "customer", id: customer.id, name: customer.name },
        data: { bookId: body.bookId },
      });

      return { customer };
    },
    {
      body: t.Object({
        bookId: t.String(),
        name: t.String(),
        businessName: t.Optional(t.String()),
        email: t.Optional(t.String()),
        phone: t.Optional(t.String()),
        address: t.Optional(t.String()),
        city: t.Optional(t.String()),
        state: t.Optional(t.String()),
        zip: t.Optional(t.String()),
        notes: t.Optional(t.String()),
        priceLevelId: t.Optional(t.String()),
      }),
    },
  )
  // Update a customer
  .patch(
    "/:id",
    async ({ params, body, set, request }) => {
      const [existing] = await dbPool
        .select()
        .from(customerTable)
        .where(eq(customerTable.id, params.id));
      if (!existing) {
        set.status = 404;
        return { error: "Customer not found" };
      }

      // Addressed by customer id, not a `bookId` field, so the global
      // middleware does not guard it: require editor on the customer's own book
      const auth = await authorizeBook(request, existing.bookId, "editor", set);
      if (!auth) return { error: "Forbidden" };

      // A null priceLevelId clears the link, so only a set one is checked
      const foreign = await findForeignBookRef(existing.bookId, {
        priceLevel: [body.priceLevelId],
      });
      if (foreign) {
        set.status = 400;
        return { error: `${foreign} not found in this book` };
      }

      const updates: Record<string, unknown> = {
        updatedAt: new Date().toISOString(),
      };
      for (const key of [
        "name",
        "businessName",
        "email",
        "phone",
        "address",
        "city",
        "state",
        "zip",
        "notes",
        "priceLevelId",
        "isActive",
      ] as const) {
        if (body[key] !== undefined) updates[key] = body[key];
      }

      const [customer] = await dbPool
        .update(customerTable)
        .set(updates)
        .where(eq(customerTable.id, params.id))
        .returning();

      return { customer };
    },
    {
      params: t.Object({ id: t.String() }),
      body: t.Object({
        name: t.Optional(t.String()),
        businessName: t.Optional(t.String()),
        email: t.Optional(t.String()),
        phone: t.Optional(t.String()),
        address: t.Optional(t.String()),
        city: t.Optional(t.String()),
        state: t.Optional(t.String()),
        zip: t.Optional(t.String()),
        notes: t.Optional(t.String()),
        priceLevelId: t.Optional(t.Union([t.String(), t.Null()])),
        isActive: t.Optional(t.Boolean()),
      }),
    },
  )
  // Delete a customer (refused when invoices reference it)
  .delete(
    "/:id",
    async ({ params, set, request }) => {
      const [existing] = await dbPool
        .select()
        .from(customerTable)
        .where(eq(customerTable.id, params.id));
      if (!existing) {
        set.status = 404;
        return { error: "Customer not found" };
      }

      // Addressed by customer id, not a `bookId` field, so the global
      // middleware does not guard it: require editor on the customer's own book
      const auth = await authorizeBook(request, existing.bookId, "editor", set);
      if (!auth) return { error: "Forbidden" };

      const linked = await dbPool
        .select({ id: invoiceTable.id })
        .from(invoiceTable)
        .where(eq(invoiceTable.customerId, params.id))
        .limit(1);
      if (linked.length > 0) {
        set.status = 409;
        return { error: "Cannot delete a customer with invoices" };
      }

      await dbPool.delete(customerTable).where(eq(customerTable.id, params.id));

      emitAudit({
        type: "myfi.customer.deleted",
        organizationId: existing.bookId,
        resource: { type: "customer", id: existing.id, name: existing.name },
      });

      return { success: true };
    },
    { params: t.Object({ id: t.String() }) },
  )
  // Open-item statement: the customer's unpaid invoices and available credit
  .get(
    "/:id/statement",
    async ({ params, query, set }) => {
      const { bookId, asOfDate } = query;
      if (!bookId || !asOfDate) {
        set.status = 400;
        return { error: "bookId and asOfDate are required" };
      }
      try {
        return await generateCustomerStatement({
          bookId,
          customerId: params.id,
          asOfDate,
        });
      } catch (err) {
        const message = publicMessage(err, "");
        if (/not found/i.test(message)) {
          set.status = 404;
          return { error: message };
        }
        console.error("[customers] statement failed:", describeError(err));
        set.status = 500;
        return { error: "Could not generate the statement" };
      }
    },
    { params: t.Object({ id: t.String() }) },
  );

export default customerRoutes;
