-- FotosCraft — Migration 004: RLS hardening
-- Run in the Supabase SQL Editor after migration-003.sql

-- ── 1. Jobs: enforce owner_id on insert ──────────────────────────────────────
DROP POLICY IF EXISTS "Auth insert" ON jobs;
CREATE POLICY "Auth insert" ON jobs FOR INSERT
  WITH CHECK (auth.uid() = owner_id);

-- ── 2. Jobs: let accepted maker mark as delivered ─────────────────────────────
DROP POLICY IF EXISTS "Maker mark delivered" ON jobs;
CREATE POLICY "Maker mark delivered" ON jobs FOR UPDATE
  USING  (auth.uid() = accepted_maker_id AND status = 'in_progress')
  WITH CHECK (status = 'delivered');

-- ── 3. Bids: enforce bidder_id on insert ─────────────────────────────────────
DROP POLICY IF EXISTS "Auth insert" ON bids;
CREATE POLICY "Auth insert" ON bids FOR INSERT
  WITH CHECK (auth.uid() = bidder_id);
