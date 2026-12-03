import "server-only";
// The dashboard's returns (F4-2 §4): submissions ⨝ their lines ⨝ shipment ⨝
// parcel registration — one entry per submission, the order's display fields
// beside it, ordered so an order's submissions sit together. The status is the
// registration's; nothing is read from `orders.locator / carrier /
// return_status`, which are frozen at cutover.
import { sql } from "drizzle-orm";
import { readQuery } from "@/db/drizzle";
import { dashboardMember } from "@/lib/submissionStates";

export type DashboardLineRow = {
  id: number;
  title: string;
  variant_title: string;
  quantity: number;
  price: string;
  action: string | null;
  refunded: boolean | null;
  new_variant_id: string | null;
  new_variant_title: string | null;
};

export type DashboardSubmissionRow = {
  submissionId: string;
  state: string;
  order: { id: string; orderNumber: string; email: string; shippingName: string };
  registration: { id: string; status: string | null; statusException: string | null; locator: string | null; carrier: string | null } | null;
  lines: DashboardLineRow[];
};

const rowsOf = (result: any): any[] => result?.rows ?? result ?? [];
const parsed = (v: any) => (typeof v === "string" ? JSON.parse(v) : v);

export async function dashboardReturns(): Promise<DashboardSubmissionRow[]> {
  const rows = rowsOf(
    await readQuery(sql`
      SELECT s.id, s.state, s.order_id, o.order_number, o.email, o.shipping_name,
             r.id AS registration_id, r.status, r.status_exception, r.locator, r.carrier,
             json_agg(json_build_object(
               'id', p.id, 'title', p.title, 'variant_title', p.variant_title, 'quantity', sl.quantity,
               'price', p.price, 'action', sl.action, 'refunded', p.refunded,
               'new_variant_id', sl.new_variant_id, 'new_variant_title', sl.new_variant_title) ORDER BY p.id) AS lines
        FROM return_submissions s
        JOIN orders o ON o.id = s.order_id
        JOIN submission_lines sl ON sl.submission_id = s.id
        JOIN productsorder p ON p.id = sl.productsorder_id
        LEFT JOIN return_shipments sh ON sh.submission_id = s.id AND sh.order_id = s.order_id
        LEFT JOIN parcel_registrations r ON r.id = sh.registration_id
       WHERE ${dashboardMember(sql`s`)}
       GROUP BY s.id, o.id, r.id
       ORDER BY s.order_id, s.created_at, s.id`)
  );
  return rows.map((r) => ({
    submissionId: String(r.id),
    state: String(r.state),
    order: { id: String(r.order_id), orderNumber: String(r.order_number), email: String(r.email), shippingName: String(r.shipping_name) },
    registration: r.registration_id
      ? {
          id: String(r.registration_id),
          status: r.status ? String(r.status) : null,
          // F3b: the incident refresh stores apart from the ranked status (display only).
          statusException: r.status_exception ? String(r.status_exception) : null,
          locator: r.locator ? String(r.locator) : null,
          carrier: r.carrier ? String(r.carrier) : null,
        }
      : null,
    lines: (parsed(r.lines) ?? []).map((l: any) => ({ ...l, id: Number(l.id), quantity: Number(l.quantity) })),
  }));
}

/** The registration's locator and carrier, for the admin status lookup (the client sends only the id). */
export async function registrationTracking(registrationId: string): Promise<{ locator: string; carrier: string | null } | null> {
  if (!/^[0-9a-f-]{36}$/i.test(registrationId)) return null;
  const [row] = rowsOf(await readQuery(sql`SELECT locator, carrier FROM parcel_registrations WHERE id = ${registrationId}`));
  return row?.locator ? { locator: String(row.locator), carrier: row.carrier ? String(row.carrier) : null } : null;
}
