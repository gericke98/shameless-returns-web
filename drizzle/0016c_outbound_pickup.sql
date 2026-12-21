-- Pickup-point notices for outbound parcels (plan docs/superpowers/plans/
-- 2026-12-20-pickup-point-mac-reader.md, rev 2 + round-2 fixes, decision A).
-- Additive: new tables only.

-- Every Amphora outbound order, from the moment we first see it (discovery).
-- Identity (decision A): the Amphora order id, whatever its kind ('SHP <shopify
-- legacy id>', 'API ...-REP', 'CHN ...').
CREATE TABLE IF NOT EXISTS outbound_orders (
  amphora_order_id text PRIMARY KEY,
  shopify_order_id text,  -- only an SHP order names one; NULL = no recipient source
  order_name text,
  carrier text,
  carrier_number text,
  carrier_url text,
  shipped_at timestamptz,
  -- Amphora's own creation time (`time`): the discovery cursor resumes from the
  -- newest one stored, so no order is skipped while the cron is down.
  amphora_created_at timestamptz,
  amphora_status text,
  -- unshipped: re-read by id until it ships; open: read by the Mac each day;
  -- closed: carrier reported delivered, Amphora cancelled it, or it shipped
-- before go-live; review: a person decides (no email).
  stage text NOT NULL DEFAULT 'unshipped' CHECK (stage IN ('unshipped', 'open', 'closed', 'review')),
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS outbound_orders_stage ON outbound_orders (stage);

-- Every carrier reference ever seen for an order. More than one of a kind
-- sends the order to review: a relabel or a second parcel never earns a
-- second first email (decision A, Codex round 2 #3).
CREATE TABLE IF NOT EXISTS outbound_carrier_refs (
  amphora_order_id text NOT NULL REFERENCES outbound_orders (amphora_order_id),
  kind text NOT NULL CHECK (kind IN ('amphora_carrier_number', 'gls_expedition')),
  reference text NOT NULL,
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (amphora_order_id, kind, reference)
);

-- One run per Madrid calendar date, created by the server with its assigned
-- items. Coverage is computed from the items, never self-reported.
CREATE TABLE IF NOT EXISTS reader_runs (
  id uuid PRIMARY KEY,
  madrid_date date NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  reader_id text
);

CREATE TABLE IF NOT EXISTS reader_run_items (
  run_id uuid NOT NULL REFERENCES reader_runs (id),
  amphora_order_id text NOT NULL REFERENCES outbound_orders (amphora_order_id),
  carrier text NOT NULL,
  carrier_url text NOT NULL,
  outcome text NOT NULL DEFAULT 'pending' CHECK (outcome IN ('pending', 'observed', 'failed')),
  detail text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (run_id, amphora_order_id)
);

-- Replay protection for the reader's signed requests.
CREATE TABLE IF NOT EXISTS reader_nonces (
  nonce text PRIMARY KEY,
  seen_at timestamptz NOT NULL DEFAULT now()
);

-- Immutable: one row per answer the reader brought back (allow-listed fields only).
CREATE TABLE IF NOT EXISTS parcel_observations (
  id uuid PRIMARY KEY,
  amphora_order_id text NOT NULL REFERENCES outbound_orders (amphora_order_id),
  run_id uuid NOT NULL REFERENCES reader_runs (id),
  carrier text NOT NULL,
  observed_at timestamptz NOT NULL DEFAULT now(),
  newest_event_at timestamptz,
  payload jsonb NOT NULL,
  payload_hash text NOT NULL
);
CREATE INDEX IF NOT EXISTS parcel_observations_order ON parcel_observations (amphora_order_id, observed_at);

-- The current reading of each order's parcel. evidence_version moves on ANY
-- change to what an email could say (state, shop, deadline), never backwards
-- on an older carrier event.
CREATE TABLE IF NOT EXISTS parcel_state (
  amphora_order_id text PRIMARY KEY REFERENCES outbound_orders (amphora_order_id),
  reading jsonb NOT NULL,
  evidence_hash text NOT NULL,
  evidence_version integer NOT NULL DEFAULT 1,
  -- The newest carrier event seen; it only moves forward (an older answer is
  -- kept in parcel_observations but never applied).
  newest_event_at timestamptz,
  -- The Madrid date of the run whose answer was last applied. A notice is
  -- proposed, claimed and sent only on a parcel read in TODAY's run.
  observed_on date NOT NULL,
  observation_id uuid NOT NULL REFERENCES parcel_observations (id),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- The right to send one kind of notice for one order, held once, forever.
CREATE TABLE IF NOT EXISTS pickup_entitlements (
  id uuid PRIMARY KEY,
  amphora_order_id text NOT NULL REFERENCES outbound_orders (amphora_order_id),
  purpose text NOT NULL CHECK (purpose IN ('first', 'reminder')),
  -- open: may be proposed; spent: Postmark accepted one; uncertain: a send
  -- may have happened (never resent); refused: Postmark refused it (a person decides).
  state text NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'spent', 'uncertain', 'refused')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (amphora_order_id, purpose)
);

-- Versions of one entitlement's email. At most one live version at a time;
-- a superseded version keeps its history.
-- Standing approvals (Santi, 21 Dec 2026: the emails go out from the fixed
-- template with no per-email approval). Each grant is a decision with its own
-- id, kept forever: who granted it and when, who revoked it and when. At most
-- one is in force. While one is, a new version is created `approved` and
-- names it; otherwise a version waits `proposed` for an approval by id.
-- Revocation is prospective: versions already approved keep their approval
-- (the kill switch for sends in flight is PICKUP_EMAILS_ENABLED).
CREATE TABLE IF NOT EXISTS pickup_standing_approvals (
  id uuid PRIMARY KEY,
  granted_by text NOT NULL,
  granted_at timestamptz NOT NULL DEFAULT now(),
  revoked_by text,
  revoked_at timestamptz,
  CHECK ((revoked_by IS NULL) = (revoked_at IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS pickup_standing_approvals_one_in_force
  ON pickup_standing_approvals ((true)) WHERE revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS pickup_proposals (
  id uuid PRIMARY KEY,
  entitlement_id uuid NOT NULL REFERENCES pickup_entitlements (id),
  evidence_version integer NOT NULL,
  recipient text NOT NULL,
  locale text NOT NULL CHECK (locale IN ('es', 'en')),
  content jsonb NOT NULL,
  content_hash text NOT NULL,
  -- What the approval is bound to besides the evidence version: the tracking
  -- link and language in the email. Dispatch needs both still current.
  carrier_url text NOT NULL,
  -- the Madrid date this version may be sent on (first: from it until the
  -- deadline; reminder: only on it).
  send_on date NOT NULL,
  state text NOT NULL DEFAULT 'proposed' CHECK (state IN (
    'proposed', 'approved', 'claimed', 'dispatched', 'accepted', 'rejected', 'uncertain', 'superseded')),
  -- Who approved it: a person by id (approved_by), or a standing approval
  -- (standing_approval_id), never both. approved_at: when it became approved.
  approved_by text,
  standing_approval_id uuid REFERENCES pickup_standing_approvals (id),
  approved_at timestamptz,
  -- The current claim (the fence): who, which generation, until when.
  owner uuid,
  lease_gen integer NOT NULL DEFAULT 0,
  lease_until timestamptz,
  attempt_id uuid,
  dispatched_at timestamptz,
  message_id text,
  error_code integer,
  error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (approved_by IS NULL OR standing_approval_id IS NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS pickup_proposals_one_live
  ON pickup_proposals (entitlement_id) WHERE state NOT IN ('superseded', 'rejected');

-- Every claim of a proposal, kept: a claim that expires and is taken over
-- keeps its own row (Codex code review M6). The proposal row holds the fence.
CREATE TABLE IF NOT EXISTS pickup_attempts (
  id uuid PRIMARY KEY,
  proposal_id uuid NOT NULL REFERENCES pickup_proposals (id),
  owner uuid NOT NULL,
  lease_gen integer NOT NULL,
  claimed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  dispatched_at timestamptz,
  outcome text CHECK (outcome IN ('accepted', 'rejected', 'uncertain', 'superseded', 'expired')),
  message_id text,
  error_code integer,
  error text,
  UNIQUE (proposal_id, lease_gen)
);

-- The go-live boundary, set once by an operator script.
CREATE TABLE IF NOT EXISTS pickup_policy (
  id integer PRIMARY KEY CHECK (id = 1),
  -- Go-live boundary: parcels shipped before it are recorded closed and never
  -- read; discovery starts here. Without this row the cron does nothing.
  open_from timestamptz NOT NULL,
  set_by text NOT NULL,
  set_at timestamptz NOT NULL DEFAULT now()
);

-- What a person must look at: CTT/DHL/UPS parcels, carrier references that
-- changed, unknown carrier states, uncertain or refused sends, old open parcels.
CREATE TABLE IF NOT EXISTS parcel_reviews (
  id uuid PRIMARY KEY,
  amphora_order_id text NOT NULL REFERENCES outbound_orders (amphora_order_id),
  reason text NOT NULL,
  detail text,
  opened_at timestamptz NOT NULL DEFAULT now(),
  reviewer text,
  disposition text,
  evidence text,
  resolved_at timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS parcel_reviews_one_open
  ON parcel_reviews (amphora_order_id, reason) WHERE resolved_at IS NULL;
