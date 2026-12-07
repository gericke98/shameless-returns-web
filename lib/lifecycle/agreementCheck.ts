import "server-only";
// F4-1 T9.5 (F4/F5, D-T9a): the whole agreement is checked ONCE, before the
// first dispatch of every lane (`shopify_return.prepare`, B1), and what was
// checked is frozen into that effect's request. Downstream effects consume the
// frozen result (`submission_lines.sku`, `return_shipments.booking`), never a
// second live read that could disagree with the first.
//
// D-T9a (Santi): a problem on ANY line refuses the WHOLE agreement — there is
// no partial return, no silently dropped line. The refusal is a FatalError
// naming every row and its problem; the engine records `refused`, fails the
// submission and alerts it (T9.4). Nothing has been booked.
import { sql } from "drizzle-orm";
import { FatalError } from "workflow";
import { readQuery } from "@/db/drizzle";
import { variantSkus } from "@/lib/lifecycle/variantSkus";
import { variantNumericId } from "@/lib/shopifyIds";
import { refundableQuantities } from "@/lib/fulfillmentLines";
import type { EffectKind, LifecycleScope } from "@/lib/lifecycle/effects";
import { parseShippingName, requiresCustomsData, type CorreosParcelLine, type CorreosSender } from "@/lib/server/shipping";

/** Correos accepts at most this many DATOSADUANA lines (Santi, 2026-12-01: more is refused whole). */
export const MAX_CUSTOMS_LINES = 5;

/** One agreed line as checked: its identity, the agreed quantity, and its SKU (every lane, F4-4a). */
export type CheckedLine = {
  productsorderId: number;
  fulfillmentLineItemId: string;
  quantity: number;
  sku: string;
  variantId: string;
  action: string | null;
  reason: string | null;
  notes: string | null;
  newVariantId: string | null;
  /**
   * Exchange reservation plan R2-2: an exchange's replacement SKU, resolved
   * from `newVariantId` in the same read — what the Amphora stock hold holds.
   * Null for a line that exchanges nothing.
   */
  replacementSku: string | null;
};

/** The checked Correos booking (R1-7): the sender and parcel the label is built from. */
export type Booking = {
  sender: CorreosSender;
  customsRequired: boolean;
  parcel: CorreosParcelLine[];
};

export type CheckedAgreement = { lines: CheckedLine[]; booking: Booking | null };

const rowsOf = (result: any): any[] => result?.rows ?? result ?? [];

