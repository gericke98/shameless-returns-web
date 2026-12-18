// Tests that build terms they know fit: the agreement or the selection's
// terms themselves, failing loudly if the exact-money layer refused them
// (plan rev 4.5 F2). A test of the refusal calls the real function.
import { buildAgreement, type Agreement } from "@/lib/agreement";
import { selectionTerms, type SelectionTerms } from "@/lib/selectionTerms";

export function agreed(input: Parameters<typeof buildAgreement>[0]): Agreement {
  const built = buildAgreement(input);
  if (!built.ok) throw new Error(`agreement refused: ${built.reason}`);
  return built.agreement;
}

export function termsFor(...args: Parameters<typeof selectionTerms>): SelectionTerms {
  const terms = selectionTerms(...args);
  if ("refused" in terms) throw new Error(`terms refused: ${terms.refused}`);
  return terms;
}
