// The operator's commands for one Amphora stock hold (scripts/resolve-stock-hold.ts),
// for every alert that needs a human. No imports: shared by the engine's
// consequences, the observer and settlement recovery.

/** The operator's commands for one hold, for every alert that needs a human. */
export function stockHoldCommands(holdId: string): string[] {
  const run = `npx tsx --conditions=react-server --tsconfig tsconfig.scripts.json scripts/resolve-stock-hold.ts --hold ${holdId}`;
  return [
    `  cancelled at Amphora by hand (or settled there):  ${run} --cancelled-by-hand --by <you> --evidence "<what you did>" --write`,
    `  Amphora holds the order, we never read its id:    ${run} --attach --amphora-order-id <id> --by <you> --evidence "<what you saw>" --write`,
    `  Amphora holds NO order under our name:             ${run} --nothing-at-amphora --by <you> --evidence "<what you saw>" --write`,
  ];
}
