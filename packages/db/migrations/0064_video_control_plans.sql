-- Append only. The draft has no path to the payment, approval, or asset tables.
CREATE TABLE video_control_plans (
  tenant_id text NOT NULL REFERENCES tenants(id),
  workspace_id text NOT NULL REFERENCES workspaces(id),
  project_id text NOT NULL REFERENCES video_projects(id),
  version integer NOT NULL CHECK (version > 0),
  parent_sha256 text,
  plan_sha256 text NOT NULL CHECK (plan_sha256 ~ '^[0-9a-f]{64}$'),
  plan jsonb NOT NULL CHECK (jsonb_typeof(plan) = 'object'),
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, workspace_id, project_id, version),
  CHECK ((version=1 AND parent_sha256 IS NULL)
      OR (version>1 AND parent_sha256 IS NOT NULL AND parent_sha256 ~ '^[0-9a-f]{64}$'))
);
ALTER TABLE video_control_plans ENABLE ROW LEVEL SECURITY;
CREATE POLICY video_control_scope ON video_control_plans USING (
  tenant_id = current_setting('app.tenant_id',true)
  AND workspace_id = current_setting('app.workspace_id',true)
  AND EXISTS (SELECT 1 FROM video_projects p JOIN workspaces w ON p.workspace_id=w.id
    WHERE p.id=video_control_plans.project_id AND w.id=video_control_plans.workspace_id
      AND w.tenant_id=video_control_plans.tenant_id)
);
GRANT SELECT ON video_control_plans TO workloom_app;
GRANT SELECT, INSERT ON video_control_plans TO workloom_gateway;
