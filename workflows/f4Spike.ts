// F4-0 runtime spike (plan rev 5, D1). Throwaway: proves Workflow 5.8.1 runs on
// Next 14.2.4 — a step, a durable sleep, a hook with a deterministic token, and
// a FatalError — before any F4 code depends on it. Never merged to main.
// (redeploy marker for run C: resume across deployments)
import { createHook, FatalError, sleep } from "workflow";

type Resume = { fail: boolean; note: string };

export async function f4Spike(spikeId: string) {
  "use workflow";

  const first = await stampStep(spikeId, "before-sleep");
  await sleep("15s");
  const second = await stampStep(spikeId, "after-sleep");

  using hook = createHook<Resume>({ token: `f4-spike:${spikeId}` });
  const payload = await hook;

  const last = await finishStep(spikeId, payload);
  return { spikeId, first, second, last };
}

async function stampStep(spikeId: string, label: string) {
  "use step";
  const at = new Date().toISOString();
  console.log(`[f4-spike] ${spikeId} ${label} ${at} deployment=${process.env.VERCEL_DEPLOYMENT_ID ?? "-"}`);
  return { label, at, deployment: process.env.VERCEL_DEPLOYMENT_ID ?? null };
}

async function finishStep(spikeId: string, payload: Resume) {
  "use step";
  if (payload.fail) {
    console.log(`[f4-spike] ${spikeId} fatal on purpose`);
    throw new FatalError(`f4-spike ${spikeId}: fail requested (${payload.note})`);
  }
  console.log(`[f4-spike] ${spikeId} finished: ${payload.note}`);
  return { note: payload.note, at: new Date().toISOString() };
}
