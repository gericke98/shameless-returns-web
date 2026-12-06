# Returns gateway API

The HTTP API that `shameless-gateway` calls to change a self-shipped return
(`SELF`) to an Amphora collection, and to record the collection date Amphora
confirms. Plan: change-method C6 as amended by R3-8. Code: `app/api/returns/**`,
`lib/server/gateway.ts`, `lib/server/gatewayAnswers.ts`, `lib/server/gatewayReturns.ts`,
`lib/methodChange/*`, `lib/collection/*`, `lib/gateway/*` (the key fence, `drizzle/0028`).

The gateway will not call `POST …/change-method` until the live
approve-without-carrier check has passed and is recorded (plan R3-8).

## Conventions

- **Auth.** Every request sends `Authorization: Bearer <GATEWAY_SECRET>` (the
  gateway stores the value as `RETURNS_WEB_SECRET`). Compared in constant time.
  - `GATEWAY_SECRET` unset or blank in this environment: **503**
    `{"error":"gateway-disabled"}` for every request — the API is switched off.
  - Any other header: **401** `{"error":"unauthorized"}`.
  - Nothing is read, decided or written before this check passes.
- **JSON** in and out. Every answer carries `Cache-Control: no-store`. Every
  route is `force-dynamic`.
- **ids and money only.** No answer carries the customer's email, name, address
  or phone, nor any provider's error text (tests/gatewayPrivacy.test.ts).
- **Money** is integer cents, **EUR**.
- **Dates** (`pickupDate`, `date`, `confirmedDate`) are Europe/Madrid calendar
  dates, `YYYY-MM-DD`. Timestamps (`payExpiresAt`) are ISO 8601 UTC.
- **Errors** are `{"error": <code>, …}` with a closed code (enum below). A `400
  invalid` also carries `detail`, naming the fields that are wrong (never their
  values).
- **Commands are idempotent by the caller's key.** `idempotencyKey` is the
  command's id: an RFC 9562 UUID as zod `z.uuid()` checks it (version digit
  `1`–`8`, variant `8`/`9`/`a`/`b`, hex in either case; the Nil and Max UUIDs
  are accepted too). Anything else is **400** `invalid`. The same key with the same body answers the stored command
  (the same decision; nothing is decided, charged or sent twice). The same key
  with a different body is **422** `idempotency-conflict`. A 422 is answered
  only after the stored decision under that key was read: **422 ⇒ a stored
  decision exists; GET it.** A refusal is stored too: to try again after a
  refusal, use a new key.
- **503 `unavailable`**: Amphora could not be read; nothing was decided or
  written. Ask again with the same key.
- **409 `fenced`**: the key was fenced (`POST …/fence`, below): the command
  under it did not happen and never will; nothing was decided, charged, sent
  or written. Use a new key.

### Recovering a lost answer (cm-plan G2)

A POST whose answer you lost (a timeout, a 5xx) either was decided or was not;
a GET alone cannot tell "not decided" from "being decided right now". So:

1. **GET** the key: `GET /api/returns/commands/{idempotencyKey}` for a
   method change, `GET /api/returns/collection-requests/confirmations/{idempotencyKey}`
   for a confirm attempt. 200 → that is the decision; done.
