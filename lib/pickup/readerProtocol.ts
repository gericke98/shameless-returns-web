// What the Mac reader and the server agree on (plan 2026-12-20-pickup-point-
// mac-reader.md, Codex code review B3/M7/M8). Pure: imported by both sides.

/**
 * The only links the reader opens: GLS Spain's tracking page, by carrier
 * number and postcode. One pattern for the reader (RegExp) and the server's
 * assignment query (Postgres `~`).
 */
export const GLS_LINK_PATTERN = "^https://mygls\\.gls-spain\\.es/e/([0-9]{6,30})/([0-9]{4,10})$";
const GLS_LINK = new RegExp(GLS_LINK_PATTERN);

export type GlsLink = { reference: string; postalCode: string };

export function parseGlsLink(url: string): GlsLink | null {
  const m = GLS_LINK.exec(url);
  return m ? { reference: m[1], postalCode: m[2] } : null;
}

/**
 * Why a read failed: a fixed set, so no carrier or page text is ever stored or
 * mailed. `stop` failures end the whole run (a challenge or block must not be
 * met again 200 times); the rest belong to one parcel.
 */
export const READ_FAILURES = {
  bad_link: { stop: false },
  page_http: { stop: true },
  no_answer: { stop: true },
  find_http: { stop: true },
  not_bound: { stop: false },
  shape: { stop: false },
  not_read_by_mac: { stop: false },
} as const;

export type ReadFailure = keyof typeof READ_FAILURES;

export const READ_FAILURE_CODES = Object.keys(READ_FAILURES) as [ReadFailure, ...ReadFailure[]];
