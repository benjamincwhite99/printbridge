// PrintBridge DB layer — wraps Supabase; falls back to localStorage when unconfigured.

const _cfg = window.FC_CONFIG || {};
const _hasSupabase = !!(
  _cfg.supabaseUrl &&
  _cfg.supabaseKey &&
  typeof window.supabase !== "undefined"
);

let _client = null;
if (_hasSupabase) {
  _client = window.supabase.createClient(_cfg.supabaseUrl, _cfg.supabaseKey);
} else {
  console.warn("[PrintBridge] Supabase not configured — running in localStorage fallback mode.");
}

// Seed rows are a local-development convenience and must never reach a visitor.
// `config.js` failing to deploy is a real, previously-observed outage, and on a
// public marketplace that outage would render eight invented commissions with
// prices and bid counts rather than an error. Off the dev host, unconfigured
// means empty.
const _seedAllowed = ["localhost", "127.0.0.1", ""].includes(window.location.hostname);

// ── Seed jobs (fallback only — real data lives in Supabase) ──────────────────
const SEED_JOBS = [
  { id:"pb-001", title:"Custom desk figure from reference photo", description:"6 inch matte resin gift print. Cleanup required around hands, robe folds, and base stability. Reference photo provided.", status:"needs_cleanup", price_min:180, price_max:260, bids_count:3, timeline_days:7, materials:["Resin"], complexity:"complex", region:"North America", created_at:"2026-06-13T14:00:00Z", mesh_stats:"24.6k verts / 49.3k faces", printability:"Needs cleanup", large:true },
  { id:"pb-002", title:"Replacement bracket — nylon tough", description:"Two copies of a structural bracket. Orientation review for optimal layer strength along the load axis.", status:"ready_to_print", price_min:38, price_max:52, bids_count:1, timeline_days:3, materials:["Nylon","PETG"], complexity:"simple", region:"North America", created_at:"2026-06-14T09:20:00Z", mesh_stats:"3.2k verts / 6.4k faces", printability:"Watertight STL", large:false },
  { id:"pb-003", title:"Cosplay badge set — 5 pieces", description:"Five badge pieces with paint-ready surface and magnet slots. Multi-material: resin for detail, PLA for structural backing.", status:"needs_quote", price_min:null, price_max:null, bids_count:0, timeline_days:14, materials:["Resin","PLA"], complexity:"moderate", region:"North America", created_at:"2026-06-14T11:45:00Z", mesh_stats:null, printability:"Pending", large:false },
  { id:"pb-004", title:"Miniature terrain tiles — 24 hex pieces", description:"24 interlocking hex terrain tiles for tabletop gaming. 60mm diameter with varied elevation. No supports required.", status:"ready_to_print", price_min:95, price_max:130, bids_count:4, timeline_days:10, materials:["PLA"], complexity:"simple", region:"Europe", created_at:"2026-06-12T16:00:00Z", mesh_stats:"8.4k verts / 16.8k faces per tile", printability:"Watertight STL", large:false },
  { id:"pb-005", title:"Corporate award trophy — 8 inch", description:"Trophy with embossed logo on the front face. Needs base stability check and logo topology cleanup from the AI draft.", status:"needs_cleanup", price_min:75, price_max:120, bids_count:2, timeline_days:5, materials:["Resin","PLA"], complexity:"moderate", region:"North America", created_at:"2026-06-13T10:30:00Z", mesh_stats:"18.1k verts / 36.2k faces", printability:"Non-manifold edges", large:false },
  { id:"pb-006", title:"Prototype enclosure — Raspberry Pi 4", description:"FDM enclosure with custom port cutouts and passive ventilation slots. Two-part snap-fit design.", status:"ready_to_print", price_min:28, price_max:42, bids_count:2, timeline_days:4, materials:["PETG"], complexity:"simple", region:"North America", created_at:"2026-06-14T13:15:00Z", mesh_stats:"5.8k verts / 11.6k faces", printability:"Watertight STL", large:false },
  { id:"pb-007", title:"Jewelry mold set — 4 ring designs", description:"Four ring designs for lost-wax casting. 18mm inner diameter. Surface must be smooth enough for direct burnout casting.", status:"needs_quote", price_min:null, price_max:null, bids_count:1, timeline_days:7, materials:["Resin"], complexity:"complex", region:"Europe", created_at:"2026-06-13T08:00:00Z", mesh_stats:null, printability:"Pending review", large:false },
  { id:"pb-008", title:"Architectural model — building facade 1:100", description:"1:100 scale 6-story residential facade. Support-free orientation review needed. Two colour variants required.", status:"routing", price_min:220, price_max:380, bids_count:5, timeline_days:12, materials:["PLA","PETG"], complexity:"complex", region:"North America", created_at:"2026-06-11T14:30:00Z", mesh_stats:"62.4k verts / 124.8k faces", printability:"Watertight STL", large:false },
];

