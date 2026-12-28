/**
 * Extend ONE order's return window (drizzle/0038, lib/windowExtension.ts).
 * The order may then start a return or exchange through the end of --until
 * (Madrid), on the same fees, stock and rules as any other.
 *
 * Dry-run by default (prints the order, the window today and what would be
 * written); --write records it. A second decision for the same order names
 * the revision it replaces (--replaces <n>, as the dry run prints it).
 *
 *   npx tsx --conditions=react-server --tsconfig tsconfig.scripts.json scripts/extend-window.ts \
 *     --order 314741 --until 2027-01-21 --reason "<why>" --by <name> [--replaces <revision>] [--write]
 */
import "dotenv/config";
import { parseArgs } from "node:util";
import { describeErrorWithStack } from "@/lib/describeError";

async function main() {
  const { values } = parseArgs({
    options: {
      order: { type: "string" },
      until: { type: "string" },
      reason: { type: "string" },
      by: { type: "string" },
      replaces: { type: "string" },
      write: { type: "boolean", default: false },
    },
  });
  const name = (values.order ?? "").replace(/^#/, "");
  if (!/^\d+$/.test(name)) throw new Error('--order <number> is required (the customer-facing number, e.g. 314741)');
  const { findOrderByNumber, getOrderDeliveries } = await import("@/db/queries");
  const { id: orderId } = await findOrderByNumber(name);

  const { returnWindow, madridDate } = await import("@/lib/returnWindow");
  const { recordWindowExtension, readWindowExtension } = await import("@/lib/windowExtension");
  const { systemTarget } = await import("@/lib/server/identity");
  const now = new Date();
  const deliveries = await getOrderDeliveries(orderId);
  const current = await readWindowExtension(orderId);
  const show = (v: ReturnType<typeof returnWindow>) =>
    v.kind === "no-delivery-date" ? "no delivery date (support)" : `${v.kind}, last day ${madridDate(new Date(v.deadline.getTime() - 1))}`;
  console.log(`order #${name} = Shopify id ${orderId}`);
  console.log(`window now:   ${show(returnWindow({ ...deliveries, extendedUntil: current?.returnsUntil ?? null }, now))}`);
  if (current) console.log(`recorded:     revision ${current.revision}: until ${current.returnsUntil} by ${current.approvedBy} — ${current.reason}`);

  const decision = { orderId, orderName: name, returnsUntil: values.until ?? "", reason: values.reason ?? "", approvedBy: values.by ?? "" };
  const out = await recordWindowExtension(systemTarget("extend-window"), decision, { write: !!values.write, replaces: values.replaces === undefined ? undefined : Number(values.replaces) });
  if (!out.ok) {
    console.log(`NOT written: ${out.reason}`);
    process.exitCode = 1;
    return;
  }
  console.log(`window after: ${show(returnWindow({ ...deliveries, extendedUntil: decision.returnsUntil }, now))}`);
  console.log(out.written ? "WRITTEN." : "DRY: nothing written. Pass --write.");
}

main()
  .then(() => process.exit(process.exitCode ?? 0))
  .catch((e) => {
    console.error(describeErrorWithStack(e));
    process.exit(1);
  });
