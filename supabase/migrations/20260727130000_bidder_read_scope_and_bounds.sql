-- FotosCraft — Migration 016: the bidder read policy handed over the whole row,
-- plus the two bounds the sixth audit's sweep turned up.
--
-- DEPLOY ORDER MATTERS FOR SECTION 1. Unlike 015 this one is restrictive:
--
--   1. Deploy site/  (the new db.js stops embedding `jobs` off bids)
--   2. supabase db push   (this file)
--
-- The new db.js works fine while the old policy is still live, so there is no
-- window where anything is broken. Reversed, the dashboard's "My bids" tab goes
-- empty for every maker between the push and the deploy — the 006a/006b failure
-- mode, which is why the order is written down rather than assumed.


-- ── 1. jobs: a bid must not buy the whole row ───────────────────────────────
--
-- 006b added:
--
--   CREATE POLICY "Bidder reads job bid on" ON jobs FOR SELECT
--     USING (EXISTS (SELECT 1 FROM bids b
--                     WHERE b.job_id = jobs.id AND b.bidder_id = auth.uid()));
--
-- for one reason, stated in its own comment: "the dashboard 'My bids' tab embeds
-- jobs off bids and breaks without this."
--
-- But RLS gates ROWS, not columns, and PostgREST lets the caller name any column
-- it likes. db.js asked for five columns; the policy granted all nineteen. So
-- `GET /rest/v1/bids?select=*,jobs(*)` — or plainly `GET /rest/v1/jobs?select=*`
-- — returned owner_id, paid_at, stripe_session_id and accepted_maker_id for
-- every job the caller had bid on. Signup auto-confirms and a maker profile is
-- free, so the price of reading those columns across the entire marketplace was
-- one account and one bid per job.
--
-- This is 006a's own rule — "the column list IS the security boundary" — which
-- 014 applied to WRITES and this applies to the third case: a READ path that
-- goes round the view. Same family, third instance:
--   006a  public_jobs           column list enforced on anon reads
--   014   jobs INSERT/UPDATE    column list enforced on client writes
--   016   this                  column list enforced on BIDDER reads
--
-- The fix is to delete the policy rather than narrow it, because there is no way
-- to narrow it — RLS has no column dimension. The two columns a bidder actually
-- needs already come from somewhere the projection is fixed:
--
--   * title / status / accepted_bid_id → public_jobs (006a), already granted to
--     authenticated, and by construction cannot leak file_url or any id column.
--   * file_url → a direct read of `jobs`, which only "Owner reads own jobs" or
--     "Accepted maker reads job" can satisfy. A plain bidder matches neither and
--     gets an empty result — correct, since the download button only renders for
--     the accepted maker anyway.
--
-- Net effect on the product: none. Net effect on a bidder's reach: they can no
-- longer see who owns a job, whether it has been paid, or which maker was hired.

DROP POLICY IF EXISTS "Bidder reads job bid on" ON jobs;


-- ── 2. video_jobs.tier: the one client-written column with no bound ──────────
--
-- 013's method was "which client-writable table has no BEFORE INSERT trigger?"
-- and 014 applied it to maker_profiles. video_jobs looks exempt — it has no
-- INSERT policy at all, only service-role writers — and that is exactly what
-- hides this: video-worker-proxy takes `tier` straight out of the request body
--
--     if (parsed?.tier) startTier = parsed.tier;          (index.ts:144)
--     .insert({ id: jobId, user_id: user.id, tier: startTier, ... })
--
-- and inserts it with the service role. The column is TEXT NOT NULL with no
-- CHECK (migration 005), so "written only by the server" was never the same as
-- "not client-controlled" — the server was faithfully relaying the client.
--
-- Rendered through safeText in dashboard.js, so this is unbounded row SIZE, not
-- XSS. A whitelist rather than a length cap for the same reason 014 chose one
-- for maker_profiles.region: the client sends exactly one value (VIDEO_TIER =
-- "print", app.js:372), so a whitelist is both tighter and self-documenting.
-- 'preview' is included because it is the proxy's own fallback when the body
-- does not parse.

