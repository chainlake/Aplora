-- Model view Phase 1: first-class relationships between semantic models.
--
-- A relationship is a *derived* resource: its visibility and mutation rights
-- come from its two endpoint models (both must be viewable; both must be
-- mutable for writes). No resource_permissions row is created here.
--
-- Columns are stored as JSON arrays of dimension names (the logical names in
-- semantic_models.dimensions_json), not physical SQL columns. The SLayer
-- converter maps them to the target document's Column.name values.
--
-- `name` is always non-empty: the API auto-generates
-- `<source>_<target>` (with a numeric suffix on collision) so parallel edges
-- can be addressed by name in SLayer dotted paths.
--
-- No FK constraints: D1/Postgres application-level validation follows the
-- existing semantic_models -> data_connections pattern.

CREATE TABLE semantic_model_relationships (
  id                     TEXT PRIMARY KEY,
  org_id                 TEXT NOT NULL,
  source_model_id        TEXT NOT NULL,
  target_model_id        TEXT NOT NULL,
  source_columns_json    TEXT NOT NULL DEFAULT '[]',
  target_columns_json    TEXT NOT NULL DEFAULT '[]',
  cardinality            TEXT NOT NULL CHECK (cardinality IN (
                           'one_to_one', 'one_to_many', 'many_to_one', 'many_to_many')),
  cross_filter_direction TEXT NOT NULL DEFAULT 'single'
                           CHECK (cross_filter_direction IN ('single', 'both')),
  join_type              TEXT NOT NULL DEFAULT 'left'
                           CHECK (join_type IN ('left', 'inner')),
  is_active              INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  name                   TEXT NOT NULL,
  description            TEXT,
  source                 TEXT NOT NULL DEFAULT 'ai_agent'
                           CHECK (source IN ('ai_agent', 'manual')),
  created_by             TEXT NOT NULL,
  created_at             TEXT NOT NULL,
  updated_at             TEXT NOT NULL
);

CREATE INDEX semantic_model_relationships_org_idx
  ON semantic_model_relationships (org_id, updated_at DESC);
CREATE INDEX semantic_model_relationships_source_idx
  ON semantic_model_relationships (org_id, source_model_id);
CREATE INDEX semantic_model_relationships_target_idx
  ON semantic_model_relationships (org_id, target_model_id);
CREATE UNIQUE INDEX semantic_model_relationships_name_uniq
  ON semantic_model_relationships (org_id, source_model_id, name);
