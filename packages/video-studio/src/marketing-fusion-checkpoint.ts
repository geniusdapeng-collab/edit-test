import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync,
  openSync, readdirSync, readFileSync, realpathSync, writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { CinematicSkillError } from "./cinematic-skill-policy.js";
import { nativeMarketingFusionReceiptSha256, nativeReasonFailure, type LLMReasonResult } from "./llm-adapter.js";

type Row = Record<string, unknown>;
type Ref = { path: string; sha256: string; bytes?: number };
type PriorGroup = { priorDirectory: string; priorFiles: Ref[] };
type Scope = { tenantId: string; workspaceId: string; projectId: string; runId: string; attempt: number };
type Dependencies = { blueprint: unknown; policy: unknown; model: unknown; registryHash: string };
type Input = Partial<PriorGroup> & {
  directory: string; scope?: Scope; verify: () => void;
  /** Older groups, newest first. Only supplied by the verified recovery chain. */
  priorGroups?: PriorGroup[];
};
const active = new AsyncLocalStorage<Input>();
const legacy = "workloom.marketing-fusion/v1";
const version = "workloom.marketing-fusion/v2";
const limit = 32 * 1024 * 1024;
const digest = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
const validHash = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);
const row = (value: unknown): value is Row => !!value && typeof value === "object" && !Array.isArray(value);
function check(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new Error("MARKETING_FUSION_" + reason);
}

