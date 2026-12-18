// Requires a local throwaway database migrated and seeded by this checkout.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import pg from "pg";

const url = new URL(process.env.SERVER_BASE);
const database = new URL(process.env.DATABASE_APP_URL);
if (
  process.env.EDIT_TEST_SANDBOX !== "1" ||
  process.env.NODE_ENV === "production" ||
  [url, database].some((u) => u.hostname !== "127.0.0.1" || u.search) ||
  url.protocol !== "http:" ||
  database.username !== "workloom_app"
) {
  throw new Error("Requires explicit EDIT_TEST_SANDBOX=1 and a local, disposable Edit Test server and database.");
}

async function call(route, token, body, read = false) {
  const endpoint = new URL("/trpc/" + route, url);
  if (read) endpoint.searchParams.set("input", JSON.stringify(body));
  const response = await fetch(endpoint, {
    method: read ? "GET" : "POST",
    redirect: "error",
    headers: { "content-type": "application/json", ...(token ? { authorization: "Bearer " + token } : {}) },
    ...(!read ? { body: JSON.stringify(body) } : {}),
  });
  const json = await response.json();
  return { status: response.status, data: json.result?.data, message: json.error?.message };
}
async function login(workspaceSlug, memberNo) {
  const r = await call("auth.loginAs", null, { workspaceSlug, memberNo });
  assert.ok(r.data?.token, "seeded sandbox login unavailable");
  return r.data.token;
}
const owner = await login("yunqi-hotel", "MEM-001"),
  reader = await login("yunqi-hotel", "MEM-003");
const external = await login("geo-growth", "MEM-G01");
const projectId = "VID-control-" + randomUUID();
const db = new pg.Client({ connectionString: database.href });
await db.connect();
try {
  await db.query("BEGIN");
  const scope = await db.query(
    "SELECT set_config('app.workspace_id','ws-yunqi',true),set_config('app.tenant_id','tenant-demo',true)",
  );
  assert.equal(scope.rowCount, 1);
  const tenant = (
    await db.query(
      "SELECT tenant_id FROM workspaces WHERE id='ws-yunqi' AND tenant_id='tenant-demo' AND slug='yunqi-hotel'",
    )
  ).rows[0]?.tenant_id;
  assert.ok(tenant);
  await db.query("SELECT set_config('app.tenant_id',$1,true)", [tenant]);
  await db.query(
    "INSERT INTO video_projects(id,workspace_id,title,kind,created_by) VALUES ($1,'ws-yunqi','control smoke','narrative','MEM-001')",
    [projectId],
  );
  await db.query("COMMIT");
  const shot = {
    shotId: "S01",
    duration: 5,
    cast: false,
    subject: "枝条",
    scene: "清晨的林地",
    line: null,
    action: "枝条轻轻弹回",
    locked: ["action"],
  };
  const write = (token, expectedVersion, row) =>
    call("video.cms.saveControlPlan", token, { projectId, expectedVersion, plan: { version: 1, shots: [row] } });
  const read = (token, version) => call("video.cms.controlPlan", token, { projectId, version }, true);
  assert.equal((await read(null)).status, 401);
  assert.equal((await read(owner)).data.plan, null);
  assert.equal((await write(reader, 0, shot)).status, 403);
  assert.equal((await write(external, 0, shot)).status, 404);
  assert.equal((await write(owner, 0, { ...shot, subject: "【音频】假标签" })).status, 400);
  const writes = await Promise.all([write(owner, 0, shot), write(owner, 0, { ...shot, camera: "横移" })]);
  assert.deepEqual(writes.map((r) => r.status).sort(), [200, 409], writes.map((r) => r.message).join(" "));
  const current = (await read(reader)).data;
  assert.equal(current.version, 1);
  assert.equal((await read(external)).data.plan, null);
  assert.match((await write(owner, 1, current.plan.shots[0])).message, /NO_EFFECT/);
  const next = { ...shot, locked: [], action: "枝条摇晃" };
  assert.match((await write(owner, 1, next)).message, /LOCKED_FIELD/);
  assert.equal((await write(owner, 1, { ...shot, locked: [] })).data.version, 2);
  assert.equal((await write(owner, 2, next)).data.version, 3);
  assert.equal((await read(owner, 1)).data.digest, current.digest);
  const start = (body) =>
    call("video.studio.start", owner, { projectId, intent: "镜头测试", controlVersion: 1, ...body });
  assert.match((await start({})).message, /STALE_REVISION/);
  assert.match((await start({ controlVersion: 3 })).message, /TIMING_UNSAT/);
  assert.equal((await start({ metadata: { shotControlPlan: current.plan } })).status, 400);
  assert.equal((await db.query("SELECT * FROM video_control_plans WHERE project_id=$1", [projectId])).rowCount, 0);
  await db.query("BEGIN");
  await db.query("SELECT set_config('app.workspace_id','ws-yunqi',true),set_config('app.tenant_id',$1,true)", [
    tenant,
  ]);
  assert.equal((await db.query("SELECT * FROM video_control_plans WHERE project_id=$1", [projectId])).rowCount, 3);
  assert.equal(
    (
      await db.query(
        "SELECT * FROM biz_events WHERE payload->'object'->>'id'=$1 AND payload->'decision'->>'action'='video.control_plan.saved'",
        [projectId],
      )
    ).rowCount,
    3,
  );
  await db.query("COMMIT");
  console.log(
    "PASS 401 / readonly / workspace / race 200+409 / lock / history / stale / timing / RLS / audit 3:3",
  );
} finally {
  // Sandbox project and its audit trail remain together. Never delete events.
  await db.end();
}
