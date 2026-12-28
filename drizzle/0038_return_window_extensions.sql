-- Per-order return-window extension (Santi, 28 Dec 2026: "close the gap").
--
-- A person may let ONE order be returned or exchanged later than its standard
-- window (15 days from reception, lib/returnWindow.ts) and any campaign — e.g.
-- a customer waiting for a size to come back into stock. The decision is
-- explicit data with its author, never a hardcoded list or a fake campaign:
--
--   order_id       the Shopify order id (digits; what every window check reads)
--   order_name     its human number, for the operator reading the row
--   returns_until  the last Madrid calendar day a return may START (inclusive)
--   reason         why (free text, required)
--   approved_by    who decided (required)
--   approved_at    when it was recorded
--   revision       1 for the first decision, +1 each time a person replaces it;
--                  a replacement names the revision it read, so two people
--                  never silently overwrite each other
--
-- One row per order. The later of the standard, campaign and extension
-- deadlines wins, so a row can only extend a window, never shorten one. Fees,
-- stock and every other portal rule are unchanged.
--
-- Additive: a new table, nothing existing is read differently until a row is
-- written (scripts/extend-window.ts). DDL before deploy.

CREATE TABLE IF NOT EXISTS return_window_extensions (
  order_id      text PRIMARY KEY CONSTRAINT return_window_extensions_order_id_digits CHECK (order_id ~ '^[0-9]+$'),
  order_name    text NOT NULL,
  returns_until date NOT NULL,
  reason        text NOT NULL CONSTRAINT return_window_extensions_reason_present CHECK (reason ~ '[^[:space:]]'),
  approved_by   text NOT NULL CONSTRAINT return_window_extensions_approved_by_present CHECK (approved_by ~ '[^[:space:]]'),
  approved_at   timestamptz NOT NULL DEFAULT now(),
  revision      integer NOT NULL DEFAULT 1 CONSTRAINT return_window_extensions_revision_positive CHECK (revision > 0)
);
