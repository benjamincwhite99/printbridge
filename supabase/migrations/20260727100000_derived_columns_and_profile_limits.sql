-- FotosCraft — Migration 014: derived columns are not client-writable, and
-- maker_profiles gets the treatment every other client-written table has.
--
-- Fifth audit (2026-07-27). Two findings, both confirmed against production
-- before this was written.
--
-- The through-line: 006a already recorded that for `public_jobs` "the column
-- list IS the security boundary". That instinct was applied to READS — which
-- columns anon may see — and never to WRITES. RLS gates rows, not columns, so
-- every column a policy does not name is one the client picks. On `jobs` the
-- two nobody had named are the two the storefront sorts and brags with.
--
--   * `Auth insert` (007) enumerates owner_id / accepted_maker_id /
--     accepted_bid_id / paid_at / status. created_at and bids_count are not in
--     that list.
--   * `jobs_rate_limit()` (013) is the only BEFORE INSERT trigger and returns
--     NEW untouched — it is a throttle, not a sanitiser.
--   * `Owner update` constrains no columns, and 007's trigger guards only the
--     payment columns for the owner.
--
-- Confirmed: a job inserted with created_at = 2020-01-01 and bids_count = 99999
-- stored both verbatim and read back through the anon key on public_jobs. A
-- date in the future takes the first card on marketplace.html permanently
-- (db.js:77 sorts created_at desc) and bids_count renders beside it as social
-- proof. 013's 1/min throttle does not help — one row is the whole attack — and
-- UPDATE is not throttled at all, so the row can be re-pinned in a loop.
--
-- Family: 009 (shill bids inflate bids_count) and 012 (the counter never
-- incremented) both fixed how the number is DERIVED. Neither closed the path
-- that writes it directly.


-- ── 1. jobs: stamp the derived columns on INSERT ────────────────────────────
--
-- Extends 013's trigger rather than adding a second BEFORE INSERT trigger, so
-- there is still exactly one and no ordering question of the kind 010 had to
-- reason about.
--
-- The stamps sit AFTER the `auth.uid() IS NULL` early return on purpose: the
-- service role (SQL-editor seeds, and supabase-setup.sql's owner_id-NULL seed
-- rows, which carry deliberate historical created_at values) must keep the
-- dates it supplies. Only a client-side insert gets overwritten.

CREATE OR REPLACE FUNCTION jobs_rate_limit()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF auth.uid() IS NULL THEN
    RETURN NEW;
  END IF;

  -- Derived columns: whatever the client sent is discarded, not validated —
  -- same posture as 008 takes with bids.bidder_name.
  NEW.created_at := now();
  NEW.bids_count := 0;

  INSERT INTO request_log (user_id, action, minute)
  VALUES (NEW.owner_id, 'job', date_trunc('minute', now()));
  RETURN NEW;
EXCEPTION WHEN unique_violation THEN
  RAISE EXCEPTION 'one commission per minute — try again shortly';
END;
$$;


-- ── 2. jobs: hold the derived columns still on UPDATE ───────────────────────
--
-- The insert stamp alone is worth nothing: `Owner update` would let the same
-- account PATCH created_at straight back to any value, unthrottled.
--
-- RAISE rather than a silent pin, so tampering is visible and check #23 can
-- assert a specific string. Safe for the real client: db.js only ever sends
-- {status, updated_at} (updateJobStatus) or {accepted_bid_id} (acceptBid), and
-- PostgREST leaves unnamed columns at their OLD value, so neither trips this.
--
-- WHY THE BIDDER IS NOT COVERED, AND MUST NOT BE: increment_bids_count() (012)
-- is SECURITY DEFINER, but SECURITY DEFINER swaps the ROLE, not the JWT — the
-- `auth.uid()` seen inside it is still the bidder's. A blanket
-- `IF auth.uid() IS NOT NULL THEN NEW.bids_count := OLD.bids_count` would
-- therefore silently break the counter 012 just finished repairing. The bidder
-- is neither owner nor accepted_maker (009 blocks self-bids, and the unique
-- index from 003 stops a maker bidding twice on a job they already hold), so
-- they match neither branch below and the increment passes through. A bidder
-- cannot PATCH jobs directly either: `Owner update` and `Maker mark delivered`
-- are the only UPDATE policies and they match neither.

