// What one Amphora read changes on a parcel registration (F4-3 §7, rev 2 R1/R8,
// rev 3 Q4). Pure — no db, no network: `refreshRegistrations`
// (lib/parcels/refresh.ts) decides with this from the facts it read at
// `fact_version` v and writes the decision only if v is still current.
//
//   - status is a monotone RANK: PENDING < APROVED < TRAVELLING <
//     PROCESSING_WAREHOUSE < RECEIVED < FINISHED | FINISHED_REJECTED. A lower
//     rank is stale (not written). The two terminals disagreeing is a
//     `terminal_conflict` for a human.
//   - EXCEPTION* never moves the rank: it is recorded in `status_exception`,
//     cleared only by a later non-exception read. Setting it from NULL is an
//     INCIDENT (`incident:<new fact_version>`).
//   - Journey milestones, ranked collection < in_transit < received: one per
//     (registration, milestone), inserted when first reached.
//   - Tracking is only ever ADDED: a registration that holds a locator (our
//     Correos label, a pinned SELF number) keeps it.

export const STATUS_RANK: Readonly<Record<string, number>> = {
  PENDING: 0,
  APROVED: 1,
  TRAVELLING: 2,
  PROCESSING_WAREHOUSE: 3,
  RECEIVED: 4,
  FINISHED: 5,
  FINISHED_REJECTED: 5,
};

export const TERMINAL_RANK = 5;
const IN_TRANSIT_RANK = STATUS_RANK.TRAVELLING;
const RECEIVED_RANK = STATUS_RANK.RECEIVED;

export type JourneyMilestone = "collection" | "in_transit" | "received";
export const JOURNEY_RANK: Readonly<Record<JourneyMilestone, number>> = { collection: 1, in_transit: 2, received: 3 };
export const JOURNEY_MILESTONES: readonly JourneyMilestone[] = ["collection", "in_transit", "received"];

/** The command key of a registration's journey milestone email. */
export const milestoneKey = (m: JourneyMilestone) => `milestone:${m}`;
/** The command key of a registration's incident email: the refresh that set the exception. */
export const incidentKey = (factVersion: number) => `incident:${factVersion}`;

/** Recorded when Amphora hands us a tracking number without naming the carrier (never "correos"). */
export const UNKNOWN_CARRIER = "UNKNOWN";

export const isException = (status: string) => status.startsWith("EXCEPTION");

export type StoredFacts = {
  status: string | null;
  statusException: string | null;
  locator: string | null;
  /** The version the facts were read at; the incident key names v + 1. */
  factVersion: number;
};

export type ObservedFacts = {
  status: string | null | undefined;
  carrier?: string | null;
  carrierNumber?: string | null;
  carrierUrl?: string | null;
};

export type FactDecision = {
  /** The status to store, or null to keep it. */
  status: string | null;
  /** `status_exception` to store (null clears it), or undefined to keep it. */
  exception: string | null | undefined;
  /** Tracking to add (the registration held none). */
  tracking: { locator: string; carrier: string; carrierUrl: string | null } | null;
  /** Notify command keys first reached by this read. */
  notify: string[];
  /** An exception set from NULL by this read (ops is told whether or not the customer can be). */
  incident: string | null;
  /** A lower rank than stored: logged, not written. */
  stale: string | null;
  /** FINISHED vs FINISHED_REJECTED: a human's (investigation). */
  conflict: string | null;
  /** A non-exception status outside the rank (e.g. CANCELLED): logged, not written. */
  unranked: string | null;
};

export function decideFacts(stored: StoredFacts, observed: ObservedFacts): FactDecision {
  const decision: FactDecision = {
    status: null,
    exception: undefined,
    tracking: null,
    notify: [],
    incident: null,
    stale: null,
    conflict: null,
    unranked: null,
  };
  const status = String(observed.status ?? "").trim().toUpperCase();

  const number = String(observed.carrierNumber ?? "").trim();
  if (!stored.locator && number) {
    decision.tracking = {
      locator: number,
      carrier: String(observed.carrier ?? "").trim() || UNKNOWN_CARRIER,
      carrierUrl: String(observed.carrierUrl ?? "").trim() || null,
    };
    decision.notify.push(milestoneKey("collection"));
  }
  const locator = stored.locator ?? decision.tracking?.locator ?? null;

  if (status === "") return decision;

  if (isException(status)) {
    if (stored.statusException !== status) decision.exception = status;
    if (stored.statusException === null) {
      decision.incident = status;
      // The customer hears of an incident only about a parcel we can name.
      if (locator) decision.notify.push(incidentKey(stored.factVersion + 1));
    }
    return decision;
  }

  if (stored.statusException !== null) decision.exception = null;

  const rank = STATUS_RANK[status];
  if (rank === undefined) {
    decision.unranked = status;
    return decision;
  }
  const storedRank = stored.status ? STATUS_RANK[stored.status.toUpperCase()] ?? -1 : -1;
  if (rank === TERMINAL_RANK && storedRank === TERMINAL_RANK && status !== stored.status?.toUpperCase()) {
    decision.conflict = `${stored.status} stored, ${status} observed`;
    return decision;
  }
  if (rank < storedRank) {
    decision.stale = `${status} observed below ${stored.status}`;
    return decision;
  }
  if (rank === storedRank) return decision;

  decision.status = status;
  if (rank >= RECEIVED_RANK && storedRank < RECEIVED_RANK) {
    decision.notify.push(milestoneKey("received"));
  } else if (rank >= IN_TRANSIT_RANK && storedRank < IN_TRANSIT_RANK && !decision.notify.includes(milestoneKey("collection"))) {
    // The collection email already says the parcel is on its way: one email for one moment.
    decision.notify.push(milestoneKey("in_transit"));
  }
  return decision;
}