// ── Local helpers (fallback) ─────────────────────────────────────────────────

function _localJobs() {
  try { return JSON.parse(localStorage.getItem("pb_jobs") || "[]"); } catch { return []; }
}

function _localSaveJobs(jobs) {
  try { localStorage.setItem("pb_jobs", JSON.stringify(jobs)); } catch {}
}

function _localProfile() {
  try { return JSON.parse(localStorage.getItem("pb_maker") || "null"); } catch { return null; }
}

function _localSaveProfile(p) {
  try { localStorage.setItem("pb_maker", JSON.stringify(p)); } catch {}
}

function _applyFilters(jobs, { status, material, sort } = {}) {
  let list = [...jobs];
  if (status && status !== "all")   list = list.filter((j) => j.status === status);
  if (material && material !== "all") list = list.filter((j) => j.materials && j.materials.includes(material));
  if (sort === "price_asc")    list.sort((a, b) => (a.price_min || 9999) - (b.price_min || 9999));
  else if (sort === "bids_desc") list.sort((a, b) => (b.bids_count || b.bids || 0) - (a.bids_count || a.bids || 0));
  else list.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
  return list;
}

// Not exported. Nothing outside this file may reach seed rows: the global was
// how marketplace.js came to render eight fabricated commissions on any error.

// Re-label a body as application/octet-stream for the two Storage uploads below.
//
// The `contentType` option on `storage.upload()` does NOT do what its name
// suggests when the body is a Blob or a File. supabase-js 2.111 wraps such a
// body in a FormData and appends it (`a.append("", n)`), so the multipart part
// — and therefore the MIME the Storage API validates — is the Blob's own
// `.type`. `contentType` is only consulted for non-Blob bodies. That pin has
// never actually applied to an upload from the file picker.
//
// Nothing was exposed by that, because migration 018 pinned the job-files
// bucket's allowed_mime_types to exactly {application/octet-stream} and the
// server is the half that enforces. But it does mean the bucket refuses any
// file the browser recognises, and a .mov is one: Chrome types it
// video/quicktime, Storage answers "mime type video/quicktime is not
// supported", and uploadVideoInput returns null — which the create page shows
// as "could not upload your video". It went unnoticed because .stl/.glb/.obj
// have no MIME the browser knows, so those arrive as octet-stream by default
// and pass.
//
// `slice` with a type argument re-labels the same bytes without copying them,
// which matters when the body is a phone video. Now both halves agree.
const asOctetStream = (file) =>
  typeof Blob !== "undefined" && file instanceof Blob
    ? file.slice(0, file.size, "application/octet-stream")
    : file;