2. **404 → fence** the key: `POST /api/returns/commands/{idempotencyKey}/fence`
   or `POST /api/returns/collection-requests/confirmations/{idempotencyKey}/fence`.
   - `{"fenced": true, "fencedAt"}`: the command **did not happen**, and this
     is now a stored fact — any later POST with that key (the gateway's, a
     replay in flight, the operator CLI's) is **409 `fenced`** and does
     nothing. Send a new command with a NEW key if you still want it.
   - `{"fenced": false, "command" | "attempt"}`: it was decided (possibly
     while you were asking — the fence waits for a decision in progress); the
     body is exactly what its GET answers.

The key's claim is the first statement of the decision's own transaction and
the fence is a row under the same primary key, so exactly one of them wins: a
fence never succeeds over a stored decision, and a decision never commits over
a fence. A POST checks for a stored fence before anything else, so a fenced key
prevents the decision and every provider call that would change anything
(Stripe, Amphora writes, emails). An Amphora READ that a POST had already
started before the fence was stored can still overlap it; that read decides
and writes nothing.

<!-- enum:error -->
Generated from `GatewayError` (`lib/server/gateway.ts`) by tests/gatewayDoc.test.ts — do not edit by hand.

| value | meaning |
| --- | --- |
| `gateway-disabled` | GATEWAY_SECRET is not set in this environment: the API is switched off. |
| `unauthorized` | The Authorization header is not `Bearer $GATEWAY_SECRET`. |
| `invalid` | The query or body does not have the documented shape. |
| `submission-not-found` | No submission has that id. |
| `command-not-found` | No method-change command has that id. |
| `collection-request-not-found` | No collection request has that id. |
| `confirmation-not-found` | No confirm attempt has that id. |
| `refused` | The command was decided and refused; `refusal` says why (closed enum). |
| `idempotency-conflict` | The idempotency key was already used with a different request. |
| `unavailable` | Amphora could not be read: nothing was decided or written; ask again with the same key. |
| `fenced` | The idempotency key was fenced (`POST …/fence`): that command did not happen and never will; nothing was decided or written. Use a new key. |
| `key-inconsistent` | The key's stored records contradict each other (a claim with no decision): nothing was fenced; ops are alerted. |
<!-- /enum:error -->

## GET /api/returns?shopifyOrderId={gid}

An order's returns. Read-only. By the order's Shopify id only — there is no
lookup by order name.

Query: `shopifyOrderId` = `gid://shopify/Order/<numeric id>`, and nothing else.

| status | body |
| --- | --- |
| 200 | `[{submissionId, method, state, amphoraReturnId, amphoraOrderId, collection}]` — `[]` for an order with none |
| 400 | `{"error":"invalid","detail"}` — missing, not an Order gid, repeated, or another parameter |

| field | type | meaning |
| --- | --- | --- |
| `submissionId` | uuid | The return (submission). Proposals that were replaced or expired unpaid are not listed. |
| `method` | `method` enum | Its lane. |
| `state` | `submission-state` enum | Its state. A method change is possible only from `accepted`. |
| `amphoraReturnId` | string \| null | The Amphora return its parcel holds (`RET <n>` or `SHP <id>`); null before Amphora registered it. |
| `amphoraOrderId` | string \| null | The Amphora ORDER that return belongs to (its tickets live there), as a method change froze it from Amphora's own record of that return id; null when no change has read it yet. |
| `collection` | object \| null | The collection request of the return's live parcel — a normal Amphora collection's or a method change's alike; null when there is none. See below. |

`collection` is bound by stable ids only: the submission → its shipment (while
it is not cancelled) → that shipment's parcel (registration, while `live`) →
the one collection request on that parcel. Never by order name. A submission
has at most one shipment and its shipment names exactly one parcel, and a
parcel has at most one collection request, ever (database UNIQUE constraints),
so there is never more than one to choose from. Returns that share a parcel
show the same request.

| field | type | meaning |
| --- | --- | --- |
| `requestId` | uuid | The collection request: the id `POST /api/returns/collection-requests/{requestId}/confirm` takes. |
| `state` | `collection-state` enum | Where the request is. `confirm` is possible only from `asked`. |
| `askTicketId` | string \| null | The Amphora ticket the request's ask wrote on: the confirm route's `amphoraTicketId`. Null until the ask is confirmed (`asked`); kept after. |
| `amphoraOrderId` | string | The Amphora ORDER the request froze (`SHP <n>`): the ticket must be listed on it. |
| `confirmedDate` | date \| null | The collection date confirmed on the request, only while `state` is `confirmed`. |
| `owner` | `collection-owner` enum | Whose request it is. Fixed when it is made. |

<!-- enum:collection-state -->
Generated from `CollectionRequestState` (`lib/collection/states.ts`) by tests/gatewayDoc.test.ts — do not edit by hand.

| value | meaning |
| --- | --- |
| `planned` | Planned; the date has not been asked on Amphora's ticket yet. |
| `asked` | The date was asked on the Amphora order's ticket (`askTicketId`); waiting for Amphora's reply to be confirmed (`confirm`). |
| `confirmed` | A collection date is confirmed (`confirmedDate`); the parcel's "booked for <date>" email follows. |
| `failed` | Before its ask was sent, the ask got a definitive "no" or its method change failed: no date was asked; ops are alerted. |
| `invalidated` | The parcel was re-issued or cancelled after the request was made: it no longer applies. |
<!-- /enum:collection-state -->

<!-- enum:collection-owner -->
Generated from `CollectionRequestOwner` (`lib/collection/states.ts`) by tests/gatewayDoc.test.ts — do not edit by hand.

| value | meaning |
| --- | --- |
| `normal` | The AMPHORA lane's own collection (its Amphora return was approved for collection); the ask asks Amphora for the date it booked. |
| `method_change` | A method change's collection (`POST …/change-method`); the ask asks for the change's `pickupDate`. |
<!-- /enum:collection-owner -->

<!-- enum:method -->
Generated from `LaneMethod` (`lib/lifecycle/lanes.ts`) by tests/gatewayDoc.test.ts — do not edit by hand.

| value | meaning |
| --- | --- |
| `CORREOS` | A Correos label we issue (Spain). |
| `AMPHORA` | An Amphora collection. |
| `SELF` | The customer ships it themselves and gives us the tracking. |
<!-- /enum:method -->

<!-- enum:submission-state -->
Generated from `SubmissionState` (`lib/submissionStates.ts`) by tests/gatewayDoc.test.ts — do not edit by hand.

| value | meaning |
| --- | --- |
| `awaiting_payment` | Proposed; waiting for the customer's payment. |
| `processing` | Agreed; its Shopify return is being created. |
| `accepted` | Its Shopify return exists. |
| `failed` | Its Shopify return was refused; a human decides. |
| `superseded` | A proposal replaced by a newer one. |
| `abandoned` | A proposal never paid. |
| `cancelled` | Cancelled. |
| `reconciled` | A reconciliation record of a return settled outside the portal. |
| `voided` | A reconciliation record that was voided. |
<!-- /enum:submission-state -->

## GET /api/returns/{submissionId}/change-method/preview?method=AMPHORA&pickupDate={date}

What the change would cost, and whether it may happen now. Read-only: the same
snapshot and eligibility rules the POST decides with (it reads Amphora's record
of the return by its id), outside the POST's locks; it writes nothing.

Query: `method` = `AMPHORA`; `pickupDate` = `YYYY-MM-DD`. Nothing else, nothing repeated.

| status | body |
| --- | --- |
| 200 | `{eligible, refusal?, oldChargedFeeCents, newChargedFeeCents, settlement, amountCents, agreementVersion, currency}` |
| 400 | `invalid` |
| 404 | `submission-not-found` |
| 503 | `unavailable` |

| field | type | meaning |
| --- | --- | --- |
| `eligible` | boolean | True when a POST with these numbers would be accepted now. |
| `refusal` | `refusal` enum | Present only when `eligible` is false: the first rule that refuses it. |
| `oldChargedFeeCents` | int | The fee the customer's agreement charges today (self-shipped: the outbound leg only). |
| `newChargedFeeCents` | int | The fee with a collection (both legs), from the SAME frozen agreement inputs — never re-priced. |
| `settlement` | `settlement` enum | How the difference is settled. |
| `amountCents` | int | `pay-link`: what the link charges; `waived`: what is waived on top of the old waiver; `0` for `deduct`. |
| `agreementVersion` | int | The agreement's version (`admission_seq`). The POST must send it back. |
| `currency` | `"EUR"` | Always EUR. |

<!-- enum:settlement -->
Generated from `ChangeSettlement` (`lib/methodChange/terms.ts`) by tests/gatewayDoc.test.ts — do not edit by hand.

| value | meaning |
| --- | --- |
| `deduct` | The Stripe charge and the waiver are unchanged: what we owe the customer shrinks by the new fee, in its own tender units. |
| `pay-link` | The Stripe charge rises by at least Stripe's minimum (50 cents): the customer pays exactly that by a Checkout link before anything changes. |
| `waived` | The rise is under Stripe's minimum, or the new agreement waives more than the old: that amount is waived, never charged. |
<!-- /enum:settlement -->

## POST /api/returns/{submissionId}/change-method

Change the return to an Amphora collection. The decision is made under the
return's locks and stored — accepted or refused — with the immutable request in
the same transaction as the answer, so a lost response is always findable at
`GET /api/returns/commands/{idempotencyKey}`.

Body (every field required, no other field):

```json
{
  "method": "AMPHORA",
  "pickupDate": "YYYY-MM-DD",
  "reason": "non-blank text",
  "idempotencyKey": "<uuid>",
  "expectedState": { "method": "SELF", "state": "accepted" },
  "expected": {
    "agreementVersion": 0,
    "oldChargedFeeCents": 0,
    "newChargedFeeCents": 500,
    "settlement": "deduct",
    "amountCents": 0
  }
}
```

`expected` is what the preview showed; any difference from the money now (or a
newer agreement version) is refused `price-changed`. `expectedState` must be
`{"method":"SELF","state":"accepted"}`, else `state-changed`.

| status | body |
| --- | --- |
| 202 | `{commandId, state, payUrl?, payExpiresAt?}` — accepted. `state` is `committed` for a deduction or a waiver (no Stripe call), `awaiting_payment` for a pay link. `payUrl` / `payExpiresAt` are present once the Stripe link is attached (the customer is also emailed it); poll the command if absent. A replay answers the command's current `state`. |
| 409 | `{"error":"refused","refusal","commandId"}` — refused at request (stored; a replay answers the same) |
| 409 | `{"error":"fenced","commandId"}` — the key was fenced: nothing decided or stored; use a new key |
| 422 | `{"error":"idempotency-conflict","commandId"}` — the key was used with another body or another return |
| 400 | `invalid` (malformed JSON, a missing / extra / ill-typed field, a key that is not a UUID) |
| 404 | `submission-not-found` |
| 503 | `unavailable` (nothing stored) |

After a 202 the collection is arranged by the command's effects (approve the
Amphora return without carrier data, then ask the date on the order's Amphora
ticket, then email the customer "we're arranging your collection"). A pay link
waits for the payment first: paid → `committed`; paid but no longer eligible →
`refused_after_payment` (refunded); unpaid after 24 h → `expired` (nothing
changed).

