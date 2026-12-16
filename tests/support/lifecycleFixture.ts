// A submission brought to `processing` by the REAL intent statement (lib/server/
// submissionScope.ts — proposeSubmission, then acceptFreeSubmission or the paid
// path), for tests of the return lifecycle that start from what the portal and
// the Stripe webhook actually write. The caller's database must be the one
// db/drizzle.ts reaches (PGlite through tests/support/neonOverPglite.ts, or a
// vi.mock of @/db/drizzle).
import { buildAgreement } from "@/lib/agreement";
import type { ValuedLine } from "@/lib/basket";
import type { LaneMethod } from "@/lib/lifecycle/lanes";
import type { VerifiedSubmission } from "@/lib/server/identity";
import { vid } from "./verified";
import { aCommand } from "./submitCommand";
import type { EmailLocale } from "@/lib/i18n";

type Q = (text: string, params?: any[]) => Promise<any[]>;

export const FLI = (n: number) => `gid://shopify/FulfillmentLineItem/${n}`;

/** Order `orderId` (Spain), with two garments: rows `<orderId>1` and `<orderId>2`. */
export async function seedOrder(q: Q, orderId: string) {
  await q(
    `INSERT INTO orders (id, order_number, subtotal, email, shipping_name, shipping_address1, shipping_zip,
       shipping_city, shipping_province, shipping_country, shipping_phone, locale)
     VALUES ($1, $2, 0, $3, 'Ana Ruiz Garcia', 'Calle Mayor 12', '28001', 'Madrid', 'Madrid', 'Spain', '600000000', 'es')`,
    [orderId, `#${orderId}`, `${orderId}@example.com`]
  );
  await q(
    `INSERT INTO productsorder (id, line_item, order_id, product_id, title, variant_title, variant_id, price, quantity, changed)
     VALUES ($2, 'L1', $1, 'P1', 'TEE', 'S', '111', '30', 1, false), ($3, 'L2', $1, 'P2', 'PANTS', 'M', '222', '50', 1, false)`,
    [orderId, Number(`${orderId}1`), Number(`${orderId}2`)]
  );
}

/** Free: a pure return of both garments. Paid: an exchange of the first that owes money. */
export async function propose(
  orderId: string,
  method: LaneMethod,
  paid = false,
  /** D11-A: the language negotiated with the agreement (default Spanish). */
  emailLocale: EmailLocale = "es"
): Promise<VerifiedSubmission> {
  const { proposeSubmission } = await import("@/lib/server/submissionScope");
  const rows = [Number(`${orderId}1`), Number(`${orderId}2`)];
  const lines: ValuedLine[] = paid
    ? [{ id: rows[0], action: "CAMBIO", quantity: 1, returnedCents: 3000, replacementCents: 6000, degraded: false }]
    : rows.map((id) => ({ id, action: "DEVOLUCIÓN" as const, quantity: 1, returnedCents: 4000, replacementCents: 0, degraded: false }));
  const result = await proposeSubmission(vid(orderId), {
    prior: null, // one proposal per order here
    command: aCommand({ emailLocale }),
    returnMethod: method,
    agreement: buildAgreement({
      lines,
      returnLegCents: 500,
      outboundLegCents: 0,
      feeCents: 500,
      selfBooked: method === "SELF",
      tender: "refund",
    }),
    lines: lines.map((l, i) => ({
      productsorderId: l.id,
      shopifyLineItemId: `L${i + 1}`,
      fulfillmentLineItemId: FLI(i + 1),
      newVariantId: l.action === "CAMBIO" ? "gid://shopify/ProductVariant/999" : null,
      newVariantTitle: l.action === "CAMBIO" ? "XL" : null,
      reason: "size",
      notes: null,
    })),
  });
  if (!result.ok) throw new Error("conflict");
  return result.submission;
}

/** A free submission in `processing`, by the real intent statement. */
export async function processingSubmission(q: Q, orderId: string, method: LaneMethod) {
  const { acceptFreeSubmission } = await import("@/lib/server/submissionScope");
  await seedOrder(q, orderId);
  const sub = await propose(orderId, method);
  const accepted = await acceptFreeSubmission(sub);
  if (!accepted) throw new Error("not accepted");
  const [shipment] = await q(`SELECT id FROM return_shipments WHERE submission_id = $1`, [sub.id]);
  return { sub, generation: accepted.generation, shipmentId: String(shipment.id) };
}
