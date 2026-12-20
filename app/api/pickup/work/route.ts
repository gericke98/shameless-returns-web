// The Mac reader asks what to read (plan 2026-12-20-pickup-point-mac-reader.md
// §3). Signed request only; the answer is the latest run on or before today's
// Madrid date and its items still pending, so a Mac that slept catches up.
import { NextResponse } from "next/server";
import { madridDate } from "@/lib/returnWindow";
import { verifyReaderRequest } from "@/lib/server/pickupReaderAuth";
import { readerWork } from "@/lib/server/pickupReaderStore";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const grant = await verifyReaderRequest(req, "");
  if (!grant) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  return NextResponse.json({ work: await readerWork(grant, madridDate(new Date())) });
}
