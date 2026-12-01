// F4-0 runtime spike driver. Refuses in production; previews are behind Vercel
// auth and on their own Neon branch (F2a). Never merged to main.
import { NextResponse } from "next/server";
import { getRun, resumeHook, start } from "workflow/api";
import { HookConflictError } from "workflow/errors";
import { f4Spike } from "@/workflows/f4Spike";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  if (process.env.VERCEL_ENV === "production") return new NextResponse(null, { status: 404 });
  const body = (await request.json()) as {
    action: "start" | "resume" | "status";
    spikeId?: string;
    runId?: string;
    fail?: boolean;
    note?: string;
  };

  if (body.action === "start") {
    const spikeId = body.spikeId ?? crypto.randomUUID();
    try {
      const run = await start(f4Spike, [spikeId], {
        experimental_hook: { token: `f4-spike-run:${spikeId}` },
      });
      return NextResponse.json({ spikeId, runId: run.runId, duplicate: false });
    } catch (error) {
      if (HookConflictError.is(error)) {
        return NextResponse.json({ spikeId, runId: error.conflictingRunId, duplicate: true });
      }
      throw error;
    }
  }

  if (body.action === "resume" && body.spikeId) {
    const result = await resumeHook(`f4-spike:${body.spikeId}`, {
      fail: Boolean(body.fail),
      note: body.note ?? "resumed",
    });
    return NextResponse.json({ runId: result.runId });
  }

  if (body.action === "status" && body.runId) {
    const run = getRun(body.runId);
    const status = await run.status;
    const output = status === "completed" ? await run.returnValue : null;
    return NextResponse.json({ runId: body.runId, status, output });
  }

  return NextResponse.json({ error: "bad request" }, { status: 400 });
}
