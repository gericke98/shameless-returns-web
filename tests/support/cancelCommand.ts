// K1: finishCancellation finishes a `confirmed` cancel command and only the
// holds it owns. Tests that drive the finishing write directly put the
// submission in that state here — as the claim and Amphora's confirmation
// would have (lib/cancellation/commands.ts).
type Db = { query: (text: string, params?: any[]) => Promise<{ rows: any[] }> };

/** The customer's claim already ran (claimForCancellation): Amphora confirmed its command. Returns the command. */
export async function confirmClaimedCancel(db: Db, submissionId: string): Promise<{ id: string }> {
  const { rows } = await db.query(
    `UPDATE registration_commands SET state = 'confirmed', claim_token = gen_random_uuid(), dispatched_at = now(), outcome_at = now()
      WHERE $1::uuid = ANY (members) AND state = 'undispatched' RETURNING id`,
    [submissionId]
  );
  if (rows.length !== 1) throw new Error(`no undispatched cancel command holds ${submissionId}`);
  await db.query(`UPDATE payment_refunds SET state = 'undispatched' WHERE command_id = $1 AND state = 'conditional'`, [rows[0].id]);
  return { id: String(rows[0].id) };
}

/** A submission held by a confirmed `customer-cancel` command with no payments (no claim ran). Returns the command. */
export async function heldByConfirmedCancel(db: Db, submissionId: string): Promise<{ id: string }> {
  const { rows } = await db.query(
    `INSERT INTO registration_commands (registration_id, order_id, kind, members, state, decided_by, payments, claim_token, dispatched_at, outcome_at)
     SELECT sh.registration_id, sh.order_id, 'customer-cancel', ARRAY[sh.submission_id], 'confirmed', 'test', '{}', gen_random_uuid(), now(), now()
       FROM return_shipments sh WHERE sh.submission_id = $1
     RETURNING id`,
    [submissionId]
  );
  if (rows.length !== 1) throw new Error(`submission ${submissionId} has no shipment to cancel`);
  await db.query(`UPDATE return_submissions SET holder = 'cancellation', holder_since = now(), holder_command = $2 WHERE id = $1`, [
    submissionId,
    rows[0].id,
  ]);
  return { id: String(rows[0].id) };
}
