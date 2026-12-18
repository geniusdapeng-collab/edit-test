import { TRPCError } from "@trpc/server";
import { getAppPool, getGatewayPool, withWorkspace, type TenantScope } from "@workloom/db";
import { gatewayAppendOnClient } from "@workloom/base/workdata";
import { sha256Json } from "@hyperreality/video-studio";
import {
  controlImpact,
  controlLockIssues,
  resolveControls,
  shotControlPlanSchema,
  type ShotControlPlan,
} from "@hyperreality/video-studio/shot-controls";

interface PlanRow {
  version: number;
  plan: ShotControlPlan;
  plan_sha256: string;
  parent_sha256: string | null;
}
type Client = Parameters<Parameters<typeof withWorkspace>[2]>[1];

export function validControlPlan(raw: unknown): ShotControlPlan {
  const result = shotControlPlanSchema.safeParse(raw);
  if (!result.success || Buffer.byteLength(JSON.stringify(result.data)) > 512 * 1024) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: result.success
        ? "CONTROL_INPUT 超过 512 KiB"
        : "CONTROL_INPUT " + result.error.issues[0]?.path.join("."),
    });
  }
  const issue = resolveControls(result.data).issues[0];
  if (issue)
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: [issue.code, issue.shotId, issue.field, issue.message].join(" "),
    });
  return result.data;
}

async function readVersion(client: Client, scope: TenantScope, projectId: string, version?: number) {
  const { rows } = await client.query<PlanRow>(
    `SELECT version,plan,plan_sha256,parent_sha256 FROM video_control_plans
      WHERE tenant_id=$1 AND workspace_id=$2 AND project_id=$3 AND ($4::int IS NULL OR version=$4)
      ORDER BY version DESC LIMIT 1`,
    [scope.tenantId, scope.workspaceId, projectId, version ?? null],
  );
  const row = rows[0];
  if (!row) return { version: 0, plan: null, digest: null };
  const plan = validControlPlan(row.plan);
  if (sha256Json(plan) !== row.plan_sha256)
    throw new TRPCError({ code: "PRECONDITION_FAILED", message: "CONTROL_PROOF_MISMATCH" });
  return { version: row.version, plan, digest: row.plan_sha256 };
}

export function readControlPlan(scope: TenantScope, projectId: string, version?: number) {
  return withWorkspace(getAppPool(), scope, (_, client) => readVersion(client, scope, projectId, version));
}

export async function saveControlPlan(
  scope: TenantScope,
  member: string,
  input: {
    projectId: string;
    expectedVersion: number;
    plan: ShotControlPlan;
  },
) {
  const { projectId, expectedVersion } = input;
  const plan = validControlPlan(input.plan);
  const digest = sha256Json(plan);
  return withWorkspace(getGatewayPool(), scope, async (_, client) => {
    // Serialize first writes too, even when there is no prior revision yet.
    const own = await client.query(
      `SELECT p.id FROM video_projects p JOIN workspaces w ON w.id=p.workspace_id
        WHERE w.id=$1 AND p.id=$2 AND w.tenant_id=$3 AND p.kind IN ('marketing','narrative') FOR UPDATE OF p`,
      [scope.workspaceId, projectId, scope.tenantId],
    );
    if (!own.rowCount) throw new TRPCError({ code: "NOT_FOUND", message: "当前空间没有对应的营销或叙事项目" });
    const prev = await readVersion(client, scope, projectId);
    if (prev.version !== expectedVersion)
      throw new TRPCError({ code: "CONFLICT", message: "STALE_REVISION 当前已保存 v" + prev.version });
    const locked = prev.plan && controlLockIssues(prev.plan, plan)[0];
    if (locked)
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: [locked.code, locked.shotId, locked.field, locked.message].join(" "),
      });
    if (prev.digest === digest) throw new TRPCError({ code: "BAD_REQUEST", message: "NO_EFFECT 没有新修改" });
    const impact = prev.plan ? controlImpact(prev.plan, plan) : plan.shots.map((s) => s.shotId);
    const version = expectedVersion + 1;
    await client.query(
      `INSERT INTO video_control_plans(tenant_id, workspace_id, project_id, version, parent_sha256, plan_sha256, plan, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [scope.tenantId, scope.workspaceId, projectId, version, prev.digest, digest, plan, member],
    );
    const actor = { id: member, type: "human" as const };
    await gatewayAppendOnClient(
      client,
      { ...scope, actor },
      {
        who: actor,
        context: {
          tenant_id: scope.tenantId,
          workspace_id: scope.workspaceId,
          time: new Date().toISOString(),
          channel: "inapp",
        },
        object: { type: "video_project", id: projectId },
        decision: {
          action: "video.control_plan.saved",
          after: { version, parent: prev.digest, digest, impact },
          basis: ["保存逐镜创作草稿，不修改运行中任务和已签发的资格"],
        },
        rule_impact: [],
      },
    );
    return { version, plan, digest, impact };
  });
}
