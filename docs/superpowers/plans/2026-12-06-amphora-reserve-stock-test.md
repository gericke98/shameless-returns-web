# Amphora stock reservation: live test 2026-12-06 (Santi OK'd)

This supersedes the FX rev 2 residual "Amphora allocates nothing for a NEW order; nothing on our side can close this".

| Time (UTC) | Step | Result |
|---|---|---|
| 17:58 | POST /Shameless/orders: id TEST-RESERVE-20261206-1, B2B, flags [reserve_stock], unblock_time 2026-12-20T17:58Z, 1 × 20262004 (Icon Velvet L), shipped to Amphora's own warehouse | 201 `{}` |
| 17:58–18:04 | GET orders | Amphora's id is `API 8D0F0EC5-TEST-RESERVE-20261206-1` (the order is not found by `?ids=<our id>`, only by order_names). Status NEW; stock 26 available / 0 committed |
| 18:05 | GET orders + inventory | **PROCESSING_RESERVED_STOCK**; stock **25 available / 1 committed** |
| 18:05 | POST /orders/{id}/cancel | 200 "cancelled successfully" |
| 18:06 | GET orders + inventory | CANCELLED; stock back to 26 / 0 |

Tested: reserving takes about 7 minutes; the reserved unit leaves `available` (which is what Amphora syncs to sell); cancelling releases it.
Not tested:
- what happens at unblock_time (presumably preparation starts, so the reservation must be cancelled before then or replaced);
- whether the reservation can become the customer's shipment, or must be swapped for the Shopify exchange order (cancel the reservation, then orderCreate, with a short gap);
- whether reserving shows up in Shopify's stock straight away;
- the weekday warehouse behaviour (this test ran on a Sunday).

Next step: a HEAVY plan (orders). At exchange submit, reserve the replacement at Amphora. At settlement, cancel the reservation and create the exchange order. If the return is cancelled or rejected, cancel the reservation. Refresh unblock_time while the return is in transit. This closes the sold-out holds class (#312807, #312888, and the 7 cases from the FX rollout).

## Test 2 (18:31–18:45Z): can the release date be moved?
- 18:31: a second reservation was created, `API 8D0F0EC5-TEST-RESERVE-20261206-2`. It was reserved by 18:42 (stock 25 available / 1 committed).
- 18:43: PATCH /orders/{id} with `unblock_time` → **422 "Invalid properties: {'unblock_time'}"**. The same field wrapped in `{order:…}` → 422.
- The release date can't be changed after creation; this matches UpdateOrderInput in the spec.
- 18:44: cancelled (200). Stock back to 26 / 0 at 18:45.

## Test 3 (18:49–19:01Z): does a held normal order keep the stock? (Santi's idea: hold → NEW at arrival)
- 18:49: a normal (B2C) order was created, `API 8D0F0EC5-TEST-HOLD-20261206-3`, and held at NEW via POST /orders/{id}/hold → 200. Its status shows EXCEPTION_HOLD from 18:50.
- For 10 minutes, stock stayed at **26 available / 0 committed**. A held order takes no stock: Amphora only allocates when it processes the order, and a held order isn't processed.
- Not tested: holding an order AFTER it has been allocated (PROCESSING_A). Getting there means letting a normal order run, and the next status, PROCESSING, generates the carrier label. That is too close to a real shipment to try without Santi's OK.
- 19:00: cancelled (200). All three test orders read CANCELLED at 19:01.
