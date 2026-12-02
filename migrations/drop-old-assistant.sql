-- One-off: remove the retired voice assistant's tables from the `pa` database.
-- Back them up first (see docs/pa-ops.md). Run with:
--   npx wrangler d1 execute pa --remote --file=migrations/drop-old-assistant.sql
DROP TABLE IF EXISTS todos;
DROP TABLE IF EXISTS features;
DROP TABLE IF EXISTS projects;