<!-- enum:refusal -->
Generated from `MethodChangeRefusal` (`lib/methodChange/refusals.ts`) by tests/gatewayDoc.test.ts — do not edit by hand.

| value | meaning |
| --- | --- |
| `not-accepted` | The submission is not accepted (Shopify has not confirmed it, or it ended). |
| `not-self` | It is not a self-booked return (already a collection, or a Correos label). |
| `held` | Settlement, a cancellation, an operator or another change holds it. |
| `settlement-started` | Settlement already admitted money for it: an agreed payout is never re-priced. |
| `change-in-progress` | Another change of this return is live (one at a time, C1). |
| `parcel-not-live` | Its parcel is cancelled, superseded or otherwise not live. |
| `not-registered` | Amphora does not hold a registered return for it yet (create not confirmed). |
| `shared-parcel` | Its parcel carries another return too: changing one would move both. |
| `membership-changed` | The parcel, or the Amphora return it holds, changed since the request was read. |
| `collection-already-requested` | cm-plan N1 R2-2: the parcel already has its one collection request (asked, confirmed, failed or invalidated): never a second ask. |
| `parcel-moving` | The customer already gave a tracking number: the parcel may be moving. |
| `self-notice-in-flight` | R2-9: a self-ship instructions or reminder email is being sent right now. |
| `amphora-not-pending` | Amphora's return is not PENDING (approved, cancelled or unknown to Amphora). |
| `state-changed` | The caller's `expectedState` is not the return's state. |
| `price-changed` | The agreement version or the money the caller was shown is not what it is now. |
| `pickup-too-soon` | Fewer than 3 days ahead. |
| `pickup-weekend` | A Saturday or Sunday. |
| `pickup-too-soon-for-pay-link` | A pay link needs 4 days: the link lives 24 h and the date must still be 3 days out at commit. |
<!-- /enum:refusal -->