function fingerprint(value: unknown) {
  return digest(JSON.stringify(value, (_key, item: unknown) => row(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item));
}

function shotId(shot: unknown) {
  check(row(shot), "SHOT");
  const id = shot.shotId ?? shot.shot_id;
  check(typeof id === "string" && id.trim() && id.trim() === id
    && (shot.shot_id === undefined || shot.shot_id === id), "SHOT_ID");
  return id;
}

// Use the same extractor and formatter as PromptFusionAgent.process and
// _buildBatchPrompt. In particular a neighbor's dialogue, duration and skill
// selection are absent, while its *effective* movement and transition matter.
const camera = createRequire(import.meta.url)("../../../vendor/supermickey/systems/camera-coherence") as {
  extractLightPlans(cards: Row[]): Row[];
  buildNeighborContext(plans: Row[], index: number): string;
};

function localEntries(value: unknown, id: string, index: number) {
  if (!Array.isArray(value)) return value;
  const identity = (entry: unknown) => row(entry)
    ? entry.shotId ?? entry.shot_id ?? entry.sceneId ?? entry.scene_id : undefined;
  // Unidentified arrays are positional. Keep ambiguous mixed lists intact.
  const ids = value.map(identity);
  if (ids.every(key => key === undefined)) return value.slice(index, index + 1);
  if (ids.some(key => typeof key !== "string" || !key.trim())) return value;
  return value.filter((_, i) => ids[i] === id);
}

/** The adapter shares the entire screenplay on every shot. Keep global
 * settings, characters, script source, reviewed contract and this scene.
 * The authority's aggregate hash also covers each recovery's diagnostic
 * supplement. Its stable scope, profile and approved PRD hash remain bound. */
function blueprintFor(value: unknown, id: string, index: number) {
  if (!row(value)) return value;
  const { shots, scenes, dialogues, _emotionArc, _workloomProductionAuthority: authority,
    timestamp: _timestamp, generatedAt: _generatedAt, ...global } = value;
  let marker = authority;
  if (row(authority) && authority.schemaVersion === "workloom.production-authority/v1"
    && validHash(authority.g4Hash) && validHash(authority.hash) && row(authority.scope) && row(authority.profile)) {
    const { hash: _aggregate, ...stable } = authority;
    marker = stable;
  }
  return {
    ...global, _workloomProductionAuthority: marker,
    shots: localEntries(shots, id, index), scenes: localEntries(scenes, id, index),
    dialogues: localEntries(dialogues, id, index),
    _emotionArc: row(_emotionArc) ? { ..._emotionArc, targets: localEntries(_emotionArc.targets, id, index) } : _emotionArc,
  };
}

/** bindCinematicPlan stores another copy of the whole-blueprint digest.
 * Only remove that derived value when it can be reconstructed from this
 * exact pre-plan card. Every chosen skill, instruction and reason stays. */
function shotFor(shot: Row, index: number, dependencies: Dependencies) {
  const { _blueprint, _workloomSkillPlan: plan, ...card } = shot;
  const id = shotId(shot);
  const local = { ...card, _blueprint: blueprintFor(_blueprint, id, index) };
  if (row(plan) && plan.shotId === id && validHash(plan.sourceHash)) {
    const { _skillContext, _skillMatched, _cinematicDirectives, _appliedSkills, _skillForbidden, ...source } = card;
    const { sourceHash, ...selection } = plan;
    if (sourceHash === fingerprint({ shot: { ...source, _blueprint }, blueprint: dependencies.blueprint,
      registryHash: dependencies.registryHash })) return { ...local, _workloomSkillPlan: selection };
  }
  return { ...local, _workloomSkillPlan: plan };
}

function policyDigest(scoped: Row, dependencies: Dependencies) {
  return fingerprint({
    policy: dependencies.policy, registryHash: dependencies.registryHash, productionProfile: scoped.productionProfile,
    maxPromptLength: scoped.maxPromptLength, refinedMinLength: scoped.refinedMinLength,
    semantic: row(scoped._semanticPass) ? scoped._semanticPass.enabled : undefined,
  });
}

function perShotKeys(cards: Row[], scope: Scope | undefined, dependencies: Dependencies, policySha256: string) {
  // An unknown route is not a new legacy writer. Continue the ordinary
  // generation path without accepting or issuing any replayable evidence.
  if (!scope || !validHash(dependencies.model)) return;
  check([scope.tenantId, scope.workspaceId, scope.projectId, scope.runId]
    .every(value => typeof value === "string" && value.trim() && value === value.trim())
    && Number.isSafeInteger(scope.attempt) && scope.attempt > 0, "SCOPE");
  check(validHash(dependencies.registryHash) && dependencies.policy != null && row(dependencies.blueprint), "DEPENDENCIES");
  const authority = dependencies.blueprint._workloomProductionAuthority;
  if (authority !== undefined) check(row(authority) && authority.schemaVersion === "workloom.production-authority/v1"
    && isDeepStrictEqual(authority.scope, scope) && validHash(authority.hash) && validHash(authority.g4Hash)
    && row(authority.profile), "AUTHORITY");
  const context = camera.extractLightPlans(cards);
  const scopeSha256 = fingerprint(scope);
  return cards.map((card, index) => {
    const id = shotId(card);
    return {
      schemaVersion: version, position: index + 1, shotId: id, scopeSha256,
      modelSha256: dependencies.model, policySha256,
      blueprintSha256: fingerprint(blueprintFor(dependencies.blueprint, id, index)),
      shotSha256: fingerprint(shotFor(card, index, dependencies)),
      neighborSha256: digest(camera.buildNeighborContext(context, index)),
    };
  });
}

function eligible(result: unknown, id: string, proof: unknown): result is Row {
  if (!row(result) || result.degraded !== false || result.degradeReason || result.degradedReason
    || result.degraded_reason || result._pf_fallback || result.error || result.receiptUnverified
    || typeof result.prompt !== "string" || !result.prompt.trim() || !row(result.fields)
    || !Object.values(result.fields).some(v => typeof v === "string" && v.trim())
    || (result.shotId ?? result.shot_id) !== id || result.shot_id !== undefined && result.shot_id !== id) return false;
  if (!row(proof) || !Array.isArray(proof.receipts) || !proof.receipts.length || !proof.receipts.every(validHash)
    || proof.primary !== proof.receipts[0]) return false;
  const semantic = result.semanticRefinement;
  if (semantic !== undefined) {
    if (!row(semantic) || proof.receipts.length < 2 || proof.refinement !== proof.receipts.at(-1)
      || proof.primary === proof.refinement || !validHash(proof.refinedPromptSha256)) return false;
    // A rejected optional refinement can leave the authenticated original
    // draft intact. It confers no G6 approval, and model failures never qualify.
    if (semantic.applied === false) {
      if (typeof semantic.fallbackReason !== "string" || !/^守卫拦截\([1-9]\d*项\):\S/u.test(semantic.fallbackReason)
        || proof.originalPromptSha256 !== digest(result.prompt)) return false;
    } else if (semantic.applied !== true || semantic.fallbackReason || proof.refinedPromptSha256 !== digest(result.prompt)) return false;
  } else if (proof.refinement !== undefined) return false;
  return [result.degradedFields, result.degraded_fields, result._degradedFields]
    .every(v => !v || typeof v === "object" && !Object.keys(v).length);
}

function directory(path: string) {
  check(realpathSync(path) === path && lstatSync(path).isDirectory(), "DIRECTORY");
  return path;
}

function read(path: string, maximum: number) {
  check(realpathSync(path) === path, "PATH");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    check(stat.isFile() && stat.nlink === 1 && stat.size > 0 && stat.size <= maximum, "FILE");
    const bytes = readFileSync(fd);
    const current = lstatSync(path);
    check(bytes.length === stat.size && current.nlink === 1 && current.dev === stat.dev
      && current.ino === stat.ino && realpathSync(path) === path, "CHANGED");
    return bytes;
  } finally { closeSync(fd); }
}