CREATE OR REPLACE FUNCTION jobs_guard_maker_update()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF auth.uid() IS NULL THEN
    RETURN NEW;  -- service role: stripe-webhook / video-job-poller
  END IF;

  -- The buyer may edit their own job, but not declare it paid or hired.
  IF auth.uid() = OLD.owner_id THEN
    IF (NEW.paid_at, NEW.stripe_session_id, NEW.accepted_maker_id, NEW.owner_id)
       IS DISTINCT FROM
       (OLD.paid_at, OLD.stripe_session_id, OLD.accepted_maker_id, OLD.owner_id)
    THEN
      RAISE EXCEPTION 'payment state is set by the payment webhook only';
    END IF;

    IF (NEW.created_at, NEW.bids_count)
       IS DISTINCT FROM (OLD.created_at, OLD.bids_count)
    THEN
      RAISE EXCEPTION 'created_at and bids_count are derived, not client-writable';
    END IF;
  END IF;

  -- The hired maker may only move status (006b/007 — created_at and bids_count
  -- added to the guarded tuple, which is the same hole one role over).
  IF auth.uid() = OLD.accepted_maker_id
     AND auth.uid() IS DISTINCT FROM OLD.owner_id
  THEN
    IF (NEW.title, NEW.description, NEW.file_url, NEW.price_min, NEW.price_max,
        NEW.owner_id, NEW.accepted_bid_id, NEW.accepted_maker_id, NEW.paid_at,
        NEW.created_at, NEW.bids_count)
       IS DISTINCT FROM
       (OLD.title, OLD.description, OLD.file_url, OLD.price_min, OLD.price_max,
        OLD.owner_id, OLD.accepted_bid_id, OLD.accepted_maker_id, OLD.paid_at,
        OLD.created_at, OLD.bids_count)
    THEN
      RAISE EXCEPTION 'makers may only change job status';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

-- Trigger unchanged from 007; restated so the posture reads in one place and
-- this file is idempotent on a fresh database.
DROP TRIGGER IF EXISTS on_jobs_maker_update ON jobs;
CREATE TRIGGER on_jobs_maker_update
  BEFORE UPDATE ON jobs
  FOR EACH ROW EXECUTE FUNCTION jobs_guard_maker_update();


-- ── 3. bids.created_at: the same hole, one table over ───────────────────────
--
-- db.js getBids() orders by created_at desc, so a client-chosen date pins a bid
-- to the top of the buyer's list in the accept modal. Narrower than the jobs
-- case (003's unique index allows one bid per maker per job, so the reach is
-- one row per job) but the same defect and the same one-line fix.
--
-- Folded into 010's existing trigger for the same reason as section 1. Guarded
-- on auth.uid() so a future service-role backfill keeps its own timestamps;
-- 010 assumes a JWT is present anyway, since request_log.user_id is NOT NULL
-- and NEW.bidder_id comes from `auth.uid() = bidder_id` in the INSERT policy.

CREATE OR REPLACE FUNCTION bids_rate_limit()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF auth.uid() IS NOT NULL THEN
    NEW.created_at := now();
  END IF;

  INSERT INTO request_log (user_id, action, minute)
  VALUES (NEW.bidder_id, 'bid', date_trunc('minute', now()));
  RETURN NEW;
EXCEPTION WHEN unique_violation THEN
  RAISE EXCEPTION 'one bid per minute — try again shortly';
END;
$$;

-- Name still has to sort after 008's on_bid_set_bidder_name — see 010.
DROP TRIGGER IF EXISTS on_bid_throttle ON bids;
CREATE TRIGGER on_bid_throttle
  BEFORE INSERT ON bids
  FOR EACH ROW EXECUTE FUNCTION bids_rate_limit();


-- ── 4. maker_profiles: bound the free text ──────────────────────────────────
--
-- 013's method was "which client-writable table has no BEFORE INSERT trigger?"
-- Asked of maker_profiles, the answer is: this one. It has `Own profile FOR
-- ALL` and `Public read USING (true)`, 008 capped `name` and stopped, and
-- `region` and `materials` had no bound at all. Confirmed: a 20 000-character
-- region and a 500-element materials array were both stored and both readable
-- through the anon key.
--
-- Rows are bounded (the PK is auth.uid(), one per account), so unlike 013 this
-- is unbounded row SIZE rather than unbounded row count.

-- Normalise before constraining — 007/010/013's order, and the reason is the
-- same: a bad row is cosmetic, a migration that will not apply is not.
UPDATE maker_profiles
   SET region = 'Rest of world'
 WHERE region IS NULL
    OR region NOT IN ('North America','Europe','Australia','Rest of world');

-- region is a 4-value <select> in makers.html with no free-text path, so a
-- whitelist is tighter than a length cap and matches how `type` and
-- `complexity` are already handled. Adding an option to that <select> means
-- adding it here — the save surfaces the failure as a toast (makers.js
-- saveProfile), so it fails loudly rather than silently, which is the same
-- reasoning 008 used for capping name at the source.
ALTER TABLE maker_profiles DROP CONSTRAINT IF EXISTS maker_profiles_region_valid;
ALTER TABLE maker_profiles ADD CONSTRAINT maker_profiles_region_valid
  CHECK (region IN ('North America','Europe','Australia','Rest of world'));

UPDATE maker_profiles
   SET materials = materials[1:8]
 WHERE array_length(materials, 1) > 8;

