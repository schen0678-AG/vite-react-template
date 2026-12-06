-- FEA-031: tags on projects, requirements and features.
-- The source of truth is the `tags:` list in detail_yaml; this column is a
-- copy written on every create/update so tag filters and inheritance are
-- cheap. Existing rows have no tags, so the default needs no backfill.
ALTER TABLE nodes ADD COLUMN tags TEXT NOT NULL DEFAULT '[]';