// ── Maker subscriptions (Phase 5 of the monetization change) ─────────────────
//
// Whether a maker_subscriptions row currently confers bidding rights.
//
// DISPLAY ONLY, and that is not a hedge — this function decides what
// makers.js and dashboard.js draw and nothing else. The actual gate is the
// `bids_require_subscription` trigger (migration 20260812010000), which calls
// has_active_maker_sub() itself, server-side, on every insert into `bids`,
// and does not read this function or anything else running in the browser.
// A maker who is refused bids past this check anyway — because the client is
// out of date, because a webhook update hasn't reached this tab yet, or
// because the answer here is simply wrong — gets rejected by Postgres with
// `a maker subscription is required to bid` (P0001, HINT points back at
// makers.html#plans). That rejection is the real wall; this is a sign
// pointing at it before the round trip.
//
// Mirrors has_active_maker_sub() (migration 20260812000000 §2) exactly,
// including its two judgement calls, so this sign says the same thing the
// wall does:
//   * 'past_due' counts. A bid costs nothing, and a failed renewal already
//     stops the credit allowance grant (grant_subscription_credits runs off
//     invoice.paid, which a past_due account isn't generating), so excluding
//     it here would hide a maker's own bid button while Stripe is simply
//     mid-retry on their card.
//   * current_period_end === null passes rather than expiring. That is the
//     shape of a grandfathered plan = 'legacy' row (no billing period,
//     status = 'active') and must not be treated as lapsed.
// If has_active_maker_sub()'s status list ever changes, change this one to
// match — the two are not allowed to drift apart.
function isActiveMakerSub(sub) {
  if (!sub) return false;
  if (!["active", "trialing", "past_due"].includes(sub.status)) return false;
  if (sub.current_period_end && new Date(sub.current_period_end).getTime() <= Date.now()) return false;
  return true;
}

// ── Public API ───────────────────────────────────────────────────────────────