## GET /api/returns/commands/{commandId}

The command as stored. Read-only.

| status | body |
| --- | --- |
| 200 | see fields |
| 404 | `{"error":"command-not-found"}` — no command has that id (including an id that is not a UUID) |

| field | type | meaning |
| --- | --- | --- |
| `commandId` | uuid | The `idempotencyKey` it was created with. |
| `submissionId` | uuid | The return. |
| `request` | object | The request it was decided on, closed fields only: `submissionId`, `method`, `pickupDate`, `expected`. The POST's `reason` (free text) is stored with the command and never returned by any route. |
| `state` | `command-state` enum | Where it is. |
| `terminal` | boolean | True when nothing will change it any more (`done`, `refused`, `refused_after_payment`, `expired`, `failed`). `unknown` is not terminal: an operator resolves it. |
| `refusal` | `refusal` enum \| null | Set for `refused` and `refused_after_payment`. |
| `failure` | `failure` enum \| null | Set for `failed`: why it failed. |
| `error` | `{failedEffects: effect[]}` \| null | Set for `failed`: which of `approve` / `ticket` got a definitive "no" (the provider refused, our guard withheld it, or an operator rejected it). Ops are alerted; the collection is arranged by hand. |
| `settlement` | `settlement` enum \| null | Null only for a refusal decided before the money was frozen. |
| `amountCents` | int \| null | `pay-link`: what the link charges; `waived`: what is waived on top of the old waiver; `0` for `deduct`. |
| `payUrl` | string \| null | The Stripe Checkout link, once attached. |
| `payExpiresAt` | string \| null | When it expires. |
| `collectionRequestId` | uuid \| null | The change's collection request, once committed: the id `POST /api/returns/collection-requests/{requestId}/confirm` takes. |
| `askTicketId` | string \| null | The Amphora ticket that request's ask wrote on: the confirm route's `amphoraTicketId`. Null until the ask is confirmed; kept after. |
| `confirmedDate` | date \| null | The collection date Amphora confirmed on that request (set only by its `confirm`), while it stands. |
| `completion` | `completion` enum \| null | Set for `done`: how the customer was told. |
| `effects` | object | For each `effect` name, `{state, resolution}` or null when the command has no such effect (yet). |
| `effectUnknown` | boolean | An effect's outcome is `unknown`: an operator decides it (`resolve-effect`). |

