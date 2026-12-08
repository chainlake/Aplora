-- Migration number: 0008 	 2026-07-25T15:30:06.606Z

-- Projects table
CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX projects_org_idx ON projects(org_id, updated_at DESC);

-- Project members (v1: display-only; auth is still org-role based)
CREATE TABLE project_members (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  joined_at TEXT NOT NULL,
  PRIMARY KEY (project_id, user_id)
);

CREATE INDEX project_members_project_idx ON project_members(project_id);

-- Add project_id to existing tables (nullable for backward compat)
ALTER TABLE agent_threads ADD COLUMN project_id TEXT;
ALTER TABLE dashboards ADD COLUMN project_id TEXT;

CREATE INDEX agent_threads_project_idx ON agent_threads(org_id, project_id, updated_at DESC);
CREATE INDEX dashboards_project_idx ON dashboards(org_id, project_id, updated_at DESC);
