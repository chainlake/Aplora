-- Batch 5: draft revision counter for agent patch concurrency.
-- `patch_dashboard` takes a baseVersion (the dsl_rev the model's ops were
-- built against) and rejects when the draft moved underneath it, returning
-- the latest spec. Bumped on every draft write (editor save, rollback,
-- agent patch); publish does not touch the draft so it does not bump.
ALTER TABLE dashboards ADD COLUMN dsl_rev INTEGER NOT NULL DEFAULT 0;