## POST /api/returns/commands/{commandId}/fence

Make "no method change under this key" a stored fact (see *Recovering a lost
answer*). `commandId` is the `idempotencyKey`; it must be a UUID (else **400**
`invalid`).

Body (required, no other field): `{"by": "<who fences>"}` — non-blank free
text (the same rule as the confirm `by`), stored with the fence, never returned.

| status | body |
| --- | --- |
| 200 | `{"fenced": true, "fencedAt"}` — no command existed: the key is fenced (a repeat answers the same `fencedAt`) |
| 200 | `{"fenced": false, "command"}` — a command was decided under the key; `command` is its `GET /api/returns/commands/{commandId}` body |
| 400 | `invalid` |
| 500 | `key-inconsistent` — the key's stored records contradict each other; nothing fenced; ops are alerted |

<!-- enum:failure -->
Generated from `ChangeFailure` (`lib/methodChange/states.ts`) by tests/gatewayDoc.test.ts — do not edit by hand.

| value | meaning |
| --- | --- |
| `effect-refused` | The approve or the ticket got a definitive "no" after the commit; the collection is arranged by hand. |
| `pay-link-not-created` | The pay link was definitively not created (Stripe refused it); nothing changed and the return may be changed again. |
| `target-replaced` | The parcel the change was arranging a collection for was re-issued as a new parcel; the old booking no longer applies (K4). |
| `cancelled` | The return was cancelled (by the customer or an operator) while its collection was being arranged or after it was booked (K4). |
<!-- /enum:failure -->

<!-- enum:completion -->
Generated from `ChangeCompletion` (`lib/methodChange/states.ts`) by tests/gatewayDoc.test.ts — do not edit by hand.

| value | meaning |
| --- | --- |
| `notice-sent` | The parcel's "your collection is booked for <date>" email was sent (or an operator recorded that it was). |
| `superseded-by-journey` | That email was not sent because the customer had already been told of a later step of the parcel's journey. |
| `already-notified` | The parcel's collection email had already gone out before the date was confirmed (sent before this release): no second email. |
<!-- /enum:completion -->

<!-- enum:command-state -->
Generated from `MethodChangeState` (`lib/methodChange/states.ts`) by tests/gatewayDoc.test.ts — do not edit by hand.

| value | meaning |
| --- | --- |
| `awaiting_payment` | Accepted; waiting for the customer to pay the pay link (24 h). Nothing has changed yet. |
| `unknown` | The pay link's creation may have happened and Stripe can no longer say (its key is past 24 h); an operator resolves it. Nothing has changed yet. |
| `committed` | The return is now an Amphora collection, with its new money; the approve is under way. |
| `approved` | Amphora approved the return for collection; the pickup date is being asked on its ticket. |
| `ticket_sent` | The date was asked on the Amphora ticket; waiting for Amphora to confirm one (`confirm`). |
| `confirmed` | A collection date is confirmed on the change's collection request; the parcel's "booked for <date>" email is being sent. |
| `done` | Confirmed, and the customer told (`completion` says how). |
| `refused` | Refused at request (`refusal` says why). Nothing changed. |
| `refused_after_payment` | Paid, but no longer eligible when the payment arrived (`refusal`): the payment is refunded. Nothing changed. |
| `expired` | The pay link expired unpaid. Nothing changed. |
| `failed` | It did not go through (`failure` says why); ops are alerted. |
<!-- /enum:command-state -->