function original(ref: Ref) {
  const bytes = read(ref.path, limit);
  check(validHash(ref.sha256) && digest(bytes) === ref.sha256
    && (ref.bytes === undefined || ref.bytes === bytes.length)
    && read(ref.path + ".sha256", 128).toString("utf8") === ref.sha256 + "\n", "DIGEST");
  return new TextDecoder("utf8", { fatal: true }).decode(bytes);
}

function publish(root: string, name: string, text: string) {
  const path = join(directory(root), name), sha256 = digest(text);
  for (const [file, body] of [[path, text], [path + ".sha256", sha256 + "\n"]] as const) {
    directory(root);
    const fd = openSync(file, "wx", 0o600);
    try {
      writeFileSync(fd, body, "utf8");
      fsyncSync(fd);
    } finally { closeSync(fd); }
  }
  const ref = { path, sha256, bytes: Buffer.byteLength(text) };
  check(original(ref) === text, "WRITE");
  return ref;
}

/** Never store provider settings, secrets, or a lossy redaction as replayable data. */
function archiveText(data: Row) {
  let safe = true;
  const text = JSON.stringify(data, (key, value: unknown) => {
    if (/^(api_?key|authorization|auth_?token|access_?token|refresh_?token|secret|password|cookie|agentConfig|llmConfig|engineConfig|credentials|__proto__)$/iu.test(key)
      || typeof value === "string" && /(?:\[redacted\]|Bearer\s+[A-Za-z0-9._-]{8,}|(?:gh[pousr]_|sk-)[a-zA-Z0-9_-]{18,})/iu.test(value)) safe = false;
    return value;
  });
  return safe && Buffer.byteLength(text) <= limit ? text : undefined;
}

export function withMarketingFusionCheckpoint<T>(input: Input, fn: () => T): T {
  const { verify, ...snapshot } = input;
  return active.run({ ...structuredClone(snapshot), verify }, fn);
}

/** Only an interrupted, same-attempt source selected by the host supplies prior files.
 * A G6 rejection or a new request must retain its own repair instructions. */
export function resumingMarketingFusion(): boolean {
  const input = active.getStore();
  return Boolean(input?.scope && input.priorDirectory && input.priorFiles);
}

const inputVersion = "workloom.marketing-fusion-input/v1";
const upstream = new Set(["SceneDesignAgent", "OpeningDesignAgent", "OpeningCinematicAgent",
  "VisualLanguageAgent", "AudioDesignAgent", "ContinuityReviewAgent", "CinematicSkillSelection"]);
const inputPrefix = "fusion-input-";
type InputSource = { ref: Ref; text: string; data: Row };
type InputState = { history: Map<string, InputSource>; written: Map<string, Ref> };
const indexed = new WeakMap<Input, InputState>();

function verifiedInput(ref: Ref, dir: string) {
  const name = basename(ref.path);
  check(ref.path === join(dir, "native", name) && /^fusion-input-[a-f0-9]{64}\.json$/u.test(name), "INPUT_REFERENCE");
  const text = original(ref);
  let saved: unknown;
  try { saved = JSON.parse(text); }
  catch { throw new Error("MARKETING_FUSION_INPUT_JSON"); }
  check(row(saved) && Object.keys(saved).length === 4 && row(saved.key) && Object.keys(saved.key).length === 5
    && saved.key.schemaVersion === inputVersion && typeof saved.key.agent === "string" && upstream.has(saved.key.agent)
    && [saved.key.scopeSha256, saved.key.modelSha256, saved.key.requestSha256, saved.receiptSha256].every(validHash)
    && name === inputPrefix + fingerprint(saved.key) + ".json" && row(saved.data) && Object.keys(saved.data).length
    && saved.bindingSha256 === fingerprint([saved.key, saved.data, saved.receiptSha256])
    && text === archiveText(saved), "INPUT_SNAPSHOT");
  return { ref, text, data: saved.data };
}

