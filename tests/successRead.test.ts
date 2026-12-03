import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { settlementDatabase } from "./support/settlementDb";
import { processingSubmission } from "./support/lifecycleFixture";

// F4-2 §4 / R9: the success page reads ONE submission of the session's order
// (lib/server/successRead.ts), on the real migrations (PGlite).

const env = settlementDatabase();
vi.mock("@/db/drizzle", async () =>
  (await import("./support/drizzleMock")).drizzleModule({
    get default() {
      return env.db;
    },
    transact: (s: any[]) => env.transact(s),
    readQuery: (s: any) => env.readQuery(s),
  } as any)
);

import { successInputOf } from "@/lib/server/successRead";
import { successView } from "@/lib/successPresentation";

const q = async (text: string, params: any[] = []) => (await env.pg.query<any>(text, params)).rows;

beforeAll(() => env.ready);
beforeEach(() => env.reset());

describe("successInputOf", () => {
  it("is bound to the session's order: another order's id, an unknown id or garbage reads nothing", async () => {
    const { sub } = await processingSubmission(q, "800", "CORREOS");
    expect(await successInputOf("801", sub.id)).toBeNull();
    expect(await successInputOf("800", crypto.randomUUID())).toBeNull();
    expect(await successInputOf("800", "'; DROP TABLE x; --")).toBeNull();
    expect(await successInputOf("800", sub.id)).toMatchObject({ state: "processing", method: "CORREOS" });
  });

  it("CORREOS: processing → label pending without a PDF → booked with the registration's tracking once one is stored", async () => {
    const { sub, shipmentId } = await processingSubmission(q, "800", "CORREOS");
    expect(successView(await successInputOf("800", sub.id))).toEqual({ kind: "processing" });

    await q(`UPDATE shipment_effects SET state = 'confirmed', claim_token = gen_random_uuid(), generation = 0, request = '{}'::jsonb,
               dispatched_at = now(), outcome_at = now()
             WHERE shipment_id = $1 AND kind IN ('shopify_return', 'correos_label')`, [shipmentId]);
    const [sh] = await q(`SELECT registration_id FROM return_shipments WHERE id = $1`, [shipmentId]);
    await q(`UPDATE parcel_registrations SET locator = 'PQ1ES', carrier = 'CORREOS', carrier_url = 'https://c/PQ1ES' WHERE id = $1`, [
      sh.registration_id,
    ]);
    expect(successView(await successInputOf("800", sub.id))).toEqual({ kind: "label-pending" });

    await q(`INSERT INTO return_labels (order_id, tracking_number, pdf_base64, shipment_id, registration_id)
             VALUES ('800', 'PQ1ES', 'JVBERi0x', $1, $2)`, [shipmentId, sh.registration_id]);
    expect(successView(await successInputOf("800", sub.id))).toEqual({
      kind: "booked",
      lane: "CORREOS",
      tracking: { locator: "PQ1ES", carrier: "CORREOS", carrierUrl: "https://c/PQ1ES" },
    });
  });
});