<!-- enum:effect -->
Generated from `ChangeEffect` (`lib/methodChange/command.ts`) by tests/gatewayDoc.test.ts — do not edit by hand.

| value | meaning |
| --- | --- |
| `approve` | amphora_approve `collection:<id>`: approve the PENDING Amphora return without carrier data, so Amphora arranges the collection. |
| `ticket` | amphora_pickup `collection-ask:<request id>`: the change's collection request asks the pickup date on the Amphora order's ticket (after the approve). |
| `payLinkNotify` | notify `pay-link:<id>`: email the customer the pay link. |
| `arrangingNotify` | notify `collection-arranging:<id>`: email the customer "we're arranging your collection" (after the approve). |
| `bookedNotify` | notify `milestone:collection` of the change's collection request: the parcel's one "your collection is booked for <date>" email (sent only after `confirm`). |
<!-- /enum:effect -->

<!-- enum:effect-state -->
Generated from `EffectState` (`lib/lifecycle/effects.ts`) by tests/gatewayDoc.test.ts — do not edit by hand.

| value | meaning |
| --- | --- |
| `undispatched` | Not sent yet (it may be waiting for another effect). |
| `dispatched` | Being sent now. |
| `confirmed` | Done: the provider confirmed it. |
| `rejected` | The provider said a definitive "no". |
| `unknown` | Sent, but whether it took is not known: an operator decides (resolve-effect). |
| `resolved` | An operator decided its outcome (see `resolution`). |
| `refused` | We refused to send it (a guard said it must not be sent). |
| `historical` | Sent before the lifecycle existed; never sent again. |
| `superseded` | Never to be sent: what it was for no longer applies. |
<!-- /enum:effect-state -->

`resolution` is null unless `state` is `resolved`:

<!-- enum:effect-resolution -->
Generated from `EffectResolution` (`lib/methodChange/command.ts`) by tests/gatewayDoc.test.ts — do not edit by hand.

| value | meaning |
| --- | --- |
| `confirmed` | An operator recorded that it happened. |
| `rejected` | An operator recorded that it did not and will not happen. |
| `redispatch` | An operator sent it to be tried again. |
<!-- /enum:effect-resolution -->

## POST /api/returns/collection-requests/{requestId}/confirm

Record the collection date Amphora confirmed on a collection request's ticket
(cm-plan N1 R2-5) — a normal Amphora-collection return's request or a method
change's (`collectionRequestId` of the command) alike. The same function the
operator CLI runs (`scripts/collection.ts confirm`). It reads Amphora first: the
ticket must be listed on the request's frozen Amphora order and the message must
be Amphora's own, on that ticket; `messageStamp` selects that message within
what was read (two of Amphora's messages with that stamp refuse
`message-ambiguous`). Then it confirms the request and releases the parcel's one
"your collection is booked for <date>" email; a change moves to `confirmed` (and
to `done` once that email is sent). The request must be waiting for a date (its
ask sent).

Body (every field required, no other field):

```json
{
  "date": "YYYY-MM-DD",
  "amphoraTicketId": "<the ticket id the request's ask wrote on>",
  "messageStamp": "<Amphora's message `date` stamp, exactly as tickets/get returns it>",
  "by": "<who read the reply>",
  "idempotencyKey": "<uuid>"
}
```

- `date`: a `YYYY-MM-DD` calendar date (Europe/Madrid); one before today is refused `date-past`.
- `amphoraTicketId`: must equal, exactly, the ticket the request's ask wrote on
  — `askTicketId` of the command, or of the order's `collection` (else
  `ticket-mismatch`).
- `messageStamp`: compared EXACTLY (`===`) with the raw `date` string of each
  of Amphora's own messages (`side: "amphora"`) on that ticket, as `tickets/get`
  returns it — no trimming, no case or time-zone normalisation, no date
  parsing. It must not be blank.
