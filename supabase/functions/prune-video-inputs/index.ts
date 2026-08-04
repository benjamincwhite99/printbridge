// FotosCraft — Supabase Edge Function: delete customer video uploads once the
// worker no longer needs them. Invoked daily by pg_cron (see
// supabase/migrations/*_prune_video_inputs_cron.sql), never by a browser.
//
// Deploy:  supabase functions deploy prune-video-inputs --no-verify-jwt
// Secrets: reuses POLLER_SECRET (already set for video-job-poller)
//
// WHY THIS EXISTS
// The browser uploads the video to Storage and hands the worker a signed URL,
// so the bytes sit in `job-files` from then on and nothing ever removed them.
// At ~100 MB a phone video that fills the 1 GB free tier in about ten uploads,
// and a full bucket does not degrade — it fails every subsequent upload.
//
// WHY AGE AND NOT JOB STATE
// Two reasons. `video_jobs` has no column pointing at the input object, so
// "delete this job's video when it finishes" is not expressible today. And the
// upload happens BEFORE the credit is debited (app.js uploads, then `action:
// start` returns 402 when the balance is empty), so every paywalled attempt
// orphans a video with no job row to hang a deletion off. An age sweep catches
// both, and one mechanism beats two.
//
// WHY 24 HOURS
// A run takes ~30 min, the signed URL the worker fetches with expires at 2h,
// and video-job-poller declares a job stalled after 3h unreachable. 24h clears
// all three with room to spare, and nothing reads the object after the worker
// has pulled it — the Modal side keeps its own copy on the volume, pruned there
// by prune_runs.

import { createClient } from "npm:@supabase/supabase-js@2";

const BUCKET = "job-files";
const RETAIN_MS = 24 * 60 * 60 * 1000;
const PAGE = 100;

// The one directory this function is allowed to empty. Object keys in this
// bucket are `{userId}/video-input/{stamp}` for a raw customer video and
// `{userId}/{jobId}/{filename}` for a deliverable — the maker-read policy keys
// off that second segment, which is why a video is parked under a literal
// rather than under a job id.
const VIDEO_SEGMENT = "video-input";

// See video-job-poller for why this compares digests rather than strings.
async function secretMatches(supplied: string | null, expected: string): Promise<boolean> {
  if (!expected) return false;
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(supplied ?? "")),
    crypto.subtle.digest("SHA-256", enc.encode(expected)),
  ]);
  const x = new Uint8Array(a);
  const y = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

// The safety property, as a function, applied to every key immediately before
// it is handed to remove() — not to the prefix it was listed under.
//
// Models must survive. The listing walks `{userId}/video-input` prefixes and so
// should only ever produce video keys, but "should only ever" is what a
// deliverable would be deleted by. A key reaches remove() only if it has
// exactly three segments and the middle one is the literal `video-input`, so a
// deliverable (`{userId}/{jobId}/model.stl`) fails on the middle segment and a
// malformed or traversing key fails on the count. Enforced here, once, rather
// than trusted from the listing.
function isDeletableVideo(key: string): boolean {
  const parts = key.split("/");
  if (parts.length !== 3) return false;
  if (parts[1] !== VIDEO_SEGMENT) return false;
  return parts[0].length > 0 && parts[2].length > 0 && !parts.includes("..");
}

Deno.serve(async (req: Request) => {
  const SECRET = Deno.env.get("POLLER_SECRET") ?? "";
  if (!(await secretMatches(req.headers.get("x-poller-secret"), SECRET))) {
    return new Response("Unauthorized", { status: 401 });
  }

  // `?dry=1` reports what it would delete and deletes nothing. The first run
  // after a deploy should always be a dry run.
  const dryRun = new URL(req.url).searchParams.get("dry") === "1";

  const supa = createClient(
    Deno.env.get("SUPABASE_URL") ?? "",
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? ""
  );

  const cutoff = Date.now() - RETAIN_MS;
  const doomed: string[] = [];
  let scanned = 0;
  let bytes = 0;
  let kept = 0;

  // Top level of the bucket is one entry per user id.
  for (let offset = 0; ; offset += PAGE) {
    const { data: users, error } = await supa.storage
      .from(BUCKET)
      .list("", { limit: PAGE, offset });
    if (error) {
      console.error("[prune-video-inputs] listing users failed:", error.message);
      return new Response(JSON.stringify({ error: error.message }), {
        status: 500,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (!users || users.length === 0) break;

    for (const user of users) {
      const prefix = `${user.name}/${VIDEO_SEGMENT}`;
      for (let inner = 0; ; inner += PAGE) {
        const { data: files, error: listErr } = await supa.storage
          .from(BUCKET)
          .list(prefix, { limit: PAGE, offset: inner });
        if (listErr) {
          // One unreadable user must not abort the sweep for everyone else.
          console.error(`[prune-video-inputs] listing ${prefix} failed:`, listErr.message);
          break;
        }
        if (!files || files.length === 0) break;

        for (const f of files) {
          scanned++;
          const key = `${prefix}/${f.name}`;
          // created_at is when the video was uploaded; updated_at would be
          // moved by any later touch and is the wrong clock for retention.
          const created = Date.parse(f.created_at ?? f.updated_at ?? "");
          if (!Number.isFinite(created) || created > cutoff) { kept++; continue; }
          if (!isDeletableVideo(key)) {
            console.error(`[prune-video-inputs] refusing non-video key: ${key}`);
            kept++;
            continue;
          }
          doomed.push(key);
          bytes += (f.metadata?.size as number) ?? 0;
        }
        if (files.length < PAGE) break;
      }
    }
    if (users.length < PAGE) break;
  }

  let removed = 0;
  const failures: string[] = [];
  if (!dryRun) {
    for (let i = 0; i < doomed.length; i += PAGE) {
      const batch = doomed.slice(i, i + PAGE);
      const { data, error } = await supa.storage.from(BUCKET).remove(batch);
      if (error) {
        console.error("[prune-video-inputs] remove failed:", error.message);
        failures.push(error.message);
        continue;
      }
      // remove() answers with the rows it actually deleted. Under RLS with no
      // delete policy it returns an empty array and NO error — a silent
      // no-op — so the count is read from the response rather than assumed
      // from the absence of an error.
      removed += (data ?? []).length;
    }
    if (removed !== doomed.length) {
      console.error(
        `[prune-video-inputs] asked to delete ${doomed.length}, Storage confirmed ${removed}`
      );
    }
  }

  const summary = {
    dry_run: dryRun,
    scanned,
    kept_recent_or_protected: kept,
    eligible: doomed.length,
    removed,
    bytes_freed: dryRun ? 0 : bytes,
    retain_hours: RETAIN_MS / 3_600_000,
    failures,
  };
  console.log("[prune-video-inputs]", JSON.stringify(summary));
  return new Response(JSON.stringify(summary), {
    headers: { "Content-Type": "application/json" },
  });
});