function inputIndex(input: Input): InputState {
  const existing = indexed.get(input);
  if (existing) return existing;
  const history = new Map<string, InputSource>(), seen = new Set([input.directory]);
  for (const group of [input, ...input.priorGroups ?? []]) {
    if (group === input && !group.priorFiles) continue;
    const { priorDirectory, priorFiles } = group;
    check(priorDirectory && !seen.has(priorDirectory) && Array.isArray(priorFiles), "GROUP");
    seen.add(directory(priorDirectory));
    const names = new Set<string>();
    for (const ref of priorFiles) {
      const name = basename(ref.path);
      if (!name.startsWith(inputPrefix)) continue;
      check(!names.has(name), "INPUT_DUPLICATE");
      names.add(name);
      const saved = verifiedInput(ref, priorDirectory);
      if (!history.has(name)) history.set(name, saved);
    }
  }
  const state = { history, written: new Map<string, Ref>() };
  indexed.set(input, state);
  return state;
}

/**
 * Preserve only a measured answer to this exact structured request. The
 * vendor still runs its own stage, contract checks, merges and skill planner.
 * No client key, model prompt, fake completion or new billable receipt is saved.
 */
export function marketingFusionInput(agent: string, identify: () => {
  modelSha256?: string; requestSha256?: string;
}) {
  const input = active.getStore();
  if (!input?.scope || !upstream.has(agent) || generating.getStore()) return;
  input.verify();
  const scope = input.scope;
  check([scope.tenantId, scope.workspaceId, scope.projectId, scope.runId].every(value =>
    typeof value === "string" && value.trim() && value.trim() === value)
    && Number.isSafeInteger(scope.attempt) && scope.attempt > 0, "SCOPE");
  const { modelSha256, requestSha256 } = identify();
  if (!validHash(modelSha256) || !validHash(requestSha256)) return;
  const key = { schemaVersion: inputVersion, agent, scopeSha256: fingerprint(scope), modelSha256, requestSha256 };
  const name = inputPrefix + fingerprint(key) + ".json";
  const state = inputIndex(input), prior = state.history.get(name);
  const verify = () => {
    check(active.getStore() === input, "INPUT_SCOPE");
    input.verify();
    const next = identify();
    check(next.modelSha256 === modelSha256 && next.requestSha256 === requestSha256, "INPUT_CHANGED");
  };
  const save = (text: string) => {
    const existing = state.written.get(name);
    if (existing) {
      check(original(existing) === text, "INPUT_DUPLICATE");
      return;
    }
    const root = join(directory(input.directory), "native");
    mkdirSync(root, { mode: 0o700, recursive: true });
    state.written.set(name, publish(root, name, text));
  };
  if (prior) {
    verify();
    check(original(prior.ref) === prior.text, "INPUT_CHANGED");
    save(prior.text);
    return { data: structuredClone(prior.data) };
  }
  return { record(response: LLMReasonResult) {
    verify();
    const receiptSha256 = nativeMarketingFusionReceiptSha256(response);
    if (!receiptSha256 || nativeReasonFailure(response) || usedResponses.has(response) || typeof response.content !== "string"
      || !row(response.data) || !Object.keys(response.data).length) return;
    let parsed: unknown;
    try { parsed = JSON.parse(response.content); }
    catch { return; } // A vendor salvage result cannot authenticate an upstream input.
    if (!isDeepStrictEqual(parsed, response.data)) return;
    const data = response.data;
    const text = archiveText({ key, data, receiptSha256, bindingSha256: fingerprint([key, data, receiptSha256]) });
    if (!text) return;
    usedResponses.add(response);
    save(text);
  } };
}