- `by`: free text naming who read the reply; it must not be blank
  (whitespace-only is `invalid`). Stored with the attempt, never returned.
- `idempotencyKey`: the attempt's id, a UUID as in Conventions.

Each attempt is its own stored row keyed by `idempotencyKey` (same replay and
conflict rules as the command; the same key for another request is a conflict).
The whole body — `date`, `amphoraTicketId`, `messageStamp` and `by` — is what a
replay is compared with.

| status | body |
| --- | --- |
| 200 | `{confirmationId, requestId, state: "confirmed"}` |
| 409 | `{"error":"refused","refusal","confirmationId","requestId"}` — `refusal` from `confirm-refusal` (stored) |
| 409 | `{"error":"fenced","confirmationId"}` — the key was fenced: nothing stored, no email; use a new key |
| 422 | `{"error":"idempotency-conflict","confirmationId"}` |
| 400 | `invalid` (including a `requestId` that is not a UUID) |
| 404 | `collection-request-not-found` |
| 503 | `unavailable` (Amphora's tickets could not be read, or the parcel changed while confirming; nothing stored — ask again with the same key) |

<!-- enum:confirm-refusal -->
Generated from `CollectionConfirmRefusal` (`lib/collection/refusals.ts`) by tests/gatewayDoc.test.ts — do not edit by hand.

| value | meaning |
| --- | --- |
| `not-awaiting-confirmation` | The collection request is not waiting for a date (its ask was not sent, or it is already confirmed, failed or invalidated). |
| `target-not-current` | The request's frozen parcel is no longer the live parcel (re-issued, cancelled, or its members changed): a booking on it is not the return's (R3-a). |
| `ticket-mismatch` | The ticket named is not the one the request's ask wrote on. |
| `ticket-not-on-order` | Amphora does not list that ticket on the request's frozen Amphora order. |
| `message-not-found` | Amphora lists no message of its own with that stamp on that ticket. |
| `message-ambiguous` | Amphora lists MORE than one message of its own with that stamp on that ticket: the stamp names none of them (K5). |
| `date-past` | The date is before today (Europe/Madrid). |
<!-- /enum:confirm-refusal -->

## GET /api/returns/collection-requests/confirmations/{confirmationId}

One confirm attempt, by its id (the `idempotencyKey` it was POSTed with) only.
Read-only. Attempts are never changed or deleted, so an attempt stays readable
after its collection request is invalidated or its parcel re-issued.

| status | body |
| --- | --- |
| 200 | `{confirmationId, requestId, outcome, refusal, date, ticketId, messageStamp, bySha256, createdAt}` |
| 404 | `{"error":"confirmation-not-found"}` — no attempt has that id (including an id that is not a UUID) |

| field | type | meaning |
| --- | --- | --- |
| `confirmationId` | uuid | The attempt: the `idempotencyKey` it was POSTed with. |
| `requestId` | uuid | The collection request it was for. |
| `outcome` | `"confirmed"` \| `"refused"` | What was decided. |
| `refusal` | `confirm-refusal` enum \| null | Set when `outcome` is `refused`. |
| `date` | date | The `date` the attempt sent. |
| `ticketId` | string | The `amphoraTicketId` the attempt sent. |
| `messageStamp` | string | The `messageStamp` the attempt sent, exactly. |
| `bySha256` | string | Lowercase hex SHA-256 of the UTF-8 bytes of the `by` the attempt sent (`by` itself is never returned): compare it with yours. |
| `createdAt` | timestamp | When it was decided (ISO 8601 UTC). |

## POST /api/returns/collection-requests/confirmations/{confirmationId}/fence

Make "no confirm attempt under this key" a stored fact (see *Recovering a lost
answer*). `confirmationId` is the `idempotencyKey`; it must be a UUID (else
**400** `invalid`).

Body (required, no other field): `{"by": "<who fences>"}` — non-blank free
text, stored with the fence, never returned.

| status | body |
| --- | --- |
| 200 | `{"fenced": true, "fencedAt"}` — no attempt existed: the key is fenced (a repeat answers the same `fencedAt`) |
| 200 | `{"fenced": false, "attempt"}` — an attempt was decided under the key; `attempt` is its `GET …/confirmations/{confirmationId}` body |
| 400 | `invalid` |
| 500 | `key-inconsistent` — the key's stored records contradict each other; nothing fenced; ops are alerted |
