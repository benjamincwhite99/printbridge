-- FotosCraft — Migration 009: restore self-bid prevention on bids
--
-- Found while testing 008's bidding gate: a buyer can give themselves a maker
-- profile and bid on their own commission. Verified against production.
--
-- This was NOT a missing control, it was a lost one. migration-003 section 2
-- added it deliberately ("Self-bid prevention: job owner cannot bid on their
-- own job"). migration-004 section 3 then did:
--
--     DROP POLICY IF EXISTS "Auth insert" ON bids;
--     CREATE POLICY "Auth insert" ON bids FOR INSERT
--       WITH CHECK (auth.uid() = bidder_id);
--
-- Same policy name, weaker predicate, three sections after 003 wrote it. The
-- NOT EXISTS clause went with it and nothing noticed, because the only thing
-- that would have caught it is a test that tries to self-bid.
--
-- Same failure mode as 006b's "ORed stale policy" fix, mirrored: there, a
-- migration forgot to drop an old policy; here, one dropped a good one. Naming
-- every INSERT policy "Auth insert" is what makes both easy to do by accident.
--
-- Impact is marketplace integrity rather than data exposure: shill bids inflate
-- jobs.bids_count so a commission looks in demand, and a fake low bid anchors
-- the price real makers are bidding against. Open bids are the pricing edge
-- (see the note in 006a), which is exactly why the ones on display have to be
-- real.

DROP POLICY IF EXISTS "Auth insert" ON bids;
CREATE POLICY "Auth insert" ON bids
  FOR INSERT WITH CHECK (
    auth.uid() IS NOT NULL
    AND auth.uid() = bidder_id
    AND NOT EXISTS (
      SELECT 1 FROM jobs j WHERE j.id = job_id AND j.owner_id = auth.uid()
    )
  );
