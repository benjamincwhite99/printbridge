-- FotosCraft — Migration 024: where to ship it, and who to.
--
-- The marketplace has always ended one step short of the product. A buyer
-- posts a job, makers bid, the buyer pays, the hired maker downloads the STL
-- and prints it — and then ships a physical object to a person whose name and
-- address exist nowhere in this database. Not a column, not a table, not a
-- form. The maker email in stripe-webhook literally tells them to "check your
-- dashboard for their contact details", a feature that has never existed.
--
-- The only thing that looked like it addressed this was a decoy: create.html
-- renders a "Shipping to" <select>, but its value fed the price quote and was
-- thrown away — app.js hardcoded region = 'North America' on every insert.
--
-- Collection moves to Stripe Checkout (shipping_address_collection), so the
-- address arrives already validated and normalised, no new form to write, and
-- nothing is stored for the jobs that are never paid for. The webhook persists
-- it here.


-- ── 1. job_shipments ────────────────────────────────────────────────────────
--
-- A SEPARATE TABLE, not columns on `jobs`, and that is the whole security
-- design. 016 dropped "Bidder reads job bid on" for exactly one reason: RLS
-- gates ROWS, NOT COLUMNS, so a policy that matches a job row hands over every
-- column in it. `jobs` already has SELECT policies for the owner and the hired
-- maker, and will grow more. An address column on `jobs` would be readable
-- through every one of them, forever, including any added later by someone who
-- never thought about PII. Off to the side, the reachability of a buyer's home
-- address is a property of this file alone.
--
-- One row per job — job_id is the PK, not a surrogate id, so "two addresses
-- for one job" is unrepresentable rather than merely unlikely. CASCADE matches
-- bids.job_id: if the job is gone, the address must go with it.
--
-- Every text column is length-capped. These values arrive from Stripe, which
-- validates them as *addresses* — that is not the same as validating them as
-- *strings this application will store and render*, and the caps are what stop
-- a pathological value from reaching the dashboard at all. Same posture as 013.

CREATE TABLE IF NOT EXISTS job_shipments (
  job_id          text PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,

  -- Destination. Written by stripe-webhook from the Checkout session.
  recipient_name  text CHECK (char_length(recipient_name) <= 120),
  line1           text CHECK (char_length(line1)          <= 200),
  line2           text CHECK (char_length(line2)          <= 200),
  city            text CHECK (char_length(city)           <= 100),
  state           text CHECK (char_length(state)          <= 100),
  postal_code     text CHECK (char_length(postal_code)    <= 32),
  country         text CHECK (char_length(country)        <= 2),
  phone           text CHECK (char_length(phone)          <= 32),

  -- Fulfilment. Written by the mark-shipped edge function.
  carrier         text CHECK (char_length(carrier)         <= 60),
  tracking_number text CHECK (char_length(tracking_number) <= 100),
  shipped_at      timestamptz,

  created_at      timestamptz DEFAULT now(),
  updated_at      timestamptz DEFAULT now()
);


-- ── 2. Privileges: REVOKE first, GRANT second ───────────────────────────────
--
-- 015's lesson, applied without having to relearn it. Supabase's bootstrap
-- ships
--
--     ALTER DEFAULT PRIVILEGES IN SCHEMA public
--       GRANT ALL ON TABLES TO postgres, anon, authenticated, service_role;
--
-- so this table was born with anon INSERT/UPDATE/DELETE the moment CREATE TABLE
-- ran, and a GRANT in a migration describes what was ADDED, not what is HELD.
-- Unlike public_jobs this is a real table with RLS, so RLS would have caught
-- the writes anyway — but "a second control also happens to hold" is how 015
-- got missed for a day. Revoke, then grant back only SELECT.

REVOKE ALL ON job_shipments FROM PUBLIC;
REVOKE ALL ON job_shipments FROM anon, authenticated;
GRANT SELECT ON job_shipments TO authenticated;
GRANT ALL ON job_shipments TO service_role;


