-- Phase 5 (req-tidier). content_hash: SHA-256 of a requirement's or feature's
-- content (type, title, summary, detail without links), set by the Worker on
-- every write. A node is "dirty" when content_hash IS NOT tidied_hash.
-- Existing rows keep both NULL, so they count as tidied: only nodes created or
-- edited from now on are tidied (no backlog run).

ALTER TABLE nodes ADD COLUMN content_hash TEXT;