function validKey(key: Row, position: number) {
  const fields = key.schemaVersion === legacy ? ["blueprintHash", "order", "shotSha256"]
    : key.schemaVersion === version ? ["scopeSha256", "modelSha256", "policySha256", "blueprintSha256", "shotSha256", "neighborSha256"] : [];
  return fields.length > 0 && Object.keys(key).length === fields.length + 3
    && key.position === position && typeof key.shotId === "string" && !!key.shotId.trim() && key.shotId.trim() === key.shotId
    && fields.every(field => validHash(key[field]));
}

/** Always read and validate even superseded or nonmatching candidates. The
 * service pins the original file digests, not just a locally editable sidecar. */
function previous(input: Input, legacyKeys: Row[], keys: Row[] | undefined, policySha256: string | undefined) {
  const sources = new Map<number, { ref: Ref; text: string; result: Row; current: boolean }>();
  const scopeSha256 = input.scope && fingerprint(input.scope);
  const policyConflicts = new Set<string>();
  const refs: Ref[] = [], seen = new Set([input.directory]);
  for (const group of [input, ...input.priorGroups ?? []]) {
    if (group === input && !group.priorFiles) continue;
    const { priorDirectory, priorFiles } = group;
    check(priorDirectory && !seen.has(priorDirectory) && Array.isArray(priorFiles), "GROUP");
    seen.add(directory(priorDirectory));
    const positions = new Set<number>();
    for (const ref of priorFiles) {
      const name = basename(ref.path);
      if (!name.startsWith("fusion-")) continue;
      if (name.startsWith(inputPrefix)) {
        verifiedInput(ref, priorDirectory);
        refs.push(ref);
        continue;
      }
      const position = Number(/^fusion-([1-9]\d*)\.json$/u.exec(name)?.[1]);
      check(Number.isSafeInteger(position) && !positions.has(position)
        && ref.path === join(priorDirectory, "native", name) && validHash(ref.sha256), "REFERENCE");
      positions.add(position);
      refs.push(ref);
      const text = original(ref);
      const saved: unknown = JSON.parse(text);
      check(row(saved) && row(saved.key) && validKey(saved.key, position)
        && eligible(saved.result, shotId(saved.key), saved.proof) && !Object.hasOwn(saved.result, "_blueprint")
        && saved.resultSha256 === fingerprint(saved.result) && text === archiveText(saved), "SNAPSHOT");
      const current = saved.key.schemaVersion === version;
      if (current) {
        check(!Object.hasOwn(saved.result, "_workloomSkillPlan")
          && saved.bindingSha256 === fingerprint([saved.key, saved.resultSha256, saved.proof]), "BINDING");
      }
      // A paid draft under another policy is not a missing shot. Check
      // independently of model availability and slot order. v1 folds policy
      // into the batch hash, so an exact batch is the only safe comparison.
      if (scopeSha256 && (current
        ? saved.key.scopeSha256 === scopeSha256 && saved.key.policySha256 !== policySha256
        : saved.key.blueprintHash !== legacyKeys[0]!.blueprintHash)) {
        policyConflicts.add(shotId(saved.key));
      }
      // v1 has no per-shot scope or route. Retain only the old immediate,
      // exact-batch path. Never reinterpret its evidence as a v2 receipt.
      const expected = current ? keys?.[position - 1] : group === input && keys ? legacyKeys[position - 1] : undefined;
      if (!sources.has(position) && isDeepStrictEqual(saved.key, expected)) {
        sources.set(position, { ref, text, result: saved.result, current });
      }
    }
  }
  // Validate every historical record first, including superseded ones. An
  // exact replacement in the verified chain needs no new paid request.
  for (const source of sources.values()) policyConflicts.delete(shotId(source.result));
  if (policyConflicts.size && sources.size < legacyKeys.length) {
    throw new CinematicSkillError("MARKETING_FUSION_POLICY_CHANGED",
      "同轮融合策略或旧批次摘要已变更，请保留原稿，先核对原回执和剩余预算，再安排重编。", "unverified");
  }
  return { sources, refs };
}

type Proof = { receipts: string[]; primary?: string; refinement?: string;
  originalPromptSha256?: string; refinedPromptSha256?: string };
type Calls = { scope: Input; id: string; invalid: boolean; proof: Proof; responseData?: Row };
const generating = new AsyncLocalStorage<Calls>();
const usedResponses = new WeakSet<LLMReasonResult>();

