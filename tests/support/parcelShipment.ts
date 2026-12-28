// F4-4a: a lifecycle return shipment travels in a parcel registration
// (return_shipments.registration_id NOT NULL). What lib/lifecycle/intent.ts
// writes at intent, for fixtures that seed a shipment directly: the
// registration (origin lifecycle, its submission's email language), its link (decided by the lifecycle), and
// the shipment that names it. Optional Amphora/carrier data is the PARCEL's.
type Query = (text: string, params?: any[]) => Promise<any>;

export async function insertShipment(
  q: Query,
  s: {
    id: string;
    submissionId: string;
    orderId: string;
    method: string;
    amphoraReturnId?: string | null;
    locator?: string | null;
    carrier?: string | null;
    carrierUrl?: string | null;
  }
): Promise<string> {
  // D11-A: as intent does, the parcel takes its one submission's language (basis `submission`).
  const rows = await q(
    `INSERT INTO parcel_registrations (email_locale, email_locale_basis, order_id, origin, amphora_return_id, locator, carrier, carrier_url)
     SELECT s.email_locale, 'submission', $1::text, 'lifecycle', $2::text, $3::text, $4::text, $5::text
       FROM return_submissions s WHERE s.id = $6::uuid RETURNING id`,
    [s.orderId, s.amphoraReturnId ?? null, s.locator ?? null, s.carrier ?? null, s.carrierUrl ?? null, s.submissionId]
  );
  const registrationId = String((rows.rows ?? rows)[0].id);
  await q(
    `INSERT INTO registration_links (registration_id, order_id, submission_id, decided_by)
     VALUES ($1::uuid, $2::text, $3::uuid, 'lifecycle')`,
    [registrationId, s.orderId, s.submissionId]
  );
  await q(
    `INSERT INTO return_shipments (id, submission_id, order_id, method, registration_id)
     VALUES ($1::uuid, $2::uuid, $3::text, $4::text, $5::uuid)`,
    [s.id, s.submissionId, s.orderId, s.method, registrationId]
  );
  return registrationId;
}
