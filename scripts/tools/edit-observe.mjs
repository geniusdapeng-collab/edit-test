#!/usr/bin/env node
/**
 * Offline production-archive/v1 observations. No authorization, billing, approval,
 * or repair side effects. Only emit allowlisted categories and numeric aggregates.
 */
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const gates = ["G1_DOSSIER","G2_THEME","G3_INSIGHT","G4_PRD","G5_PORTRAIT","G6_PROMPT","G7_FINAL"];
const statuses = ["qualified","failed","pending","cancelled","budget_denied","unknown"];
const strata = ["object","voiceover","speaker","multi","product","bilingual"];
const dimensions = ["action","physics","camera","continuity","soundRhythm","purpose"];
const stopKinds = ["BUG","GATE_REJECTED","BUDGET","TIMEOUT","RATE_LIMIT","NETWORK","CANCELLED","PERMISSION",
  "not-dispatched","provider-refused","fusion-invalid","unverified","failed","blocked","error","rejected"];
const digest = data => createHash("sha256").update(data).digest("hex");
const sha = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const array = value => Array.isArray(value) ? value : [];
const row = value => !!value && typeof value === "object" && !Array.isArray(value);
const label = value => typeof value === "string" && value.trim().length > 0;
const integer = n => Number.isSafeInteger(n) && n >= 0;
const positive = n => integer(n) && n > 0;
const amount = n => Number.isFinite(n) && n >= 0;
const date = t => typeof t === "string" && /T.*(?:Z|[+-]\d\d:\d\d)$/.test(t) && Number.isFinite(Date.parse(t)) ? Date.parse(t) : null;
const safe = (value, choices) => choices.includes(value) ? value : "unknown";
const add = (obj, key, n=1) => { obj[key] = (obj[key] ?? 0) + n; };
const sum = values => values.reduce((total,n) => total+n,0);
const mean = values => values.length ? sum(values)/values.length : null;
const rate = (n,total) => total ? n/total : null;
const keyed = (keys, fn) => Object.fromEntries(keys.map(key => [key,fn(key)]));
const valid = (ok, code) => { if (!ok) throw new Error(code); };
const scope = p => JSON.stringify([p.workspaceId,p.projectId]);
const taskKey = p => JSON.stringify([p.provider,p.taskId]);
const timestampDelta = (start,end) => amount(start) && amount(end) && end>=start ? end-start : null;
const gateOf = gate => safe(gate,gates);
const zero = () => 0;
const MAX_BYTES = 32 * 1024 * 1024;
export function distribution(values) {
  const sorted = values.filter(amount).sort((a,b) => a-b);
  const count = sorted.length, unknown = values.length - count;
  const quantile = f => sorted[Math.ceil(count * f)-1];
  return count < 20 ? {count, unknown, rawMs:sorted} : {count,unknown,p50Ms:quantile(0.5),p95Ms:quantile(0.95)};
}

