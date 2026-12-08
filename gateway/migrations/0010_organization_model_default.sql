-- An organization can override the platform default with exactly one model.
-- Normalize any legacy duplicate settings before enforcing the invariant.
UPDATE ai_organization_model_settings
SET is_default = 0
WHERE is_default = 1
  AND model_id != (
    SELECT candidate.model_id
    FROM ai_organization_model_settings AS candidate
    WHERE candidate.organization_id = ai_organization_model_settings.organization_id
      AND candidate.is_default = 1
    ORDER BY candidate.updated_at DESC, candidate.model_id ASC
    LIMIT 1
  );

CREATE UNIQUE INDEX ai_organization_model_one_default_idx
  ON ai_organization_model_settings(organization_id)
  WHERE is_default = 1;
