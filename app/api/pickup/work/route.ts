// The Mac reader asks what to read (plan 2026-12-20-pickup-point-mac-reader.md
// §3). Signed request only. The Mac asks every hour; the server decides when
// reading starts, by the Madrid clock: from 09:00 Madrid, today's run; before
// that, the latest earlier run's pending items (a Mac that slept catches up).
// The Mac's own time zone and daylight saving play no part.
import { NextResponse } from "next/server";
import { madridDate } from "@/lib/returnWindow";
import { verifyReaderRequest } from "@/lib/server/pickupReaderAuth";
import { readerWork } from "@/lib/server/pickupReaderStore";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const grant = await verifyReaderRequest(req, "");
  if (!grant) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const now = new Date();
  const hour = Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Madrid", hour: "2-digit", hour12: false }).format(now));
  const day = hour >= 9 ? madridDate(now) : madridDate(new Date(now.getTime() - 24 * 3_600_000));
  return NextResponse.json({ work: await readerWork(grant, day) });
}