export async function checkAgreement(scope: LifecycleScope, shipmentId: string): Promise<CheckedAgreement> {
  const { submissionId, orderId } = scope;
  const planned = new Set(
    rowsOf(
      await readQuery(sql`
        SELECT e.kind FROM shipment_effects e
          JOIN return_shipments sh ON sh.id = e.shipment_id
         WHERE e.shipment_id = ${shipmentId} AND sh.submission_id = ${submissionId} AND sh.order_id = ${orderId}`)
    ).map((r) => String(r.kind) as EffectKind)
  );
  const agreed = rowsOf(
    await readQuery(sql`
      SELECT sl.productsorder_id, sl.fulfillment_line_item_id, sl.quantity, sl.action, sl.reason, sl.notes,
             sl.new_variant_id, p.variant_id, p.title, p.price
        FROM submission_lines sl
        JOIN return_submissions s ON s.id = sl.submission_id AND s.order_id = ${orderId}
        LEFT JOIN productsorder p ON p.id = sl.productsorder_id AND p.order_id = ${orderId}
       WHERE sl.submission_id = ${submissionId}
       ORDER BY sl.productsorder_id`)
  );
  if (agreed.length === 0) throw new FatalError(`submission ${submissionId} has no lines`);

  const problems: string[] = [];
  const problem = (row: unknown, why: string) => problems.push(`row ${row}: ${why}`);

  // Identity: every line has its own fulfillment line item and its row on this order.
  const seen = new Map<string, unknown>();
  for (const l of agreed) {
    const fli = l.fulfillment_line_item_id ? String(l.fulfillment_line_item_id) : null;
    if (!fli) problem(l.productsorder_id, "no fulfillment line item was agreed");
    else if (seen.has(fli)) problem(l.productsorder_id, `fulfillment line item ${fli} is also row ${seen.get(fli)}'s`);
    else seen.set(fli, l.productsorder_id);
    if (l.variant_id === null || l.variant_id === undefined) problem(l.productsorder_id, `no row on order ${orderId}`);
    if (!(Number(l.quantity) >= 1)) problem(l.productsorder_id, `agreed quantity ${l.quantity} is not a count`);
  }

  // Refundable: Shopify still takes back at least the agreed quantity. A line
  // it no longer knows, or a count it does not state, is a problem — never a
  // line to drop (D-T9a).
  const ids = Array.from(seen.keys());
  const refundable = ids.length ? await refundableQuantities(ids) : new Map<string, number>();
  for (const l of agreed) {
    const fli = l.fulfillment_line_item_id ? String(l.fulfillment_line_item_id) : null;
    if (!fli || seen.get(fli) !== l.productsorder_id) continue;
    const left = refundable.get(fli);
    if (left === undefined) problem(l.productsorder_id, `Shopify no longer has fulfillment line item ${fli}`);
    else if (!(left >= Number(l.quantity))) {
      problem(l.productsorder_id, `Shopify will take back ${left}, the agreement returns ${l.quantity}`);
    }
  }

  // Every lane (F4-4a [F5]): the parcel's membership (`parcel_lines.sku NOT
  // NULL`, written with the Shopify return) and Amphora's items are SKUs, so
  // every original variant resolves, or nothing is booked — whether or not
  // this lane books Amphora (a CORREOS return without pre-registration is
  // still a parcel the warehouse counts by SKU).
  const variants = agreed.filter((l) => l.variant_id !== null && l.variant_id !== undefined).map((l) => String(l.variant_id));
  // Exchange reservation plan R2-2: an exchange's replacement is held at
  // Amphora by its SKU — resolved in the same authoritative read. A
  // replacement with no SKU can neither be held nor shipped by Amphora
  // (settlement's stock check would hold it forever): the agreement cannot be
  // kept as agreed, so it is a problem like any other (D-T9a).
  // One reading of a variant id (lib/shopifyIds.ts): never a second regex.
  const numeric = (variantId: unknown) => variantNumericId(String(variantId)) ?? "";
  const replacements = agreed.filter((l) => l.action === "CAMBIO" && l.new_variant_id).map((l) => numeric(l.new_variant_id));
  const asked = [...variants, ...replacements];
  const skus: Record<string, string> = asked.length ? await variantSkus(asked) : {};
  const skuOf = (variantId: unknown) => skus[numeric(variantId)];
  for (const l of agreed) {
    if (l.variant_id === null || l.variant_id === undefined) continue;
    if (!skuOf(l.variant_id)) problem(l.productsorder_id, `variant ${l.variant_id} resolves to no SKU`);
  }
  for (const l of agreed) {
    if (l.action === "CAMBIO" && l.new_variant_id && !skuOf(l.new_variant_id)) {
      problem(l.productsorder_id, `replacement ${l.new_variant_id} resolves to no SKU`);
    }
  }

  // Correos: the sender is read ONCE; customs follow from that sender.
  let booking: Booking | null = null;
  if (planned.has("correos_label")) {
    const [order] = rowsOf(
      await readQuery(sql`
        SELECT o.shipping_name, o.shipping_address1, o.shipping_city, o.shipping_province, o.shipping_zip,
               o.shipping_phone, o.email
          FROM orders o WHERE o.id = ${orderId}`)
    );
    if (!order) throw new FatalError(`order ${orderId} does not exist`);
    const { name, firstSurname } = parseShippingName(String(order.shipping_name ?? ""));
    const sender: CorreosSender = {
      name,
      firstSurname,
      address1: String(order.shipping_address1 ?? ""),
      city: String(order.shipping_city ?? ""),
      province: String(order.shipping_province ?? ""),
      zip: String(order.shipping_zip ?? ""),
      phone: String(order.shipping_phone ?? ""),
      email: String(order.email ?? ""),
    };
    const customsRequired = requiresCustomsData(sender);
    if (customsRequired && agreed.length > MAX_CUSTOMS_LINES) {
      problems.push(
        `customs: the parcel has ${agreed.length} lines and Correos accepts at most ${MAX_CUSTOMS_LINES} ` +
          `(rows ${agreed.map((l) => l.productsorder_id).join(", ")})`
      );
    }
    booking = {
      sender,
      customsRequired,
      parcel: agreed.map((l) => ({
        productsorderId: Number(l.productsorder_id),
        quantity: Number(l.quantity),
        title: String(l.title ?? ""),
        unitPrice: Number(l.price) || 0,
      })),
    };
  }

  if (problems.length > 0) {
    throw new FatalError(`Order ${orderId}: the agreement cannot be returned as agreed — ${problems.join("; ")}`);
  }

  return {
    lines: agreed.map((l) => ({
      productsorderId: Number(l.productsorder_id),
      fulfillmentLineItemId: String(l.fulfillment_line_item_id),
      quantity: Number(l.quantity),
      sku: skuOf(l.variant_id),
      variantId: String(l.variant_id),
      action: l.action ?? null,
      reason: l.reason ?? null,
      notes: l.notes ?? null,
      newVariantId: l.new_variant_id ?? null,
      replacementSku: l.action === "CAMBIO" && l.new_variant_id ? skuOf(l.new_variant_id) : null,
    })),
    booking,
  };
}