UPDATE maker_profiles
   SET materials = ARRAY(
         SELECT m FROM unnest(materials) m
          WHERE m IN ('PLA','PETG','Resin','Nylon','NylonSLS'))
 WHERE NOT (materials <@ ARRAY['PLA','PETG','Resin','Nylon','NylonSLS']::text[]);

-- BOTH halves are load-bearing, and the reason is worth keeping:
--
--   * `<@` (contained by) whitelists the element VALUES but says nothing about
--     cardinality — on its own it happily accepts 10 000 copies of 'PLA'.
--   * array_length caps the cardinality but says nothing about the elements —
--     on its own it accepts 8 strings of any size each. That is 013's choice for
--     jobs.materials, and it is why "8 elements" is not the same as "bounded".
--
-- A whitelist rather than a per-element length cap because the first attempt at
-- this shipped as `(SELECT max(length(m)) FROM unnest(materials) m) <= 40` and
-- Postgres rejected the migration outright: **CHECK constraints may not contain
-- subqueries** (SQLSTATE 0A000), and the obvious rewrites are dead ends too —
-- array_to_string and the ::text cast are both STABLE, not IMMUTABLE, so
-- neither is usable in a CHECK either. The remaining options were an IMMUTABLE
-- helper function or an operator. `<@` is the operator, needs no new schema
-- object, and is strictly tighter than any length bound.
--
-- Cost of the whitelist, accepted knowingly: adding a material to makers.html's
-- checkboxes now needs a line here too. That is the same trade already taken for
-- `region` above, and it fails loudly rather than silently — makers.js
-- saveProfile surfaces the constraint error as a toast.
ALTER TABLE maker_profiles DROP CONSTRAINT IF EXISTS maker_profiles_materials_len;
ALTER TABLE maker_profiles ADD CONSTRAINT maker_profiles_materials_len
  CHECK (
    materials IS NULL
    OR array_length(materials, 1) IS NULL
    OR (array_length(materials, 1) <= 8
        AND materials <@ ARRAY['PLA','PETG','Resin','Nylon','NylonSLS']::text[])
  );


-- ── 5. maker_profiles: throttle the unbounded verb ──────────────────────────
--
-- BEFORE UPDATE ONLY, AND THAT IS THE WHOLE DESIGN. The primary key is
-- auth.uid(), so INSERT is already bounded to exactly one row per account —
-- there is nothing there to throttle. UPDATE is the verb with no ceiling, and
-- it is what an abuse loop actually uses.
--
-- Putting it on BOTH would break every legitimate save. makers.js writes via
-- `upsert(..., { onConflict: "id" })` → INSERT ... ON CONFLICT DO UPDATE, and
-- Postgres fires the BEFORE INSERT trigger on the proposed row and THEN the
-- BEFORE UPDATE trigger when the conflict resolves. One upsert would execute
-- the function twice, the second call would collide with the request_log row
-- the first just wrote, and the profile form would fail permanently with "one
-- profile update per minute" on its very first use.
--
-- Consequence worth knowing for the verify script: a CHECK constraint from
-- section 4 is evaluated AFTER all BEFORE triggers, so an oversized field on an
-- existing row spends a throttle slot before the constraint refuses it. The
-- statement then rolls back — including this trigger's request_log row — so no
-- slot is actually lost, exactly as 010 and 013 record for their own tables.

CREATE OR REPLACE FUNCTION maker_profiles_rate_limit()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF auth.uid() IS NULL THEN
    RETURN NEW;  -- service role
  END IF;

  INSERT INTO request_log (user_id, action, minute)
  VALUES (NEW.id, 'profile', date_trunc('minute', now()));
  RETURN NEW;
EXCEPTION WHEN unique_violation THEN
  RAISE EXCEPTION 'one profile update per minute — try again shortly';
END;
$$;

DROP TRIGGER IF EXISTS on_profile_throttle ON maker_profiles;
CREATE TRIGGER on_profile_throttle
  BEFORE UPDATE ON maker_profiles
  FOR EACH ROW EXECUTE FUNCTION maker_profiles_rate_limit();

-- Keyed on NEW.id for the same reason 013 keys on NEW.owner_id: the "Own
-- profile" policy already forces auth.uid() = id, so the throttle and the row
-- cannot disagree about whose slot is being spent.


-- ── 6. Verification ─────────────────────────────────────────────────────────
-- ./verify-security.sh   → #23 #24 #25 (need FC_TEST_EMAIL + FC_ALLOW_WRITE_PROBES=1)
--                          #26 is anon-only and creates nothing.
--
-- NOT fixed here, because it cannot be: #26 asserts the Supabase Auth minimum
-- password length, which lives in the dashboard (Authentication → Policies),
-- not in SQL. It reads 6 today. See site/auth.js for the client half.
