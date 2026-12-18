import type pg from "pg";
import { expect, it, vi } from "vitest";
import { approve, newVersion, systemAutoApprove } from "./render-scripts.js";
vi.mock("../workdata/gateway.js", () => ({ gatewayAppendOnClient: async () => ({eventId: "E-test"}) }));

const scope = {tenantId: "tenant", workspaceId: "workspace"};
function connection() {
  let current: Record<string, unknown> = {
    project_id:"P", shot_id:"S1", id:"D-v1", md:"原始正文", fields:{ action:"举杯" }, version:1,
    status:"draft", char_check:{withinSpec:true},
  };
  const sql: string[] = [];
  const pool = {connect: async () => ({
    query: async (statement: string, args: unknown[] = []) => {
      sql.push(statement);
      if (statement.includes("SELECT * FROM render_scripts")) return { rows:[current] };
      if (statement.includes("INSERT INTO render_scripts")) {
        current = {...current,id:args[0], version:args[5], md:args[7], fields:JSON.parse(String(args[8])),
          char_check:JSON.parse(String(args[9])) };
        return {rows:[current]};
      }
      if (!/BEGIN|set_config|pg_advisory_xact_lock|COMMIT|ROLLBACK/.test(statement)) throw Error("unexpected SQL");
      return {rows:[]};
    },
    release: vi.fn(),
  }) } as unknown as pg.Pool;
  return {pool,sql};
}
const edit = {md:"松开杯柄", diffSummary:"变更", by:"member", expectedVersion:1};

it("clears stale fields, ignores forged browser metadata, and prevents manual or automatic approval", async () => {
  const {pool,sql} = connection();
  const row = await newVersion(pool,pool,scope,"D",{...edit, charCheck:{requiresRecompile:false, charCount:100}});
  expect(row.fields).toEqual({});
  expect(row.char_check).toEqual({charCount:edit.md.length, measured:"markdown", requiresRecompile:true});
  await expect(approve(pool,pool,scope,"D",2,{by:edit.by})).rejects.toMatchObject({code:"RECOMPILE_REQUIRED"});
  await expect(systemAutoApprove(pool,pool,scope,"D",2,{decisionEventId:"ok",policyId:"p",policyVersion:"1",
    evidenceDigest:"a".repeat(64),checks:[]})).rejects.toMatchObject({code:"RECOMPILE_REQUIRED"});
  const next=await newVersion(pool,pool,scope,"D",{...edit,expectedVersion:2,fields:{action:"伪造"}});
  expect(next.char_check.requiresRecompile).toBe(true);
  expect(next.fields).toEqual({});
  expect(sql.some(s=>s.trimStart().startsWith("UPDATE "))).toBe(false);
});

it("serializes head comparison, rejects a stale revision and blank draft, and does not disturb the original", async () => {
  const {pool,sql} = connection();
  await expect(newVersion(pool,pool,scope,"D",{...edit,expectedVersion:2})).rejects.toMatchObject({code:"STALE_REVISION"});
  expect(sql.findIndex(s=>s.includes("pg_advisory_xact_lock"))).toBeGreaterThan(0);
  expect(sql.at(-1)).toBe("ROLLBACK");
  await expect(newVersion(pool,pool,scope,"D",{...edit,md:"  "})).rejects.toThrow("正文不能为空");
  expect(sql.some(s=>s.includes("INSERT INTO render_scripts"))).toBe(false);
  const row = await newVersion(pool,pool,scope,"D",{...edit,md:"原始正文"});
  expect(row.fields).toEqual({action:"举杯"});
  expect(row.char_check.requiresRecompile).toBe(false);
});
