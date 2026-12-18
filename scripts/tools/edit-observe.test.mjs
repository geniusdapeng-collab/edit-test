import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { observe, distribution } from "./edit-observe.mjs";

const hash = data => createHash("sha256").update(data).digest("hex");
const time = n => new Date(1700000000000+n).toISOString();
const strata = ["object","voiceover","speaker","multi","product","bilingual"];
function write(file,value) {
  const data = typeof value === "string" ? value : JSON.stringify(value);
  writeFileSync(file,data);
  return hash(data);
}
function temp(t) {
  const root = mkdtempSync(join(tmpdir(),"edit-observe-"));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  return root;
}
function fixture(root,arm="current",i=0,opts={}) {
  const studio = join(root,arm), workspaceId = "privateWorkspace", projectId = "privateProject"+i;
  const tenantId = "privateTenant", runId = "secretRun"+i;
  const archive = join(studio,"archive",workspaceId,projectId);
  const stage = join(archive,"stages","preproduction");
  const gateDir = join(studio,"workspaces",workspaceId,"gates",projectId,"attempt-1");
  mkdirSync(stage,{recursive:true}); mkdirSync(gateDir,{recursive:true});
  write(join(archive,"manifest.json"),{schemaVersion:"production-archive/v1",projectId,workspaceId,createdAt:time(0)});
  const start = {ts:time(100),kind:"stage.start",attempt:1,runId,stageId:"preproduction"};
  const timing = {gate:"G6_PROMPT",status:"passed",attempt:1,runId,ms:15,
    startedAt:time(arm==="current" ? 600 : 900),finishedAt:time(arm==="current" ? 615 : 915)};
  const done = {...start,ts:time(1000),kind:"stage.done"};
  const events = [start,{kind:"gate.timing",...timing},done];
  const receipt = {responseId:"secretReceipt"+i,modelId:"secretModel",inputTokens:19,outputTokens:4};
  const g1 = {gate:"G1_DOSSIER",status:"passed",approved:true,receipts:[receipt],ms:70};
  const g6 = {gate:"G6_PROMPT",status:"passed",approved:true,ms:0};
  const ev = {tenantId,workspaceId,projectId,attempt:1,runId,gates:[g1,g6]};
  const output = {success:true,productionEvidence:ev,stageEvents:[timing]};
  const record = {arm,workspaceId,projectId,tenantId,caseId:"script"+i,stratum:strata[i%6],specHash:hash("s"+i),
    observedAt:time(5000),finishedAt:time(arm==="current" ? 3200 : 3500),status:"qualified",receiptSha256:hash("film"+i),
    ledger:{sha256:hash("ledger"+i),settledFen:300,heldFen:0,unresolved:0},hardViolations:0,
    falsePass:0,falseReject:0,recoverableRestarts:arm==="current" ? 0 : 1,...opts};
  const save = () => {
    write(join(stage,"attempt-1.output.json"),output);
    write(join(archive,"events.jsonl"),events.map(e=>JSON.stringify(e)).join("\n")+"\n");
  };
  save();
  return {studio,archive,stage,gateDir,output,ev,record,events,g1,g6,timing,start,done,save};
}
const cohort = projects => ({schemaVersion:"edit-observe/v1",windowMs:4000,projects});
const read = f => observe({current:f.studio}).current;