/** Called by the production bridge after verification. Bad evidence only
 * disables reuse. Never turn a recording failure into a billable retry. */
export function recordMarketingFusionCompletion(response: LLMReasonResult) {
  const calls = generating.getStore();
  if (!calls || calls.scope !== active.getStore()) return;
  const { proof } = calls;
  try {
    const hash = nativeMarketingFusionReceiptSha256(response);
    if (!hash || nativeReasonFailure(response) || usedResponses.has(response)
      || typeof response.content !== "string" || !row(response.data)
      || !isDeepStrictEqual(JSON.parse(response.content), response.data)) {
      calls.invalid = true;
      return;
    }
    usedResponses.add(response);
    calls.responseData = response.data;
    if (Object.hasOwn(response.data, "shots")) {
      const shots = response.data.shots;
      if (proof.primary || !Array.isArray(shots) || shots.length !== 1 || shots[0]?.shotId !== calls.id
        || !row(shots[0].fields) || !Object.keys(shots[0].fields).length) calls.invalid = true;
      else proof.primary = hash;
    } else if (typeof response.data.prompt === "string" && response.data.prompt.trim() && Array.isArray(response.data.actions)) {
      if (proof.refinement) calls.invalid = true;
      proof.refinement = hash;
      proof.refinedPromptSha256 = digest(response.data.prompt.trim());
    }
    proof.receipts.push(hash);
  } catch {
    calls.invalid = true;
  }
}

/** The native process retries and swallows checkpoint errors, then deletes
 * the shared file even on partial failure. Keep its serial shot loop, but
 * replace that storage only on this invocation's private receiver. */
