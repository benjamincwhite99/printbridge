-- Migration 018 — job-files: refuse anything that could render.
--
-- The ninth audit (site/, 2026-07-28) found uploads inheriting a content-type
-- from whoever supplied the bytes:
--   * site/db.js sent the browser's File.type, so an upload named model.svg was
--     stored as image/svg+xml and RENDERED when the hired maker hit the
--     download button — attacker markup on the storage origin. Different origin
--     from fotoscraft.com, so it cannot reach the session; it is a phishing page
--     served off our own infrastructure.
--   * video-job-poller sent the worker's response header, same shape, except the
--     remote box picks the type instead of the buyer's browser.
--
-- Both now pin application/octet-stream. Those are client and edge-function
-- code though, and a hand-rolled PostgREST/Storage call skips both. This is the
-- half that cannot be skipped: the Storage API enforces allowed_mime_types on
-- every upload, service_role included.
--
-- ONE entry, deliberately. Every writer to this bucket now sends exactly
-- application/octet-stream:
--   * site/db.js uploadJobFile          — pinned
--   * video-job-poller uploadWorkerFile — pinned
--   * stripe-webhook                    — only mints signed URLs, never uploads
-- Widening this list is only correct if a writer legitimately needs another
-- type, and then it still must never include a renderable one (text/html,
-- image/svg+xml, application/xhtml+xml, text/xml). The bucket holds GLB, STL,
-- OBJ and 3MF. None of them render in a browser and none of them need to.
--
-- ORDERING: deploy the poller BEFORE applying this. A reconstruction that
-- finishes in between, whose worker answers with anything else, would have its
-- upload rejected and lose the file.

update storage.buckets
   set allowed_mime_types = array['application/octet-stream']
 where id = 'job-files';

-- Fail loudly rather than leaving the bucket unrestricted if the row is missing
-- or the id ever changes — a migration that quietly matched nothing would look
-- exactly like a migration that worked.
do $$
declare
  types text[];
begin
  select allowed_mime_types into types from storage.buckets where id = 'job-files';
  if types is null then
    raise exception 'job-files bucket not found, or allowed_mime_types did not stick';
  end if;
  if types <> array['application/octet-stream'] then
    raise exception 'job-files allowed_mime_types is %, expected {application/octet-stream}', types;
  end if;
end $$;
