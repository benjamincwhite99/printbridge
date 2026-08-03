# Worker Contract

The seam between the website and whatever produces 3D models. Keeping it honest
is what has let the backend change three times without the site noticing.

**Current backend:** omegaworker-v05 on Modal, deployed from
`~/Documents/Codex/2026-06-12/omegaworker-v05/modal_web.py`.
Base URL `https://benjamincwhite99--omegaworker-v05-web.modal.run`.

**Superseded:** the `POST /generate` single-image TripoSR contract this file used
to document, and the ngrok tunnel to a local GPU box that replaced it. Neither is
deployed. `outputs/printbridge-local-worker/` and
`outputs/start-printbridge-worker.sh` are dead code kept only for reference.

## Who talks to whom

The browser never reaches the worker. It calls `video-worker-proxy`, which holds
the shared secret and is the only thing allowed to talk to the worker at all.
That is also why `site/_headers` needs no Modal origin in `connect-src`.

```
browser ──► Supabase Storage            (the video, uploaded directly)
browser ──► video-worker-proxy ──► Modal /api/*      (a signed URL, then a job)
pg_cron ──► video-job-poller   ──► Modal /api/jobs/… (status, then the files)
```

## Auth

Every route requires `X-Worker-Key`, compared against `WORKER_API_KEY` from the
Modal secret `omega-worker-key` using a constant-time digest compare. Missing or
wrong is `401` with no detail.

## Routes

### `POST /api/upload`

```json
{ "source_url": "https://…supabase.co/storage/v1/object/sign/job-files/…" }
```

`https://` only — `400` otherwise. Nothing is fetched here; the URL is validated
and echoed back, and the download happens inside the job.

```json
{ "upload_id": "<hex>", "input_path": "<the same url>" }
```

**This route no longer accepts bytes.** It used to take a multipart body, which
meant streaming ~90 MiB through a Deno edge function. The browser now uploads to
Storage itself (`db.uploadVideoInput`) and signs a 2-hour read URL.

### `POST /api/jobs`

```json
{ "input_path": "https://…", "run_id": "fc-<16-32 hex>", "tier": "print" }
```

`run_id` is optional but the proxy always sends one, because it debits the
customer's generation credit against that id *before* the job exists — a credit
keyed after the fact cannot be taken atomically with the start. The worker
accepts only `fc-` plus 16–32 hex characters (no separator, no dot, nothing that
can spell a parent directory) and `409`s if the id has been used.

```json
{ "id": "fc-…" }
```

### `GET /api/jobs/{id}`

```json
{ "status": "running" | "complete" | "failed",
  "pct": 0-100, "stage": "generate|rewrap|publish", "stage_label": "…",
  "score": 0-100, "badge": "Excellent|Good|Fair|Needs review|Rejected",
  "error": { "user_message": "…" } }
```

`404` if unknown. `pct` is interpolated against measured stage durations, not
reported by the pipeline — the bar moves at roughly life speed, which is what a
37-minute job needs; it is not a measurement.

**A quality rejection is reported as `failed`, deliberately.** The poller refunds
the credit on any terminal failure, and a mesh that fails the gate is exactly the
case that must refund. See `src/omegaworker/quality.py`.

### `GET /api/jobs/{id}/file/{path}`

`path` must be one of exactly three names, or `400`:

```text
preview/model.glb        ~200k triangles, for the browser viewer
exports/model.stl        2M triangles, the printable deliverable
preview/turntable.png    clay render
```

The same three are pinned in `video-worker-proxy`'s `WORKER_FILES` and in the
worker's `omegaworker/web_contract.py::WEB_FILES`. **Change one and you must
change all three**, or a deliverable becomes unreachable and the only symptom is
a `400`. Names, not paths: the worker resolves them through a `web-manifest.json`
it writes per run, because the CLI graph and the hosted graph lay runs out
differently.

Served as `application/octet-stream`, matching the single MIME type the
`job-files` bucket allows.

## Configuration

```bash
supabase secrets set \
  WORKER_BASE_URL=https://benjamincwhite99--omegaworker-v05-web.modal.run \
  WORKER_API_KEY=<the omega-worker-key secret's value>
```

## Swapping the backend

Nothing above mentions Modal, TRELLIS.2 or a GPU. That is the point: point
`WORKER_BASE_URL` at anything that answers these four routes and the site does
not change. The ngrok box and the Modal deployment have both been that thing.
