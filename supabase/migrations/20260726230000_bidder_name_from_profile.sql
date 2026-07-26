-- FotosCraft — Migration 008: bidder_name comes from maker_profiles, and
-- bidding requires a profile.
--
-- Closes the impersonation half of finding #6 (007 only capped the length).
--
-- bids.bidder_name was a text box the maker retyped on every bid, tied to
-- nothing. It is the identity the buyer sees in the "new bid" email, in the
-- accept modal, and on the Stripe line item — so "FotosCraft Support" was a
-- valid bid name. maker_profiles already exists, is keyed on auth.users.id,
-- and bids.bidder_id is already that same id, so the name is derivable.
--
-- Enforced with a trigger rather than in the client: bids are inserted straight
-- through PostgREST, so a client-side gate is a suggestion. The trigger is both
-- the anti-impersonation fix and the bidding gate — one place, one rule.
--
-- Note this makes bidder_name a snapshot taken at bid time. Renaming a profile
-- does not rewrite historical bids, which is what you want for a record of what
-- the buyer actually saw.

-- ── 1. Cap the source, or the cap on bids becomes a confusing error ─────────
-- Without this a >60 char profile name passes here and then fails the
-- bids_bidder_name_len check from 007, blaming the bid instead of the profile.

UPDATE maker_profiles SET name = left(name, 60) WHERE length(name) > 60;

ALTER TABLE maker_profiles DROP CONSTRAINT IF EXISTS maker_profiles_name_len;
ALTER TABLE maker_profiles ADD CONSTRAINT maker_profiles_name_len
  CHECK (length(name) BETWEEN 1 AND 60);


-- ── 2. Derive bidder_name, and refuse bids from accounts with no profile ────
--
-- SECURITY DEFINER on purpose: maker_profiles has a "Public read" policy today,
-- so the lookup would work either way, but if that policy is ever tightened
-- this trigger would start rejecting every bid in the product with a
-- "set up a maker profile" message that makes no sense. DEFINER decouples the
-- bidding gate from how readable the profile directory happens to be.

CREATE OR REPLACE FUNCTION bids_set_bidder_name()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  profile_name text;
BEGIN
  SELECT name INTO profile_name FROM maker_profiles WHERE id = NEW.bidder_id;

  IF profile_name IS NULL THEN
    RAISE EXCEPTION 'set up a maker profile before bidding'
      USING HINT = 'https://www.fotoscraft.com/makers.html';
  END IF;

  -- Whatever the client sent is discarded, not validated.
  NEW.bidder_name := profile_name;
  RETURN NEW;
END;
$$;

-- UPDATE OF bidder_id is covered too. There is no UPDATE policy on bids today,
-- so it cannot fire — but if one is ever added, re-pointing a bid at another
-- account must not carry the old name along with it.
DROP TRIGGER IF EXISTS on_bid_set_bidder_name ON bids;
CREATE TRIGGER on_bid_set_bidder_name
  BEFORE INSERT OR UPDATE OF bidder_id ON bids
  FOR EACH ROW EXECUTE FUNCTION bids_set_bidder_name();


-- ── 3. Backfill ─────────────────────────────────────────────────────────────
-- No-op on production (bids is empty as of this migration). Bids whose bidder
-- has no profile keep the name they were given — there is nothing truer to
-- replace it with, and deleting a real bid to tidy a display string is worse.

UPDATE bids b
   SET bidder_name = p.name
  FROM maker_profiles p
 WHERE p.id = b.bidder_id
   AND b.bidder_name IS DISTINCT FROM p.name;
