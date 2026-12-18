// The operator command that approves the terms of one held legacy basket
// (W4: scripts/approve-legacy-terms.ts → lib/settlement/legacyTermsApproval.ts).
// Its own module, with no imports, so the D4 alert (app/api/cron/auto-approve)
// can name it without loading the operator path — as lib/settlement/
// fundingCommand.ts does for the funding command.

/**
 * The DRY-RUN line to start from for one held basket (plan rev 4.2, "The D4
 * alert"): the order, the return and each row filled in; the cents and the
 * evidence are the operator's to state. The dry run names any basket row
 * missing here (`basket-mismatch`) and prints the `--terms` digest `--write`
 * needs.
 */
export function approveTermsCommand(orderId: string, returnId: string, rows: readonly number[]): string {
  return (
    `npx tsx --conditions=react-server --tsconfig tsconfig.scripts.json scripts/approve-legacy-terms.ts ` +
    `--order ${orderId} --return ${returnId} ` +
    rows.map((r) => `--pay ${r}=<cents> `).join("") +
    `--evidence "<why these terms>"`
  );
}
