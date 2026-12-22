// The Mac reader reports one assigned item (plan 2026-12-20-pickup-point-mac-
// reader.md §2–3): either the allow-listed GLS answer, which is allow-listed
// AGAIN here (nothing outside the schema is stored), or why it could not read
// it. Signed request only; an item the server did not assign writes nothing.
import { NextResponse } from "next/server";
import { z } from "zod";
import { allowListGls } from "@/lib/pickup/glsObservation";
import { READ_FAILURE_CODES } from "@/lib/pickup/readerProtocol";
import { verifyReaderRequest } from "@/lib/server/pickupReaderAuth";
import { recordGlsObservation, recordReadFailure } from "@/lib/server/pickupReaderStore";

export const dynamic = "force-dynamic";

const Body = z.object({
  runId: z.string().uuid(),
  // Any Amphora order kind (SHP, API ...-REP, CHN); what binds it is the
  // assigned-item check in recordGlsObservation, not the id's shape.
  orderId: z.string().min(1).max(200),
  url: z.string().url(),
  result: z.discriminatedUnion("kind", [
    // `reference`: the carrier number the reader asked GLS about (the request is
    // what binds GLS's answer to the parcel); checked against the order.
    z.object({ kind: z.literal("observed"), carrier: z.literal("GLS"), reference: z.string().regex(/^\d{6,30}$/), found: z.unknown() }),
    // A fixed code only: no page or carrier text is stored or mailed.
    z.object({ kind: z.literal("failed"), detail: z.enum(READ_FAILURE_CODES) }),
  ]),
});

export async function POST(req: Request) {
  const raw = await req.text();
  if (raw.length > 200_000) return NextResponse.json({ error: "Too large" }, { status: 413 });
  const grant = await verifyReaderRequest(req, raw);
  if (!grant) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return NextResponse.json({ error: "Bad JSON" }, { status: 400 });
  }
  const parsed = Body.safeParse(json);
  if (!parsed.success) return NextResponse.json({ error: "Bad body" }, { status: 400 });
  const b = parsed.data;
  const item = { runId: b.runId, orderId: b.orderId, url: b.url };
  if (b.result.kind === "failed") {
    return NextResponse.json({ recorded: await recordReadFailure(grant, item, b.result.detail) });
  }
  const kept = allowListGls({ found: b.result.found });
  if (!kept.ok) {
    return NextResponse.json({ recorded: await recordReadFailure(grant, item, "shape") });
  }
  return NextResponse.json({ recorded: await recordGlsObservation(grant, item, b.result.reference, kept.observation) });
}