-- ── 3. RLS: SELECT policies only ────────────────────────────────────────────
--
-- There is deliberately NO INSERT, UPDATE or DELETE policy. Both writers are
-- edge functions holding the service role, which bypasses RLS. That is what
-- lets this table skip the column-guard trigger `jobs` needs
-- (jobs_guard_maker_update): if a client cannot write any column, there is no
-- question of which columns it may write. The maker submits tracking through
-- mark-shipped, which re-verifies them server-side, rather than through a
-- policy that would also have to stop them rewriting the buyer's address.
--
-- anon gets nothing at all. `public_jobs` is untouched by this migration and is
-- a fixed projection, so nothing here can reach the anonymous marketplace feed.

ALTER TABLE job_shipments ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Owner reads own shipment" ON job_shipments;
CREATE POLICY "Owner reads own shipment" ON job_shipments
  FOR SELECT USING (
    EXISTS (
      SELECT 1 FROM jobs j
      WHERE j.id = job_shipments.job_id
        AND j.owner_id = auth.uid()
    )
  );

-- Scoped three ways, not one. `accepted_maker_id` alone would be enough to ship
-- an order, but it is set by the webhook at the same instant paid_at is, and
-- pinning both plus the status set means a future code path that hires a maker
-- without taking payment does not silently also hand out a home address. The
-- status list is every state a hired maker can legitimately be in; `routing`
-- and the pre-payment states are absent because a bid being *reserved*
-- (db.js acceptBid sets accepted_bid_id only) must not disclose anything.
DROP POLICY IF EXISTS "Hired maker reads shipment" ON job_shipments;
CREATE POLICY "Hired maker reads shipment" ON job_shipments
  FOR SELECT USING (
    EXISTS (
      SELECT 1 FROM jobs j
      WHERE j.id = job_shipments.job_id
        AND j.accepted_maker_id = auth.uid()
        AND j.paid_at IS NOT NULL
        AND j.status IN ('in_progress','shipped','delivered','complete')
    )
  );

-- Both policies filter `jobs` by id, which is its PK, so no index is needed
-- here beyond the PK job_shipments already has.
--
-- ONE DEPENDENCY WORTH KNOWING ABOUT: a policy's subquery is itself subject to
-- RLS as the invoking role — these are plain policies, not SECURITY DEFINER
-- functions. So each one above only works because the same role already has a
-- matching SELECT policy on `jobs`: 006b's "Owner reads own jobs" and "Accepted
-- maker reads job" respectively. Dropping either of those does not open this
-- table up, it silently CLOSES it — the shipment read starts returning nothing
-- and the maker's dashboard quietly loses the address. Fail-closed, so not a
-- disclosure risk, but it is an invisible one: verify-security.sh #34 asserts a
-- stranger sees nothing, which stays green either way. The E2E check that the
-- hired maker CAN see the address is what catches it.


-- ── 4. jobs.status gains 'shipped' ──────────────────────────────────────────
--
-- Extends the list 002 last touched. 'delivered' is NOT removed: it stays as
-- the digital path, for a modeler bid (bids.specialty = 'model') whose
-- deliverable is a file and which is never posted anywhere. Physical work goes
-- in_progress → shipped → complete; digital goes in_progress → delivered →
-- complete. Both terminal transitions are the buyer's.
--
-- Widening a CHECK constraint cannot invalidate an existing row, so this is
-- safe to apply before the site deploy that starts writing the new value.

ALTER TABLE jobs DROP CONSTRAINT IF EXISTS jobs_status_check;
ALTER TABLE jobs ADD CONSTRAINT jobs_status_check
  CHECK (status IN ('needs_quote','needs_cleanup','ready_to_print','routing',
                    'in_progress','shipped','delivered','complete'));

-- Nothing to change in jobs_guard_maker_update() or the "Maker mark delivered"
-- RLS policy. The in_progress → shipped transition is performed by mark-shipped
-- under the service role, which both of those already wave through on
-- `auth.uid() IS NULL`. The maker's own client-side path is still limited to
-- exactly in_progress → delivered, which is what the digital case needs.