UPDATE video_jobs SET tier = 'preview'
 WHERE tier IS NULL OR tier NOT IN ('preview', 'print', 'studio');

ALTER TABLE video_jobs DROP CONSTRAINT IF EXISTS video_jobs_tier_valid;
ALTER TABLE video_jobs ADD CONSTRAINT video_jobs_tier_valid
  CHECK (tier IN ('preview', 'print', 'studio'));


-- ── 3. jobs: throttle the edit, not the update ──────────────────────────────
--
-- 013 capped INSERT at one commission per user per minute. 014 recorded that
-- "UPDATE is not throttled at all" and closed the specific hole it was chasing
-- by pinning created_at/bids_count. Nothing bounds how often a listing's title
-- and description can be rewritten, and those are the two fields that render on
-- the anon marketplace card.
--
-- A BLANKET UPDATE THROTTLE WOULD BREAK THE PRODUCT, which is why this one is
-- conditional. db.js issues two legitimate PATCHes — acceptBid({accepted_bid_id})
-- and updateJobStatus({status, updated_at}) — and a buyer holding two commissions
-- can easily accept both inside one minute. Under a blanket limiter the second
-- accept would fail with "one edit per minute", which is a real bug traded for a
-- Low-severity abuse case. So the slot is only spent when title or description
-- actually changes; PostgREST leaves unnamed columns at their OLD value, so
-- neither real caller ever trips it.
--
-- increment_bids_count() (012) also updates this table and is likewise safe: it
-- writes bids_count/updated_at only. Its SECURITY DEFINER swaps the ROLE but not
-- the JWT, so auth.uid() below is still the bidder's — the IS DISTINCT FROM guard
-- is what keeps that harmless, not the role. Same trap 014 documents.
--
-- Separate action key from 013's 'job': sharing one would mean posting a
-- commission and editing a different one in the same minute collide.

CREATE OR REPLACE FUNCTION jobs_edit_rate_limit()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF auth.uid() IS NULL THEN
    RETURN NEW;  -- service role: stripe-webhook / video-job-poller
  END IF;

  IF (NEW.title, NEW.description) IS NOT DISTINCT FROM (OLD.title, OLD.description) THEN
    RETURN NEW;  -- not an edit — status moves and bid acceptance pay nothing
  END IF;

  INSERT INTO request_log (user_id, action, minute)
  VALUES (auth.uid(), 'job_edit', date_trunc('minute', now()));
  RETURN NEW;
EXCEPTION WHEN unique_violation THEN
  RAISE EXCEPTION 'one commission edit per minute — try again shortly';
END;
$$;

-- NAME MATTERS, same as 010. BEFORE ROW triggers fire alphabetically and
-- `on_jobs_update_throttle` must sort AFTER 007's `on_jobs_maker_update`
-- ('m' < 'u'). Reversed, someone trying to forge paid_at would spend a rate
-- slot and get "one commission edit per minute" instead of the guard's
-- "payment state is set by the payment webhook only" — the throttle would be
-- masking the message the guard exists to give.
--
-- Keyed on auth.uid() rather than NEW.owner_id: unlike 013's INSERT case the
-- two can legitimately differ here, because the accepted maker also updates
-- this table and the slot spent should be the caller's own.
DROP TRIGGER IF EXISTS on_jobs_update_throttle ON jobs;
CREATE TRIGGER on_jobs_update_throttle
  BEFORE UPDATE ON jobs
  FOR EACH ROW EXECUTE FUNCTION jobs_edit_rate_limit();


-- ── 4. Verification ─────────────────────────────────────────────────────────
-- ./verify-security.sh  → #28 (needs FC_TEST_EMAIL + FC_TEST_EMAIL2, read-only)
--                         #29 is anon-only and creates nothing.
-- Section 2 has no client-reachable probe: video_jobs has no INSERT policy, so
-- the constraint is only exercisable through the proxy. Applying it is the
-- evidence.