const db = {
  isCloud: _hasSupabase,

  async getJobs({ status, material, sort } = {}) {
    if (!_client) {
      if (!_seedAllowed) return { data: null, error: new Error("Supabase not configured") };
      const all = [..._localJobs(), ...SEED_JOBS.filter((s) => !_localJobs().find((j) => j.id === s.id))];
      return { data: _applyFilters(all, { status, material, sort }), error: null };
    }
    // public_jobs (migration-006) is the browse-safe projection of `jobs` —
    // no file_url, no owner_id. The base table is no longer world-readable,
    // so the logged-out marketplace grid has to come from the view.
    let query = _client.from("public_jobs").select("*");
    if (status && status !== "all")     query = query.eq("status", status);
    if (material && material !== "all") query = query.contains("materials", [material]);
    if (sort === "price_asc")           query = query.order("price_min", { ascending: true, nullsFirst: false });
    else if (sort === "bids_desc")      query = query.order("bids_count", { ascending: false });
    else                                query = query.order("created_at", { ascending: false });
    const result = await query;
    // A failed query returns NO rows, never seed rows. This used to fall back to
    // SEED_JOBS merged with localStorage, which meant any outage showed visitors
    // a busy marketplace of eight commissions that do not exist — and a maker
    // could subscribe to bid on them. Callers must branch on `error` first;
    // `makers.js` and `marketplace.js` both do.
    if (result.error) {
      console.error("[db] getJobs failed:", result.error.message);
      return { data: null, error: result.error };
    }
    return result;
  },

  async insertJob(job) {
    if (!_client) {
      const jobs = _localJobs();
      jobs.unshift(job);
      _localSaveJobs(jobs);
      return { data: job, error: null };
    }
    const row = { ...job, bids_count: job.bids || job.bids_count || 0 };
    delete row.bids;
    // Always stamp owner_id from the live session — catches cases where it wasn't set upstream
    if (!row.owner_id) {
      const { data: { user } } = await _client.auth.getUser();
      if (user) row.owner_id = user.id;
    }
    const result = await _client.from("jobs").insert(row).select().single();
    if (result.error) console.warn("[db] insertJob:", result.error.message);
    return result;
  },

  async getBids(jobId) {
    if (!_client) return { data: [], error: null };
    const result = await _client.from("bids").select("*").eq("job_id", jobId).order("created_at", { ascending: false });
    if (result.error) console.warn("[db] getBids:", result.error.message);
    return result;
  },

  async insertBid(bid) {
    if (!_client) {
      // localStorage fallback: increment bids_count on matching local job
      const jobs = _localJobs();
      const idx = jobs.findIndex((j) => j.id === bid.job_id);
      if (idx >= 0) { jobs[idx].bids_count = (jobs[idx].bids_count || jobs[idx].bids || 0) + 1; _localSaveJobs(jobs); }
      return { data: bid, error: null };
    }
    const result = await _client.from("bids").insert(bid).select().single();
    if (result.error) console.warn("[db] insertBid:", result.error.message);
    return result;
  },

  async getMakerProfile(userId) {
    if (!userId) return { data: _localProfile(), error: null };
    if (!_client) return { data: _localProfile(), error: null };
    const result = await _client.from("maker_profiles").select("*").eq("id", userId).maybeSingle();
    if (result.error) console.warn("[db] getMakerProfile:", result.error.message);
    return result;
  },

  async upsertMakerProfile(profile) {
    if (!_client) {
      _localSaveProfile(profile);
      return { data: profile, error: null };
    }
    const result = await _client.from("maker_profiles").upsert(profile, { onConflict: "id" }).select().single();
    if (result.error) console.warn("[db] upsertMakerProfile:", result.error.message);
    else _localSaveProfile(profile); // keep local in sync
    return result;
  },

  // Shipping destinations for a set of jobs, keyed by job_id.
  //
  // Migration 024's two SELECT policies decide who gets a row: the job's owner,
  // and the hired maker once the job is paid and in a post-payment status.
  // Everyone else — including someone who merely bid — matches no policy and
  // gets nothing back. AN EMPTY RESULT IS SUCCESS, NOT AN ERROR: the same
  // reasoning as the `files` read in getBidsByBidder below, and the reason
  // callers must render "no address yet" rather than an error state.
  //
  // Digital (specialty 'model') commissions never get a row at all, because
  // create-checkout-session never asks for an address.
  async getShipments(jobIds) {
    if (!_client || !jobIds?.length) return new Map();
    const { data, error } = await _client
      .from("job_shipments")
      .select("*")
      .in("job_id", jobIds);
    if (error) {
      console.warn("[db] getShipments:", error.message);
      return new Map();
    }
    return new Map((data || []).map((s) => [s.job_id, s]));
  },

  // Just the ids, for callers that only need "is this mine?". getMyJobs pulls a
  // bids join and a follow-up shipments query, which is the wrong weight for the
  // marketplace's own-commission check on every browse.
  async getMyJobIds(userId) {
    if (!_client || !userId) return { data: [], error: null };
    const result = await _client.from("jobs").select("id").eq("owner_id", userId);
    if (result.error) console.warn("[db] getMyJobIds:", result.error.message);
    return result;
  },

  async getMyJobs(userId) {
    if (!_client || !userId) return { data: [], error: null };
    const result = await _client
      .from("jobs")
      .select("*, bids!bids_job_id_fkey(*)")
      .eq("owner_id", userId)
      .order("created_at", { ascending: false });
    if (result.error) {
      console.warn("[db] getMyJobs:", result.error.message);
      return result;
    }

    // Only jobs that can actually have a shipment row. stripe-webhook creates
    // the row and moves the job to `in_progress` in the same invocation, so a
    // job in any earlier status provably has none — and dashboard.js already
    // discards a shipment on a pre-payment status when it renders (it gates the
    // block on the same status list). Asking for them anyway meant one
    // guaranteed-empty round trip, serialised inside this function, for every
    // buyer with no paid commission.
    //
    // This NARROWS an already-scoped read: the `.in()` list gets shorter and
    // nothing else changes. The RLS policies on job_shipments are still what
    // decides who gets a row — see getShipments above.
    //
    // Must stay in step with HIRED_STATUSES in dashboard.js. Post-payment is a
    // closed set: stripe-webhook writes `in_progress`, mark-shipped writes
    // `shipped`, and updateJobStatus below accepts only `delivered`/`complete`.
    //
    // `db.` rather than `this.` — these are called as bare references in
    // places, and a destructured method would lose the receiver.
    const HIRED = ["in_progress", "shipped", "delivered", "complete"];
    const shipments = await db.getShipments(
      (result.data || []).filter((j) => HIRED.includes(j.status)).map((j) => j.id)
    );
    for (const job of result.data || []) job.shipment = shipments.get(job.id) || null;
    return result;
  },

  // Three queries rather than one embed, and the reason is a security boundary.
  //
  // This used to be `jobs!bids_job_id_fkey(...)`, which reads the base table
  // through the "Bidder reads job bid on" RLS policy (006b). RLS gates ROWS, not
  // columns, so that policy handed the whole `jobs` row — owner_id, paid_at,
  // stripe_session_id, accepted_maker_id — to anyone who placed a single bid,
  // even though this function only ever asked for five columns. Naming columns
  // in the client is a request, not a restriction; the caller can always ask for
  // `*` by hand. Migration 016 drops that policy, so the summary has to come
  // from somewhere the column list IS enforced.
  //
  // public_jobs is exactly that: a fixed projection with no file_url and no ids
  // (006a), already granted to authenticated. file_url comes from a second,
  // narrower read of `jobs` that only the accepted maker's own policy can
  // satisfy — which is the only case the download button is shown in anyway.
  //
  // The `bid.jobs` shape is rebuilt verbatim so dashboard.js renders unchanged.
  async getBidsByBidder(userId) {
    if (!_client || !userId) return { data: [], error: null };
    const result = await _client
      .from("bids")
      .select("*")
      .eq("bidder_id", userId)
      .order("created_at", { ascending: false });
    if (result.error) {
      console.warn("[db] getBidsByBidder:", result.error.message);
      return result;
    }

    const jobIds = [...new Set((result.data || []).map((b) => b.job_id).filter(Boolean))];
    if (!jobIds.length) return result;

    const [summaries, files, shipments] = await Promise.all([
      _client.from("public_jobs").select("id, title, status, accepted_bid_id").in("id", jobIds),
      // Returns only the jobs this user is the owner or the hired maker of.
      // A plain bidder matches no SELECT policy here and simply gets no row,
      // which is the point — an empty result is success, not an error.
      //
      // The payout columns ride along on the same RLS grant: a losing bidder
      // cannot see whether someone else got paid, and the hired maker can see
      // their own money. Cheaper than a second round trip for two columns.
      _client.from("jobs").select("id, file_url, payout_status, payout_released_at").in("id", jobIds),
      // Same shape, same reasoning, one table over: migration 024's "Hired
      // maker reads shipment" is the only policy that can match here, so a
      // losing bidder asking for every job they ever bid on gets an empty list
      // rather than a stranger's home address.
      db.getShipments(jobIds),
    ]);
    if (summaries.error) console.warn("[db] getBidsByBidder summaries:", summaries.error.message);
    if (files.error) console.warn("[db] getBidsByBidder files:", files.error.message);

    const byId = new Map((summaries.data || []).map((j) => [j.id, { ...j }]));
    for (const f of files.data || []) {
      const entry = byId.get(f.id) || { id: f.id };
      entry.file_url = f.file_url;
      entry.payout_status = f.payout_status;
      entry.payout_released_at = f.payout_released_at;
      byId.set(f.id, entry);
    }
    for (const [jobId, shipment] of shipments) {
      const entry = byId.get(jobId) || { id: jobId };
      entry.shipment = shipment;
      byId.set(jobId, entry);
    }
    for (const bid of result.data || []) bid.jobs = byId.get(bid.job_id) || null;
    return result;
  },

  // Reserves the bid so a second tab can't accept a different one. It does
  // NOT hand the job over — status and accepted_maker_id are set by the
  // stripe-webhook only once payment actually clears. Setting them here meant
  // an abandoned checkout still hired the maker and unlocked the files.
  async acceptBid(jobId, bidId) {
    if (!_client) return { error: { message: "DB not configured" } };
    const result = await _client
      .from("jobs")
      .update({ accepted_bid_id: bidId })
      .eq("id", jobId)
      .is("accepted_bid_id", null)   // prevent double-accept if two tabs race
      .select()
      .single();
    if (result.error) console.warn("[db] acceptBid:", result.error.message);
    return result;
  },

  // `complete` is deliberately NOT accepted here any more. Under escrow
  // (migration 034) closing a commission releases the maker's money, so
  // migration 035 forbids every authenticated role from writing
  // status='complete' — only release-payout, under the service role, can. A
  // direct PATCH would now be rejected by the trigger with a message written
  // for a developer, so refuse it here where the message can be useful.
  async updateJobStatus(jobId, newStatus) {
    if (!_client) return { error: { message: "DB not configured" } };
    if (newStatus === "complete") {
      return { error: { message: "Use db.releasePayout() to close a commission." } };
    }
    if (newStatus !== "delivered") {
      return { error: { message: "Invalid status" } };
    }
    const result = await _client
      .from("jobs")
      .update({ status: newStatus, updated_at: new Date().toISOString() })
      .eq("id", jobId)
      .select()
      .single();
    if (result.error) console.warn("[db] updateJobStatus:", result.error.message);
    return result;
  },

  // Record carrier + tracking and move the job to `shipped`.
  //
  // Goes through the mark-shipped edge function rather than a direct write,
  // because the maker holds NO write privilege on job_shipments at all —
  // migration 024 gives that table SELECT policies and nothing else. The
  // function re-verifies the caller is the hired maker on a paid, in-progress
  // job and does the write under the service role. So unlike updateJobStatus
  // above, the validation here is purely for the user's benefit; the authority
  // is entirely server-side.
  async markShipped(jobId, carrier, trackingNumber) {
    if (!_client) return { error: { message: "DB not configured" } };
    const cfg = window.FC_CONFIG || window.PB_CONFIG || {};
    if (!cfg.supabaseUrl) return { error: { message: "Not configured" } };

    const carrierText = String(carrier ?? "").trim();
    const trackingText = String(trackingNumber ?? "").trim();
    if (!carrierText) return { error: { message: "Carrier is required" } };
    if (!trackingText) return { error: { message: "Tracking number is required" } };

    const session = await _client.auth.getSession();
    const token = session.data?.session?.access_token;
    if (!token) return { error: { message: "Not signed in — please reload and try again." } };

    try {
      const res = await fetch(`${cfg.supabaseUrl}/functions/v1/mark-shipped`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ jobId, carrier: carrierText, trackingNumber: trackingText }),
      });
      const payload = await res.json().catch(() => ({}));
      if (!res.ok) {
        console.warn("[db] markShipped:", payload.error || res.status);
        return { error: { message: payload.error || "Could not save tracking" } };
      }
      return { data: payload, error: null };
    } catch (err) {
      console.warn("[db] markShipped:", err);
      return { error: { message: "Network error — please try again." } };
    }
  },

  // The signed-in maker's Stripe connected-account mirror, or null.
  //
  // Read-only by construction: maker_payout_accounts has a SELECT policy for
  // your own row and no write policy at all (migration 034). Everything that
  // changes it goes through create-connect-onboarding or the account.updated
  // webhook. Never treat these booleans as authority — they are a copy of
  // Stripe's answer, and the bid gate asks the database, not this.
  async getPayoutAccount(userId) {
    if (!_client || !userId) return { data: null, error: null };
    const result = await _client
      .from("maker_payout_accounts")
      .select("stripe_account_id, charges_enabled, payouts_enabled, details_submitted, disabled_reason")
      .eq("user_id", userId)
      .maybeSingle();
    if (result.error) console.warn("[db] getPayoutAccount:", result.error.message);
    return result;
  },

  // Start (or resume, or return to) Stripe Connect onboarding.
  //
  // Returns a URL the caller must send the maker to. `country` is only read the
  // first time, when the connected account is created, and CANNOT be changed
  // afterwards — Stripe fixes an Express account's country at creation.
  async startPayoutSetup(country) {
    if (!_client) return { error: { message: "DB not configured" } };
    const cfg = window.FC_CONFIG || {};
    if (!cfg.supabaseUrl) return { error: { message: "Not configured" } };

    const session = await _client.auth.getSession();
    const token = session.data?.session?.access_token;
    if (!token) return { error: { message: "Not signed in — please reload and try again." } };

    try {
      const res = await fetch(`${cfg.supabaseUrl}/functions/v1/create-connect-onboarding`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify(country ? { country } : {}),
      });
      const payload = await res.json().catch(() => ({}));
      if (!res.ok) {
        console.warn("[db] startPayoutSetup:", payload.error || res.status);
        return { error: { message: payload.error || "Could not start payout setup" } };
      }
      return { data: payload, error: null };
    } catch (err) {
      console.warn("[db] startPayoutSetup:", err);
      return { error: { message: "Network error — please try again." } };
    }
  },

  // Close a commission and release escrow to the maker.
  //
  // This replaced a direct `status = 'complete'` PATCH. The button means "pay
  // the maker" now, not "tidy up my dashboard", which is why it goes through a
  // function that re-derives ownership and payment state server-side before it
  // moves any money.
  async releasePayout(jobId) {
    if (!_client) return { error: { message: "DB not configured" } };
    const cfg = window.FC_CONFIG || {};
    if (!cfg.supabaseUrl) return { error: { message: "Not configured" } };

    const session = await _client.auth.getSession();
    const token = session.data?.session?.access_token;
    if (!token) return { error: { message: "Not signed in — please reload and try again." } };

    try {
      const res = await fetch(`${cfg.supabaseUrl}/functions/v1/release-payout`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ jobId }),
      });
      const payload = await res.json().catch(() => ({}));
      if (!res.ok) {
        console.warn("[db] releasePayout:", payload.error || res.status);
        return { error: { message: payload.error || "Could not close the commission" } };
      }
      return { data: payload, error: null };
    } catch (err) {
      console.warn("[db] releasePayout:", err);
      return { error: { message: "Network error — please try again." } };
    }
  },

  // Returns the storage *path*, not a URL — the job-files bucket is private
  // as of migration-006. Call signedUrl() below to turn it into something
  // fetchable; Storage RLS decides whether the caller is allowed one.
  //
  // contentType is pinned rather than inherited: supabase-js sends a File's own
  // `.type`, which is browser-supplied, so an upload named model.svg came back
  // as image/svg+xml and RENDERED when the hired maker opened it — attacker
  // markup on the storage origin, delivered by the download button in
  // dashboard.js. Different origin from fotoscraft.com, so it cannot touch the
  // session; it is a credible phishing page served off our own infrastructure.
  // These are print files. Nothing here should ever render.
  async uploadJobFile(userId, jobId, file, filename) {
    if (!_client) return null;
    const path = `${userId}/${jobId}/${filename}`;
    const { error } = await _client.storage
      .from("job-files")
      .upload(path, asOctetStream(file), { upsert: true, contentType: "application/octet-stream" });
    if (error) { console.warn("[db] uploadJobFile:", error.message); return null; }
    return path;
  },

  // Duplicate an object that is already in the bucket, server-side.
  //
  // The alternative, and what routing used to do, is fetch the object into the
  // browser and upload it straight back. For a reconstruction STL that is
  // ~95 MiB down and ~95 MiB up — roughly 190 MiB on a button click, over a
  // home connection, with the whole file held in memory in between. Source and
  // destination are both in `job-files`, so Storage can do it without the bytes
  // ever leaving the server.
  //
  // Returns null rather than throwing so the caller can fall back to the copy
  // that does work everywhere.
  async copyJobFile(fromPath, userId, jobId, filename) {
    if (!_client || !fromPath || !userId) return null;
    const toPath = `${userId}/${jobId}/${filename}`;
    const { error } = await _client.storage.from("job-files").copy(fromPath, toPath);
    if (error) { console.warn("[db] copyJobFile:", error.message); return null; }
    return toPath;
  },

  // Mint a short-lived URL for a stored file. Accepts either a bare path or a
  // legacy full public URL from before the bucket was locked down.
  async signedUrl(pathOrUrl, expiresIn = 3600) {
    if (!_client || !pathOrUrl) return null;
    const marker = "/storage/v1/object/public/job-files/";
    const i = String(pathOrUrl).indexOf(marker);
    const path = i === -1 ? String(pathOrUrl) : decodeURIComponent(String(pathOrUrl).slice(i + marker.length));
    const { data, error } = await _client.storage.from("job-files").createSignedUrl(path, expiresIn);
    if (error) { console.warn("[db] signedUrl:", error.message); return null; }
    return data?.signedUrl ?? null;
  },

  // Put a walk-around video where the reconstruction worker can fetch it.
  //
  // The worker used to receive the bytes: browser -> Supabase Edge Function ->
  // tunnel, ~90 MiB streamed through a Deno function that is not built for it.
  // Now the browser uploads straight to Storage and the worker is handed a
  // signed URL, so the edge function only ever passes a few hundred bytes of
  // JSON.
  //
  // `video-input` as the second path segment, not a job id: Storage's
  // accepted-maker read policy matches on that segment against jobs.id, and a
  // raw customer video is not a job deliverable. Nothing a maker can hold
  // should resolve here. contentType is pinned for the same reason
  // uploadJobFile pins it — the bucket allows exactly one type, and nothing in
  // it should ever render.
  async uploadVideoInput(userId, file) {
    if (!_client || !userId || !file) return null;
    const stamp = (crypto.randomUUID?.() ?? String(Date.now())).replace(/-/g, "");
    const path = `${userId}/video-input/${stamp}`;
    const { error } = await _client.storage
      .from("job-files")
      .upload(path, asOctetStream(file), { upsert: false, contentType: "application/octet-stream" });
    if (error) { console.warn("[db] uploadVideoInput:", error.message); return null; }
    return path;
  },

  // How many reconstructions this account has paid for and not yet spent.
  // Returns 0 rather than null when there is no row: never having bought is
  // the same balance as having spent everything, and the caller should not
  // have to tell them apart.
  async getCreditBalance(userId) {
    if (!_client || !userId) return 0;
    const { data, error } = await _client
      .from("generation_credits")
      .select("balance")
      .eq("user_id", userId)
      .maybeSingle();
    if (error) { console.warn("[db] getCreditBalance:", error.message); return 0; }
    return data?.balance ?? 0;
  },

  // This maker's subscription row — plan, billing status, and the allowance
  // it grants. Modeled on getCreditBalance just above, including its failure
  // posture: a maker who has never subscribed has no row, which is the
  // ordinary case, not an error, so this warns and returns a safe `null`
  // rather than throwing. Callers should treat `null` the same as an
  // inactive subscription (see isActiveMakerSub above) — never as "unknown,
  // ask again", since select-own RLS guarantees this can only ever be the
  // signed-in user's own row or nothing.
  async getMakerSubscription(userId) {
    if (!_client || !userId) return null;
    const { data, error } = await _client
      .from("maker_subscriptions")
      .select("plan, status, current_period_end, cancel_at_period_end, monthly_credits")
      .eq("user_id", userId)
      .maybeSingle();
    if (error) { console.warn("[db] getMakerSubscription:", error.message); return null; }
    return data;
  },

  async getMyVideoJobs(userId) {
    if (!_client || !userId) return { data: [], error: null };
    const result = await _client
      .from("video_jobs")
      .select("*")
      .eq("user_id", userId)
      .order("created_at", { ascending: false });
    if (result.error) console.warn("[db] getMyVideoJobs:", result.error.message);
    return result;
  },

  async getVideoJob(jobId) {
    if (!_client || !jobId) return { data: null, error: null };
    const result = await _client.from("video_jobs").select("*").eq("id", jobId).maybeSingle();
    if (result.error) console.warn("[db] getVideoJob:", result.error.message);
    return result;
  },

  // Expose raw client for auth.js
  _client,
};

window.db = db;