export function bindMarketingFusionCheckpoint(scoped: Row, blueprintHash: string, shots: Row[], dependencies?: Dependencies): void {
  const input = active.getStore();
  if (!input) return;
  const process = scoped.process, fuse = scoped._fuseSingleShotWithDeadline;
  check(typeof process === "function" && typeof fuse === "function" && validHash(blueprintHash)
    && Array.isArray(shots) && shots.length, "BINDING");
  const ids = shots.map(shotId);
  check(new Set(ids).size === ids.length, "DUPLICATE");
  const inputs = shots.map(fingerprint);
  const order = fingerprint({ ids, inputs });
  const dependencyHash = dependencies && fingerprint(dependencies);
  const legacyKeys = ids.map((id, i) => ({ schemaVersion: legacy, blueprintHash, order, position: i + 1,
    shotId: id, shotSha256: inputs[i] }));
  let started = false;
  scoped.process = async (cards: Row[], blueprint: Row, options: Row = {}) => {
    check(!started && active.getStore() === input && options.blueprintHash === blueprintHash
      && Array.isArray(cards) && cards.length === shots.length && cards.every((card, i) => fingerprint(card) === inputs[i]), "BATCH");
    started = true;
    const verify = () => {
      input.verify();
      // These full digests guard mutation during a single invocation only.
      if (dependencies) check(fingerprint(dependencies) === dependencyHash
        && (dependencies.blueprint === blueprint || isDeepStrictEqual(dependencies.blueprint, blueprint)), "DEPENDENCIES");
    };
    verify();
    const root = join(directory(input.directory), "native");
    mkdirSync(root, { mode: 0o700, recursive: true });
    const inputNames = new Set<string>();
    for (const ref of indexed.get(input)?.written.values() ?? []) {
      original(ref);
      inputNames.add(basename(ref.path));
      inputNames.add(basename(ref.path) + ".sha256");
    }
    check(!readdirSync(directory(root)).some(name => name.startsWith("fusion-") && !inputNames.has(name)), "EXISTS");
    const policySha256 = dependencies && policyDigest(scoped, dependencies);
    const keys: Row[] | undefined = dependencies && policySha256 ? perShotKeys(cards, input.scope, dependencies, policySha256)
      : input.scope ? undefined : legacyKeys;
    const { sources, refs } = previous(input, legacyKeys, keys, policySha256);
    // Native process can finish later shots after an earlier failure. Carry
    // authenticated drafts forward before the first new dispatch, so a second
    // interruption at that gap cannot erase progress after it.
    const written: Ref[] = [];
    for (const [position, source] of sources) {
      verify();
      check(original(source.ref) === source.text, "CHANGED");
      written.push(publish(root, "fusion-" + position + ".json", source.text));
    }
    let calls: Calls | undefined, failure: Error | undefined;
    let completed = -1;
    // A failed fill or refinement can be caught inside the native agent.
    // Require a measured response for every participating model call.
    const finalize = scoped._finalizeShotResult;
    if (typeof finalize === "function") {
      scoped._finalizeShotResult = (shot: unknown, draft: unknown, ...args: unknown[]) => {
        const slot = generating.getStore();
        if (slot && row(draft) && typeof draft.prompt === "string") slot.proof.originalPromptSha256 = digest(draft.prompt);
        return Reflect.apply(finalize, scoped, [shot, draft, ...args]);
      };
    }
    const call = scoped._callLLM;
    if (typeof call === "function") {
      scoped._callLLM = async (...args: unknown[]) => {
        if (failure) throw failure;
        const slot = generating.getStore();
        if (!slot) return Reflect.apply(call, scoped, args);
        const count = slot.proof.receipts.length;
        try {
          const answer = await Reflect.apply(call, scoped, args);
          if (!row(answer) || answer.degraded !== false || answer.result !== slot.responseData) slot.invalid = true;
          return answer;
        } finally {
          if (slot.proof.receipts.length !== count + 1) slot.invalid = true;
        }
      };
    }
    scoped._fuseSingleShotWithDeadline = async (shot: Row, ...args: unknown[]) => {
      if (failure) throw failure;
      const index = scoped._currentShotIdx;
      try {
        verify();
        check(typeof index === "number" && Number.isSafeInteger(index) && !calls && active.getStore() === input
          && index > completed && shotId(shot) === ids[index] && fingerprint(shot) === inputs[index], "ORDER");
        const position = index + 1;
        const key = keys?.[index];
        if (key?.schemaVersion === version && "_cameraPlans" in scoped) {
          check(Array.isArray(scoped._cameraPlans)
            && digest(camera.buildNeighborContext(scoped._cameraPlans, index)) === key.neighborSha256, "NEIGHBOR");
        }
        const source = sources.get(position);
        if (source) {
          check(original(source.ref) === source.text, "CHANGED");
          completed = index;
          return {
            ...source.result,
            ...(shot._blueprint === undefined ? {} : { _blueprint: shot._blueprint }),
            ...(source.current && shot._workloomSkillPlan !== undefined ? { _workloomSkillPlan: shot._workloomSkillPlan } : {}),
          };
        }
        calls = { scope: input, id: ids[index]!, invalid: false, proof: { receipts: [] } };
      } catch (error) {
        failure = error instanceof Error ? error : new Error("MARKETING_FUSION_INPUT");
        throw failure;
      }
      const observed = calls;
      let result: unknown;
      try { result = await generating.run(observed, () => Reflect.apply(fuse, scoped, [shot, ...args])); }
      finally { calls = undefined; }
      completed = index;
      try {
        verify();
        const key = keys?.[index];
        if (key && !observed.invalid && eligible(result, ids[index]!, observed.proof)
          && isDeepStrictEqual(result._blueprint, shot._blueprint)
          && isDeepStrictEqual(result._workloomSkillPlan, shot._workloomSkillPlan)) {
          // Restore shared input references from the current authenticated card.
          const { _blueprint, ...draft } = result;
          const current = key.schemaVersion === version;
          if (current) delete draft._workloomSkillPlan;
          const resultSha256 = fingerprint(draft), proof = observed.proof;
          const text = archiveText({ key, result: draft, resultSha256, proof,
            ...(current ? { bindingSha256: fingerprint([key, resultSha256, proof]) } : {}) });
          if (text) written.push(publish(root, "fusion-" + (index + 1) + ".json", text));
        }
      } catch (error) {
        // Throw outside process, never let a persistence fault retry the paid call.
        failure = error instanceof Error ? error : new Error("MARKETING_FUSION_WRITE");
      }
      return result;
    };
    const output = await Reflect.apply(process, scoped, [cards, blueprint, { ...options, checkpointManager: undefined }]);
    if (failure) throw failure;
    verify();
    for (const ref of refs) original(ref);
    for (const ref of written) original(ref);
    for (const ref of indexed.get(input)?.written.values() ?? []) original(ref);
    return output;
  };
}
