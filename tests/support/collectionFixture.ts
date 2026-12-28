// A parcel's collection request brought straight to `confirmed`, as
// confirmCollection leaves it (cm-plan N1 R2-5, R3-b): the request (frozen
// return, order and members), its observation and confirmation, and the
// parcel's ONE `milestone:collection` notice bound to both — the existing row
// if the parcel has one, else a new one (exactly what the planner does).
type Q = (text: string, params?: any[]) => Promise<any[]>;

export async function bookedRequest(q: Q, registrationId: string, opts: { date?: string } = {}) {
  await q(
    `UPDATE parcel_registrations SET amphora_return_id = COALESCE(amphora_return_id, 'RET ' || order_id),
            amphora_order_id = COALESCE(amphora_order_id, 'SHP ' || order_id) WHERE id = $1`,
    [registrationId]
  );
  const [req] = await q(
    `INSERT INTO collection_requests (id, registration_id, order_id, owner, amphora_return_id, amphora_order_id, members, state, ticket_id, asked_at)
     SELECT gen_random_uuid(), r.id, r.order_id, 'normal', r.amphora_return_id, r.amphora_order_id,
            (SELECT array_agg(m.id ORDER BY m.id) FROM return_shipments m WHERE m.registration_id = r.id AND m.order_id = r.order_id AND m.cancelled_at IS NULL),
            'asked', 'order ticket', now()
       FROM parcel_registrations r WHERE r.id = $1
     RETURNING id, order_id`,
    [registrationId]
  );
  const [obs] = await q(
    `INSERT INTO collection_observations (collection_request_id, amphora_order_id, ticket_id, ticket, messages)
     SELECT id, amphora_order_id, 'order ticket', '{}'::jsonb, '[{"date":"s","side":"amphora","message":"ok"}]'::jsonb FROM collection_requests WHERE id = $1
     RETURNING id`,
    [req.id]
  );
  const [conf] = await q(
    `INSERT INTO collection_confirmations (id, collection_request_id, request, state, observation_id)
     VALUES (gen_random_uuid(), $1, '{}'::jsonb, 'confirmed', $2) RETURNING id`,
    [req.id, obs.id]
  );
  const date = opts.date ?? "2027-01-12";
  await q(
    `UPDATE collection_requests SET state = 'confirmed', confirmed_date = $2, confirmation_id = $3, confirmed_at = now() WHERE id = $1`,
    [req.id, date, conf.id]
  );
  const bound = await q(
    `UPDATE shipment_effects SET collection_request_id = $2, collection_confirmation_id = $3
      WHERE registration_id = $1 AND command_key = 'milestone:collection' RETURNING id`,
    [registrationId, req.id, conf.id]
  );
  const notice = bound[0]
    ? bound[0]
    : (
        await q(
          `INSERT INTO shipment_effects (registration_id, order_id, kind, command_key, collection_request_id, collection_confirmation_id)
           VALUES ($1, $2, 'notify', 'milestone:collection', $3, $4) RETURNING id`,
          [registrationId, req.order_id, req.id, conf.id]
        )
      )[0];
  return { requestId: String(req.id), confirmationId: String(conf.id), noticeId: String(notice.id), date };
}

/**
 * An EXISTING request (a change's, a planned normal one) brought to
 * `confirmed` for `date`, as confirmCollection leaves it: asked on a ticket,
 * observed, confirmed, its notice naming the confirmation.
 */
export async function confirmRequest(q: Q, requestId: string, date: string) {
  await q(`UPDATE collection_requests SET state = 'asked', ticket_id = COALESCE(ticket_id, 'order ticket'), asked_at = COALESCE(asked_at, now())
            WHERE id = $1 AND state = 'planned'`, [requestId]);
  const [obs] = await q(
    `INSERT INTO collection_observations (collection_request_id, amphora_order_id, ticket_id, ticket, messages)
     SELECT id, amphora_order_id, ticket_id, '{}'::jsonb, '[]'::jsonb FROM collection_requests WHERE id = $1 RETURNING id`,
    [requestId]
  );
  const [conf] = await q(
    `INSERT INTO collection_confirmations (id, collection_request_id, request, state, observation_id)
     VALUES (gen_random_uuid(), $1, '{}'::jsonb, 'confirmed', $2) RETURNING id`,
    [requestId, obs.id]
  );
  await q(`UPDATE collection_requests SET state = 'confirmed', confirmed_date = $2, confirmation_id = $3, confirmed_at = now() WHERE id = $1`, [requestId, date, conf.id]);
  await q(`UPDATE shipment_effects SET collection_confirmation_id = $2 WHERE collection_request_id = $1 AND kind = 'notify'`, [requestId, conf.id]);
  return { confirmationId: String(conf.id) };
}