test("small samples show raw milliseconds, preserving zero and missing observations",()=>{
  assert.deepEqual(distribution([null,undefined,NaN,-1,0,3,1]),{count:3,unknown:4,rawMs:[0,1,3]});
  assert.deepEqual(distribution(Array.from({length:20},(_,i)=>20-i)),{count:20,unknown:0,p50Ms:10,p95Ms:19});
});
test("deduplicates gate events and proof copies, counts one project and suppresses private strings",t=>{
  const f = fixture(temp(t));
  f.events.push(f.done);
  f.g1.receipts.push({...f.g1.receipts[0]});
  f.output.modelCallOutcomes = [{operation:"review",dispatchOutcome:"unverified",usage:null,nativeCompleted:false},
    {operation:"repair",dispatchOutcome:"verified-complete",usage:{promptTokens:91,completionTokens:13},nativeCompleted:true}];
  f.save();
  const before = readFileSync(join(f.archive,"events.jsonl"));
  const p = read(f);
  assert.equal(p.projects,1); assert.equal(p.deliveryRate,null);
  assert.equal(p.byOutcome.unknown,1); assert.equal(p.preproduction.firstPass,1);
  assert.equal(p.stages.G6_PROMPT.passed,1); assert.deepEqual(p.stages.G6_PROMPT.successMs.rawMs,[15]);
  assert.deepEqual(p.timings.beforeG6.rawMs,[600]); assert.equal(p.usage.gateReceipts,1);
  assert.equal(p.usage.reusedReceipts,1); assert.equal(p.usage.gateInputTokens,19);
  assert.equal(p.usage.unverifiedModelRows,1); assert.equal(p.usage.modelUsageMissing,1);
  assert.equal(p.usage.modelCompletionTokens,13); assert.equal(p.issues.duplicateEvent,1);
  assert.doesNotMatch(JSON.stringify(p),/private|secret/);
  assert.deepEqual(readFileSync(join(f.archive,"events.jsonl")),before);
  assert.deepEqual(observe({current:f.archive}).current,p);
});
for (const flow of ["g3","g6"]) test(flow+" continuation preserves failed attempt, deduplicates inherited proof and binds quality by hash",t=>{
  const f = fixture(temp(t));
  const prior = {success:false,productionEvidence:{...f.ev,gates:[f.g1,{...f.g6,status:"blocked",approved:false}]}};
  const source = hash(JSON.stringify(prior));
  write(join(f.stage,"attempt-1.failed-"+source+".output.json"),prior);
  const dir = flow==="g3" ? join(f.gateDir,"g3-continuation",source) : join(f.gateDir,"g6-continuation");
  mkdirSync(join(dir,"prompt-quality"),{recursive:true});
  const link = {attempt:1,runId:f.ev.runId,sourceOutputSha256:source};
  f.output[flow==="g3" ? "insightContinuation" : "promptContinuation"] = link;
  write(join(dir,"claim.json"),{...f.ev,claimedAt:time(480),previousFailure:{outputSha256:source}});
  const path = join(dir,"prompt-quality","semantic-quality-report.json");
  const report = {reports:[{resumed:true,proofReuse:true}],shotOutcomes:[{status:"accepted",technicalRetry:1,contentRepairAttempts:2}]};
  const semanticReport = write(path,report);
  f.g6.promptQuality = {evidence:{sha256:{semanticReport}}};
  f.events.splice(1,0,{...f.done,kind:"stage.failed",ts:time(400),errorClass:"BUG"},
    {kind:"run.continued",ts:time(500),...link});
  Object.assign(f.done,{continued:true,expectedOutputSha256:source});
  f.save();
  const p = read(f);
  assert.equal(p.preproduction.firstPass,0); assert.equal(p.preproduction.continuedPass,1);
  assert.equal(p.preproduction.recoveredAttempts,1); assert.equal(p.preproduction.attempts,1);
  assert.equal(p.stages.G1_DOSSIER.inheritedProofs,1); assert.equal(p.firstProjectStop.G6_PROMPT,1);
  assert.equal(p.quality.reports,1); assert.equal(p.quality.contentRepairs,2); assert.equal(p.quality.proofReuse,1);
  assert.equal(p.stages.G6_PROMPT.failureMs.unknown,1);
  write(path,{...report,extra:true});
  assert.equal(read(f).issues.unboundQualityReport,1); assert.equal(read(f).quality.reports,0);
});
test("interrupted gate, missing output and malformed event stay in failure statistics",t=>{
  const f = fixture(temp(t));
  Object.assign(f.events[1],{status:"error",errorClass:"NETWORK"});
  Object.assign(f.done,{kind:"stage.interrupted",errorClass:"BUG"});
  f.save(); rmSync(join(f.stage,"attempt-1.output.json"));
  const path = join(f.archive,"events.jsonl");
  write(path,readFileSync(path,"utf8")+"{truncated\n");
  const p = read(f);
  assert.deepEqual(p.failureClasses,{NETWORK:1}); assert.equal(p.firstProjectStop.G6_PROMPT,1);
  assert.equal(p.issues.missingOutput,1); assert.equal(p.issues.malformedEvent,1);
  assert.deepEqual(p.timings.preproductionFailed.rawMs,[900]); assert.equal(p.preproduction.latestPassed,0);
});
test("a dangling claim is pending and carries no inferred approval",t=>{
  const f = fixture(temp(t));
  const source = hash("unknown"), dir = join(f.gateDir,"g3-continuation",source);
  mkdirSync(dir,{recursive:true});
  write(join(dir,"claim.json"),{...f.ev,previousFailure:{outputSha256:source},claimedAt:time(2000)});
  const p = read(f);
  assert.equal(p.preproduction.pending,1); assert.equal(p.issues.missingParentOutput,1);
  assert.equal(p.preproduction.latestPassed,0);
});
test("render tasks deduplicate by provider and task id, hold unresolved submissions apart from observed CNY",t=>{
  const f = fixture(temp(t));
  const submit = join(f.archive,"stages","renderSubmit"), poll = join(f.archive,"stages","renderPoll");
  mkdirSync(submit); mkdirSync(poll);
  const job = {taskId:"secretTask",jobId:"privateJob",provider:"privateVendor",estCny:40};
  write(join(submit,"attempt-1.output.json"),job); write(join(submit,"attempt-2.output.json"),job);
  write(join(submit,"attempt-3.output.json"),{...job,taskId:"pending"});
  write(join(submit,"attempt-4.output.json"),{...job,mock:true});
  write(join(poll,"attempt-1.output.json"),{...job,ingest:{ok:true},actualCny:2.4});
  const p = read(f);
  assert.equal(p.render.recordedCny,2.4); assert.equal(p.render.submitted,2); assert.equal(p.render.mock,1);
  assert.equal(p.render.unknown,1); assert.equal(p.render.ingested,1); assert.equal(p.render.costUnknown,1);
  assert.equal(p.render.duplicateSubmissions,1); assert.equal(p.costs.fenPerQualified,null);
});
test("ambiguous archives, cross-tenant rows, symlinks and conflicting terminal receipts fail closed",t=>{
  const root = temp(t), f = fixture(root);
  const wrong = {...f.record,tenantId:"other"};
  assert.throws(()=>observe({current:f.studio,cohort:cohort([wrong])}),/E_COHORT_ROW/);
  assert.throws(()=>observe({current:f.studio,cohort:cohort([f.record,f.record])}),/E_DUPLICATE_PROJECT/);
  f.events.push({...f.done,kind:"stage.failed"}); f.save();
  assert.throws(()=>read(f),/E_TERMINAL_CONFLICT/);
  f.events.pop(); f.ev.projectId = "other"; f.save();
  assert.throws(()=>read(f),/E_SCOPE/);
  f.ev.projectId = f.record.projectId; f.save();
  symlinkSync(root,join(f.gateDir,"prompt-quality"));
  assert.throws(()=>read(f),/E_SYMLINK/);
});
test("a CLI error never echoes the supplied path or file contents",t=>{
  const file = join(temp(t),"secretPath");
  const cli = fileURLToPath(new URL("./edit-observe.mjs",import.meta.url));
  const result = spawnSync(process.execPath,[cli,"--current",file],{encoding:"utf8"});
  assert.equal(result.status,1); assert.equal(result.stdout,""); assert.equal(result.stderr.trim(),"E_ROOT");
});
test("observation windows retain pending, failed, cancelled and denied rows, with held costs",t=>{
  const root = temp(t), records=[];
  for (const [i,status] of ["qualified","failed","pending","cancelled","budget_denied","qualified"].entries()) {
    const f = fixture(root,"current",i,{status});
    if (i===5) f.record.finishedAt = time(4100);
    if (i===1) f.record.ledger.heldFen=100;
    records.push(f.record);
  }
  const result = observe({current:join(root,"current"),cohort:cohort(records)}).current;
  assert.deepEqual(result.byOutcome,{qualified:1,failed:1,pending:2,cancelled:1,budget_denied:1,unknown:0});
  assert.equal(result.deliveryRate,1/6); assert.equal(result.costs.fenPerQualified,null);
  assert.equal(result.costs.heldFen,100); assert.equal(result.costs.settledFen,1800);
  records[0].ledger.heldFen=-1;
  assert.throws(()=>observe({current:join(root,"current"),cohort:cohort(records)}),/E_LEDGER/);
});
test("pairs use exact scripts, conditions, arm and a mature window; do not overstate small samples",t=>{
  const root=temp(t), current=join(root,"current"),baseline=join(root,"baseline");
  const rows=[];
  for (let i=0;i<3;i++) {
    rows.push(fixture(root,"current",i).record,fixture(root,"baseline",i).record);
  }
  rows[0].observedAt = time(3600);
  rows[2].specHash = hash("different");
  const result = observe({current,baseline,cohort:cohort(rows)});
  assert.equal(result.current.projects,3); assert.equal(result.comparison.pairs,1);
  assert.equal(result.comparison.reasons.differentSpec,1); assert.equal(result.comparison.reasons.incompleteWindow,1);
  assert.equal(result.comparison.comparisons.deliveryNotWorse,null);
});
test("a stratified 30-script fixture supports repeatable script-level intervals; one hard violation is disqualifying",t=>{
  const root=temp(t), current=join(root,"current"),baseline=join(root,"baseline");
  const rows=[];
  for (let i=0;i<30;i++) for (const arm of ["current","baseline"]) {
    const f = fixture(root,arm,i);
    const reviews = [1,2,3].map(id=>({reviewerId:"reader"+id,blinded:true,worstMs:100,reason:"private",
      action:4,physics:4,camera:4,continuity:4,soundRhythm:4,purpose:4}));
    f.record.reviews={raw:reviews,film:reviews};
    rows.push(f.record);
  }
  rows[0].hardViolations=1;
  const result = observe({current,baseline,cohort:cohort(rows)});
  assert.equal(result.comparison.pairs,30); assert.equal(result.comparison.complete,true);
  assert.equal(result.comparison.comparisons.beforeG6P95Reduced20,true);
  assert.equal(result.comparison.comparisons.noHardViolation,false);
  assert.equal(result.comparison.comparisons.qualityLowerBound,true);
  assert.equal(result.comparison.quality.raw.camera.lower95,0);
  assert.equal(result.comparison.comparisons.recoverableRestartsReduced30,true);
  assert.equal(result.current.costs.fenPerQualified,300);
  assert.doesNotMatch(JSON.stringify(result),/private|secret/);
});