function stat(path) {
  try {
    const result = lstatSync(path);
    valid(!result.isSymbolicLink(),"E_SYMLINK");
    return result;
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
}

function entries(path) {
  if (!stat(path)) return [];
  return readdirSync(path).filter(name => !name.startsWith(".")).sort();
}

function read(path) {
  const s = stat(path);
  if (!s) return null;
  valid(s.isFile() && s.size <= MAX_BYTES, "E_FILE_LIMIT");
  return readFileSync(path);
}

function parse(data) {
  try { return JSON.parse(data.toString("utf8")); }
  catch { throw new Error("E_JSON"); }
}

function projectPaths(root) {
  const absolute = resolve(root);
  valid(stat(absolute)?.isDirectory(),"E_ROOT");
  if (stat(join(absolute,"manifest.json"))) {
    valid(basename(dirname(dirname(absolute))) === "archive","E_ARCHIVE_LAYOUT");
    return [absolute];
  }
  const archive = basename(absolute) === "archive" ? absolute : join(absolute,"archive");
  valid(stat(archive)?.isDirectory(),"E_ARCHIVE_LAYOUT");
  return entries(archive).flatMap(name => {
    const dir = join(archive,name);
    if (!stat(dir)?.isDirectory()) return [];
    return entries(dir).map(project => join(dir,project)).filter(path => stat(path)?.isDirectory());
  });
}

// Reject symlinks in every traversed component under the studio root.
// Never use untrusted path/ref strings from the archive or its gate output.
function local(root,...parts) {
  let path = root;
  for (const part of parts) {
    valid(typeof part === "string" && !["",".",".."].includes(part) && !part.includes("/"),"E_PATH");
    path = join(path,part);
    stat(path);
  }
  return path;
}

function loadProject(dir) {
  const workspaceId = basename(dirname(dir)), projectId = basename(dir);
  const root = dirname(dirname(dirname(dir)));
  const gateDir = (...parts) => local(root,"workspaces",workspaceId,"gates",projectId,...parts);
  const issues = {};
  const issue = (code,n=1) => add(issues,code,n);
  const meta = read(join(dir,"manifest.json"));
  const manifest = meta && parse(meta);
  if (!manifest) issue("missingManifest");
  else valid(manifest.schemaVersion === "production-archive/v1" && manifest.projectId === projectId &&
    manifest.workspaceId === workspaceId, "E_SCOPE");
  const bytes = read(join(dir,"events.jsonl"));
  if (!bytes) issue("missingEvents");
  const events = [], eventIds = new Map();
  for (const line of (bytes?.toString("utf8") ?? "").split("\n")) {
    if (!line.trim()) continue;
    let event;
    try { event = parse(line); }
    catch { issue("malformedEvent"); continue; }
    if (!row(event) || !label(event.kind)) { issue("malformedEvent"); continue; }
    valid((!event.projectId || event.projectId === projectId) && (!event.workspaceId || event.workspaceId === workspaceId),"E_SCOPE");
    const key = event.eventId || digest(line);
    if (eventIds.has(key)) {
      valid(eventIds.get(key) === digest(line),"E_EVENT_CONFLICT");
      issue("duplicateEvent"); continue;
    }
    eventIds.set(key,digest(line));
    events.push(event);
  }

  const trials = new Map();
  function trial(attempt, source="") {
    valid(positive(attempt) && (!source || sha(source)),"E_ATTEMPT");
    const key = attempt + "/" + source;
    if (!trials.has(key)) trials.set(key,{attempt,source,timing:[],heartbeats:[]});
    return trials.get(key);
  }
  const active = new Map();
  let tenantId;
  for (const e of events) {
    if (e.kind === "run.continued" && e.gate && !gates.includes(e.gate)) { issue("unknownContinuationGate"); }
    if (e.kind === "run.continued" || (e.kind === "stage.start" && e.stageId === "preproduction")) {
      if (e.kind === "run.continued" && !sha(e.sourceOutputSha256)) { issue("unlinkedContinuation"); continue; }
      const t = trial(e.attempt,e.kind === "run.continued" ? e.sourceOutputSha256 : "");
      if (t.start) issue("duplicateStart");
      t.start ??= e;
      active.set(e.attempt,t);
    } else if (["stage.done","stage.failed","stage.interrupted"].includes(e.kind) && e.stageId === "preproduction") {
      if (e.continued && !sha(e.expectedOutputSha256)) { issue("unlinkedTerminal"); continue; }
      const t = trial(e.attempt,e.continued ? e.expectedOutputSha256 : "");
      valid(!t.end || (t.end.kind === e.kind && t.end.outputSha256 === e.outputSha256),"E_TERMINAL_CONFLICT");
      t.end ??= e;
      active.delete(e.attempt);
    } else if (e.kind === "gate.timing" || (e.kind === "stage.heartbeat" && e.stageId === "preproduction" && e.gate)) {
      const t = active.get(e.attempt);
      if (!t) { issue("unlinkedTiming"); continue; }
      valid(!e.runId || !t.start.runId || e.runId === t.start.runId,"E_RUN");
      if (e.kind === "gate.timing") t.timing.push(e);
      else t.heartbeats.push(e);
    }
  }

  const stage = local(dir,"stages","preproduction");
  for (const name of entries(stage)) {
    const match = /^attempt-(\d+)(?:\.failed-([a-f0-9]{64}))?\.output\.json$/.exec(name);
    if (!match) continue;
    const data = read(join(stage,name)), hash = digest(data);
    valid(!match[2] || match[2] === hash,"E_ARCHIVE_DIGEST");
    const output = parse(data), ev = output.productionEvidence;
    const link = output.insightContinuation ?? output.promptContinuation;
    valid(!link || (sha(link.sourceOutputSha256) && link.attempt === +match[1]),"E_LINEAGE");
    const t = trial(+match[1],link?.sourceOutputSha256);
    if (row(ev)) {
      valid(ev.attempt === t.attempt && ev.workspaceId === workspaceId && ev.projectId === projectId &&
        label(ev.tenantId) && label(ev.runId) && (!tenantId || tenantId === ev.tenantId) &&
        (!t.start?.runId || ev.runId === t.start.runId) && (!link || link.runId === ev.runId),"E_SCOPE");
      tenantId = ev.tenantId;
    } else issue("missingProductionEvidence");
    valid((!t.hash || t.hash === hash) && (!t.end?.outputSha256 || t.end.outputSha256 === hash),"E_OUTPUT_CONFLICT");
    t.hash = hash;
    t.output = output;
    t.proofs = array(ev?.gates);
  }
  // Uncommitted claims must remain visible even without a terminal event.
  for (const attemptDir of entries(gateDir())) {
    const match = /^attempt-(\d+)$/.exec(attemptDir);
    if (!match) continue;
    for (const parts of [["g3-continuation"],["g6-continuation"],["g6-continuation","reviews"]]) {
      const where = gateDir(attemptDir,...parts);
      const firstG6 = parts.length === 1 && parts[0] === "g6-continuation";
      for (const child of firstG6 ? [null] : entries(where).filter(sha)) {
        const relative = child ? [...parts,child] : parts;
        const claimBytes = read(gateDir(attemptDir,...relative,"claim.json"));
        if (!claimBytes) continue;
        const claim = parse(claimBytes);
        const source = child ?? claim.previousFailure?.outputSha256;
        valid(sha(source),"E_CLAIM_SCOPE");
        const t = trial(+match[1],source);
        valid(claim.projectId === projectId && claim.workspaceId === workspaceId && claim.attempt === t.attempt &&
          (!tenantId || claim.tenantId === tenantId) && (!t.start?.runId || claim.runId === t.start.runId) &&
          !t.claim && claim.previousFailure?.outputSha256 === source,"E_CLAIM_SCOPE");
        t.claim = claim;
        t.claimParts = relative;
      }
    }
  }
  for (const t of trials.values()) {
    if (t.source && ![...trials.values()].some(prior => prior.attempt === t.attempt && prior.hash === t.source))
      issue("missingParentOutput");
    t.started = date(t.start?.ts) ?? date(t.claim?.claimedAt);
    t.finished = date(t.end?.finishedAt) ?? date(t.end?.ts);
    t.ms = timestampDelta(t.started,t.finished) ?? (amount(t.end?.durationMs) ? t.end.durationMs : null);
    const failed = ["stage.failed","stage.interrupted"].includes(t.end?.kind);
    t.status = failed ? "failed" : t.end?.kind === "stage.done" && t.output?.success === true &&
      t.output.degraded !== true && t.output.productionEvidence ? "passed" : t.end ? "unknown" : "pending";
    if (!t.output) issue("missingOutput");
    if (!t.end) issue("missingTerminal");
    if (!t.start) issue("missingStart");
    const embedded = array(t.output?.stageEvents);
    if (!t.timing.length) t.timing = embedded;
    else for (const event of embedded) {
      if (!t.timing.some(x => x.startedAt === event.startedAt && x.finishedAt === event.finishedAt && x.gate === event.gate &&
        x.status === event.status && x.ms === event.ms)) { issue("missingTimingEvent"); t.timing.push(event); }
    }
    for (const e of t.timing) {
      valid(e.attempt === t.attempt && label(e.runId) &&
        e.runId === (t.start?.runId ?? t.output?.productionEvidence?.runId),"E_TIMING_SCOPE");
    }
    t.proofs ??= [];
    const proof = t.proofs.find(g => g.gate === "G6_PROMPT");
    const reportSha = proof?.promptQuality?.evidence?.sha256?.semanticReport;
    const parts = t.claimParts ?? (t.output?.insightContinuation ? ["g3-continuation",t.source] :
      t.output?.promptContinuation ? ["g6-continuation","reviews",t.source] : []);
    const report = read(gateDir("attempt-"+t.attempt,...parts,"prompt-quality","semantic-quality-report.json"));
    if (report && reportSha && reportSha === digest(report)) {
      t.report = parse(report);
      t.reportSha = reportSha;
    } else if (report) issue("unboundQualityReport");
    else if (reportSha) t.reportExpected = reportSha;
  }
  const render = {renderSubmit:[],renderPoll:[]};
  for (const stageId of Object.keys(render)) {
    const folder = local(dir,"stages",stageId);
    for (const name of entries(folder)) {
      const match = /^attempt-(\d+)\.output\.json$/.exec(name);
      if (!match) continue;
      const data = parse(read(join(folder,name)));
      if (!label(data.taskId) || !label(data.provider)) { issue("unboundRender"); continue; }
      const done = events.find(e => e.kind === "stage.done" && e.stageId === stageId && e.attempt === +match[1]);
      render[stageId].push({data,time:date(done?.ts)});
    }
  }
  const ordered = [...trials.values()].sort((a,b) => a.attempt-b.attempt || Number(!!a.source)-Number(!!b.source)
    || (a.started ?? Infinity)-(b.started ?? Infinity));
  for (const t of ordered) {
    if (t.reportExpected && !ordered.some(x=>x.attempt === t.attempt && x.reportSha === t.reportExpected))
      issue("missingQualityReport");
  }
  return {workspaceId,projectId,tenantId,issues,render,ordered,created:date(manifest?.projectIdentity?.createdAt) ??
    date(manifest?.createdAt) ?? date(events.find(e => e.kind === "run.started")?.ts)};
}

function annotate(project,record,windowMs) {
  project.status = "unknown";
  project.preG6 = timestampDelta(project.created,project.ordered.flatMap(t =>
    [...t.timing,...t.heartbeats.filter(e => e.event === "pipeline.gate.requested")])
    .filter(e => e.gate === "G6_PROMPT").map(e => date(e.startedAt ?? e.ts)).filter(amount).sort((a,b)=>a-b)[0]);
  if (!record) return project;
  valid(label(record.caseId) && sha(record.specHash) && strata.includes(record.stratum) &&
    statuses.includes(record.status) && date(record.observedAt) !== null && amount(project.created) &&
    (!project.tenantId || project.tenantId === record.tenantId),"E_COHORT_ROW");
  const observation = timestampDelta(project.created,date(record.observedAt));
  valid(amount(observation),"E_COHORT_CLOCK");
  project.record = record;
  project.mature = observation >= windowMs;
  const terminal = ["failed","qualified","cancelled","budget_denied"].includes(record.status);
  if (record.ledger) {
    const l = record.ledger;
    valid(sha(l.sha256) && integer(l.settledFen) && integer(l.heldFen) && integer(l.unresolved),"E_LEDGER");
  }
  for (const key of ["queueMs","renderMs","postMs","eligibilityMs","generationMs","recoverableRestarts",
    "hardViolations","falsePass","falseReject"]) {
    valid(record[key] === undefined || integer(record[key]),"E_COHORT_METRIC");
  }
  if (terminal) {
    const elapsed = timestampDelta(project.created,date(record.finishedAt));
    valid(amount(elapsed) && elapsed<=observation && sha(record.receiptSha256),"E_COHORT_RECEIPT");
    if (elapsed>windowMs) { project.status="pending"; return project; }
    project.wall = elapsed;
  }
  project.status = record.status;
  return project;
}

function firstStop(t) {
  const timing = t.timing.find(e => ["rejected","error"].includes(e.status));
  const proof = t.proofs.find(g => ["failed","blocked"].includes(g.status) || g.approved === false);
  const interruption = t.output?.insightInterruption ?? t.output?.promptInterruption;
  const cause = timing ?? proof ?? interruption;
  const code = cause?.errorClass ?? cause?.dispatchOutcome ?? cause?.status ?? t.end?.errorClass;
  return [gateOf(cause?.gate),safe(code,[...stopKinds,"LLM_PARSE","LLM_TIMEOUT","LLM_RATE_LIMIT","PROVIDER_FAILED",
    "PROVIDER_TIMEOUT","PROVIDER_REJECTED","SESSION","RECEIPT_UNVERIFIED"])];
}

function summary(projects) {
  const issues = {}, firstStops = {}, failedStops = {}, failureClasses = {};
  const preproduction = {firstStarts:0, firstPass:0, firstUnknown:0, latestPassed:0, attempts:0, restarts:0,
    continuations:0, continuedPass:0, continuedAttempts:0, recoveredAttempts:0, passed:0, failed:0, pending:0, unknown:0};
  const stages = keyed(gates,()=>({firstReached:0,firstPassed:0,firstUnknown:0,passed:0,failed:0,unknown:0,
    not_applicable:0,inheritedProofs:0,continued:0,continuedPass:0,successMs:[],failureMs:[],timingSources:{}}));
  const stats = {gateReceipts:0,reusedReceipts:0,unidentifiedReceipts:0,unverifiedGateDispatches:0,
    gateInputTokens:0,gateOutputTokens:0,gateUsageMissing:0,
    modelOutcomeRows:0,unidentifiedModelRows:0,modelOperations:{},unverifiedModelRows:0,
    modelPromptTokens:0,modelCompletionTokens:0,modelUsageMissing:0,unverifiedOutputs:0};
  const quality = {reports:0,shotOutcomes:{},resumed:0,proofReuse:0,technicalRetries:0,contentRepairs:0};
  const render = {submitted:0,duplicateSubmissions:0,unmatchedPolls:0,ingested:0,unknown:0,
    recordedCny:0,costUnknown:0,mock:0};
  const success = [],failure = [],renderMs = [];
  const byOutcome = keyed(statuses,zero);
  const receipts = new Map(), modelIds = new Set(), submitted = new Map();
  for (const p of projects) {
    for (const [name,count] of Object.entries(p.issues)) add(issues,name,count);
    add(byOutcome,p.status);
    const first = p.ordered[0], last = p.ordered.at(-1);
    if (first && !first.source && first.attempt === 1 && first.start) {
      preproduction.firstStarts++;
      if (first.status === "passed") preproduction.firstPass++;
      if (first.status === "unknown" || first.status === "pending") preproduction.firstUnknown++;
    } else preproduction.firstUnknown++;
    if (last?.status === "passed") preproduction.latestPassed++;
    const attempts = new Set(p.ordered.map(t=>t.attempt));
    preproduction.attempts += attempts.size;
    preproduction.restarts += Math.max(0,attempts.size-1);
    const continued = p.ordered.filter(t => t.source);
    preproduction.continuedAttempts += new Set(continued.map(t=>t.attempt)).size;
    preproduction.recoveredAttempts += new Set(continued.filter(t=>t.status === "passed").map(t=>t.attempt)).size;
    const reached = new Set(), proofDigests = new Set(), reports = new Set();
    let stopped = false;
    for (const t of p.ordered) {
      add(preproduction,t.status);
      if (t.source) {
        preproduction.continuations++;
        if (t.status === "passed") preproduction.continuedPass++;
      }
      if (t.status === "passed") success.push(t.ms);
      if (t.status === "failed") {
        failure.push(t.ms);
        const [at,kind] = firstStop(t);
        add(failedStops,at); add(failureClasses,kind);
        if (!stopped) { add(firstStops,at); stopped = true; }
      }
      const register = (key,status,ms,source) => {
        if (!gates.includes(key)) { add(issues,"unknownGate"); return; }
        const s = stages[key];
        if (status === "not_applicable") { s.not_applicable++; return; }
        const state = status === "passed" ? "passed" : ["blocked","failed","rejected","error"].includes(status) ? "failed" : "unknown";
        add(s,state);
        if (!reached.has(key)) {
          s.firstReached++;
          if (state === "passed") s.firstPassed++;
          if (state === "unknown") s.firstUnknown++;
          reached.add(key);
        }
        if (t.source) { s.continued++; if (state === "passed") s.continuedPass++; }
        add(s.timingSources,amount(ms) ? source : "unknown");
        if (state === "passed") s.successMs.push(ms);
        if (state === "failed") s.failureMs.push(ms);
      };
      for (const e of t.timing) {
        const validClock = timestampDelta(date(e.startedAt),date(e.finishedAt)) !== null;
        register(e.gate,e.status,validClock && amount(e.ms) ? e.ms : null,"stageEvent");
      }
      const recorded = new Set(t.timing.map(e=>e.gate));
      for (const g of t.proofs) {
        if (!gates.includes(g.gate)) { add(issues,"unknownGate"); continue; }
        const key = t.attempt + "/" + digest(JSON.stringify(g));
        if (proofDigests.has(key)) { stages[g.gate].inheritedProofs++; continue; }
        proofDigests.add(key);
        if (!recorded.has(g.gate)) {
          const requested = t.heartbeats.find(e=>e.gate === g.gate && e.event === "pipeline.gate.requested");
          const resolved = t.heartbeats.find(e=>e.gate === g.gate && e.event === "pipeline.gate.resolved");
          const wall = timestampDelta(date(requested?.ts),date(resolved?.ts));
          const state = g.status === "passed" && (g.approved !== true || g.degraded === true) ? "unknown" : g.status;
          register(g.gate,state,wall ?? (positive(g.ms) ? g.ms : null),amount(wall) ? "heartbeat" : "proof");
          recorded.add(g.gate);
        }
        if (g.dispatchEvidence?.receiptUnverified) stats.unverifiedGateDispatches++;
        for (const r of array(g.receipts)) {
          const id = label(r.responseId) ? JSON.stringify([p.tenantId,r.modelId,r.responseId]) :
            sha(r.requestHash) && sha(r.responseHash) ? JSON.stringify([p.tenantId,r.modelId,r.requestHash,r.responseHash]) : null;
          if (!id) { stats.unidentifiedReceipts++; continue; }
          const signature = JSON.stringify([r.requestHash,r.responseHash,r.inputTokens,r.outputTokens]);
          if (receipts.has(id)) {
            if (signature !== receipts.get(id)) add(issues,"conflictingReceipt");
            stats.reusedReceipts++;
            continue;
          }
          receipts.set(id,signature);
          stats.gateReceipts++;
          if (integer(r.inputTokens) && integer(r.outputTokens)) {
            stats.gateInputTokens += r.inputTokens; stats.gateOutputTokens += r.outputTokens;
          } else stats.gateUsageMissing++;
        }
      }
      const interrupted = t.output?.insightInterruption ?? t.output?.promptInterruption;
      if (interrupted && !recorded.has(interrupted.gate)) register(interrupted.gate,"error",null,"unknown");
      if (t.output?.receiptUnverified) stats.unverifiedOutputs++;
      for (const call of array(t.output?.modelCallOutcomes)) {
        if (label(call.responseId)) {
          const key = JSON.stringify([p.tenantId,call.modelId,call.responseId]);
          if (modelIds.has(key)) { add(issues,"duplicateModelOutcome"); continue; }
          modelIds.add(key);
        } else stats.unidentifiedModelRows++;
        stats.modelOutcomeRows++;
        add(stats.modelOperations,safe(call.operation,["review","repair"]));
        if (call.dispatchOutcome !== "verified-complete" || call.nativeCompleted !== true) stats.unverifiedModelRows++;
        if (integer(call.usage?.promptTokens) && integer(call.usage?.completionTokens)) {
          stats.modelPromptTokens += call.usage.promptTokens;
          stats.modelCompletionTokens += call.usage.completionTokens;
        } else stats.modelUsageMissing++;
      }
      if (t.report && !reports.has(t.reportSha)) {
        reports.add(t.reportSha); quality.reports++;
        for (const item of array(t.report.reports)) {
          if (item.resumed === true) quality.resumed++;
          if (item.proofReuse) quality.proofReuse++;
        }
        for (const item of array(t.report.shotOutcomes)) {
          add(quality.shotOutcomes,safe(item.status,["accepted","repaired","blocked","quarantined","unknown_receipt","needs_upstream"]));
          if (integer(item.technicalRetry)) quality.technicalRetries += item.technicalRetry;
          if (integer(item.contentRepairAttempts)) quality.contentRepairs += item.contentRepairAttempts;
        }
      }
    }
    const tasks = new Map();
    for (const item of p.render.renderSubmit) {
      if (item.data.mock === true) { render.mock++; continue; }
      const key = taskKey(item.data);
      if (submitted.has(key)) { render.duplicateSubmissions++; continue; }
      submitted.set(key,scope(p)); tasks.set(key,item); render.submitted++;
    }
    for (const item of p.render.renderPoll) {
      const present = tasks.get(taskKey(item.data));
      if (!present || item.data.jobId !== present.data.jobId) { render.unmatchedPolls++; continue; }
      if (item.data.ingest?.ok === true) present.poll = item;
    }
    for (const task of tasks.values()) {
      if (task.poll) {
        render.ingested++;
        renderMs.push(timestampDelta(task.time,task.poll.time));
      } else render.unknown++;
      if (amount(task.poll?.data.actualCny)) render.recordedCny += task.poll.data.actualCny;
      else render.costUnknown++;
    }
  }
  for (const stage of Object.values(stages)) {
    stage.successMs = distribution(stage.successMs);
    stage.failureMs = distribution(stage.failureMs);
  }
  render.recordedCny = Number(render.recordedCny.toFixed(6));
  const qualified = projects.filter(p=>p.status === "qualified");
  const ledgers = projects.map(p => p.record?.ledger).filter(Boolean);
  const settledFen = sum(ledgers.map(l=>l.settledFen)), heldFen = sum(ledgers.map(l=>l.heldFen));
  const unresolved = sum(ledgers.map(l=>l.unresolved));
  return {projects:projects.length,byOutcome,deliveryRate:byOutcome.unknown ? null : rate(qualified.length,projects.length),
    preproduction,firstProjectStop:firstStops,failedStops,failureClasses,stages,usage:stats,quality,render,issues,
    costs:{settledFen,heldFen,unresolved,missingLedgers:projects.length-ledgers.length,
      fenPerQualified:!byOutcome.unknown && ledgers.length === projects.length && heldFen === 0 && unresolved === 0 ?
        rate(settledFen,qualified.length) : null},
    timings:{preproductionPassed:distribution(success),preproductionFailed:distribution(failure),
      beforeG6:distribution(projects.map(p=>p.preG6)),renderTask:distribution(renderMs),
      qualified:distribution(qualified.map(p=>p.wall)),failed:distribution(projects.filter(p=>p.status==="failed").map(p=>p.wall)),
      ...keyed(["queueMs","generationMs","eligibilityMs","renderMs","postMs"],key=>distribution(projects.map(p=>p.record?.[key])))},
    review:keyed(["hardViolations","falsePass","falseReject","recoverableRestarts"],key=>{
      const values = projects.map(p=>p.record?.[key]).filter(integer);
      return {count:sum(values),missing:projects.length-values.length};
    })};
}

function blindScores(reviews,kind) {
  const byReviewer = new Map();
  for (const review of array(reviews?.[kind])) {
    valid(label(review.reviewerId) && review.blinded === true && integer(review.worstMs) &&
      label(review.reason) && dimensions.every(d=>positive(review[d]) && review[d]<=5),"E_BLIND_REVIEW");
    if (!byReviewer.has(review.reviewerId)) byReviewer.set(review.reviewerId,[]);
    byReviewer.get(review.reviewerId).push(review);
  }
  if (byReviewer.size < 3) return null;
  return keyed(dimensions,d=>mean([...byReviewer.values()].map(rows=>mean(rows.map(r=>r[d])))));
}

function bootstrap(deltas) {
  if (deltas.length < 30) return {scripts:deltas.length,rawDifference:deltas};
  // Fixed seed for deterministic replay. One observation per distinct script.
  let state = 0x674241;
  const samples = Array.from({length:2000},()=>{
    let total = 0;
    for (let i=0;i<deltas.length;i++) {
      state = (Math.imul(state,1664525) + 1013904223) >>> 0;
      total += deltas[Math.floor(state * deltas.length / 2**32)];
    }
    return total/deltas.length;
  }).sort((a,b)=>a-b);
  return {scripts:deltas.length,meanDifference:mean(deltas),lower95:samples[49],upper95:samples[1949]};
}

function compare(baseline,current) {
  const original = new Map(baseline.filter(p=>p.record).map(p=>[p.record.caseId,p]));
  const pairs = [], reasons = {notMatched:0,differentSpec:0,incompleteWindow:0};
  for (const candidate of current) {
    const old = original.get(candidate.record?.caseId);
    if (!old) { reasons.notMatched++; continue; }
    if (old.record.specHash !== candidate.record.specHash || old.record.stratum !== candidate.record.stratum) {
      reasons.differentSpec++; continue;
    }
    if (!old.mature || !candidate.mature) { reasons.incompleteWindow++; continue; }
    pairs.push([old,candidate]);
  }
  const balance = keyed(strata,key=>pairs.filter(([p])=>p.record.stratum===key).length);
  const complete = pairs.length === current.length && current.length === baseline.length &&
    Object.values(balance).every(n=>n>=5);
  const old = summary(pairs.map(pair=>pair[0])), next = summary(pairs.map(pair=>pair[1]));
  const quality = keyed(["raw","film"],kind=>{
    const scores = pairs.map(pair=>pair.map(p=>blindScores(p.record.reviews,kind))).filter(pair=>pair.every(Boolean));
    return keyed(dimensions,d=>bootstrap(scores.map(([b,c])=>c[d]-b[d])));
  });
  const before = old.timings.beforeG6, after = next.timings.beforeG6;
  const a = old.review.recoverableRestarts, b = next.review.recoverableRestarts;
  const usable = complete && !old.byOutcome.unknown && !next.byOutcome.unknown;
  const comparisons = {
    beforeG6P95Reduced20:usable && !before.unknown && !after.unknown && before.p95Ms > 0 ?
      after.p95Ms <= 0.8*before.p95Ms : null,
    deliveryNotWorse:usable ? next.deliveryRate>=old.deliveryRate : null,
    qualifiedP95NotWorse:usable && amount(old.timings.qualified.p95Ms) && amount(next.timings.qualified.p95Ms) ?
      next.timings.qualified.p95Ms <= old.timings.qualified.p95Ms : null,
    unitCostNotWorse:usable && amount(old.costs.fenPerQualified) && amount(next.costs.fenPerQualified) ?
      next.costs.fenPerQualified <= old.costs.fenPerQualified : null,
    recoverableRestartsReduced30:usable && !a.missing && !b.missing ? b.count <= 0.7*a.count : null,
    noHardViolation:next.review.hardViolations.count ? false : usable && !next.review.hardViolations.missing ? true : null,
    qualityLowerBound:usable && Object.values(quality).every(set=>set.action.scripts === pairs.length) ?
      Object.values(quality).every(set=>Object.values(set).every(d=>d.lower95 > -0.2)) : null,
  };
  return {pairs:pairs.length,unpairedBaseline:baseline.length-pairs.length,unpairedCurrent:current.length-pairs.length,
    reasons,balance,complete,comparisons,quality,pairedBaseline:old,pairedCurrent:next};
}

export function observe({current,baseline,cohort}) {
  valid(label(current),"E_CURRENT_REQUIRED");
  if (cohort) valid(cohort.schemaVersion === "edit-observe/v1" && positive(cohort.windowMs)
    && Array.isArray(cohort.projects),"E_COHORT");
  const byArm = {baseline:new Map(),current:new Map()};
  const seenCases = new Set();
  for (const record of array(cohort?.projects)) {
    valid(["baseline","current"].includes(record.arm) && (baseline || record.arm === "current") &&
      label(record.workspaceId) && label(record.projectId),"E_ARM");
    const key = JSON.stringify([record.arm,record.caseId]);
    valid(!seenCases.has(key) && !byArm[record.arm].has(scope(record)),"E_DUPLICATE_PROJECT");
    seenCases.add(key);
    byArm[record.arm].set(scope(record),record);
  }
  const collect = (folder,arm) => {
    const rows = projectPaths(folder).map(path=>{
      const p = loadProject(path), record = byArm[arm].get(scope(p));
      byArm[arm].delete(scope(p));
      return annotate(p,record,cohort?.windowMs);
    });
    valid(!byArm[arm].size,"E_UNKNOWN_PROJECT");
    valid(new Set(rows.map(scope)).size === rows.length,"E_DUPLICATE_PROJECT");
    return rows;
  };
  const now = collect(current,"current");
  const prior = baseline ? collect(baseline,"baseline") : null;
  return {schemaVersion:"edit-observe-report/v1",windowMs:cohort?.windowMs ?? null,
    current:summary(now),...(prior ? {baseline:summary(prior),comparison:compare(prior,now)} : {})};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const {values} = parseArgs({options:{current:{type:"string"},baseline:{type:"string"},
      cohort:{type:"string"},help:{type:"boolean"}}});
    if (values.help) console.log("node scripts/tools/edit-observe.mjs --current STUDIO [--baseline STUDIO] [--cohort FILE]");
    else {
      const cohort = values.cohort ? parse(read(resolve(values.cohort))) : undefined;
      if (values.cohort) valid(row(cohort),"E_COHORT");
      console.log(JSON.stringify(observe({...values,cohort}),null,2));
    }
  } catch (error) {
    // Never reflect a user-controlled filename, payload, id or stack trace.
    console.error(/^E_[A-Z_]+$/.test(error.message) ? error.message : "E_READ_OR_ARGUMENT");
    process.exitCode = 1;
  }
}
