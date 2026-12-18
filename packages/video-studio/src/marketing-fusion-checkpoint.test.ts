import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync,
  rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OpenAiCompatibleProvider } from "@workloom/base/model-router";
import { WorkloomLLMEngine, nativeReasonCompleted, type LLMReasonResult } from "./llm-adapter.js";
import { bindCinematicPlan, cinematicSkillHash, planCinematicSkills } from "./cinematic-skill-policy.js";
import {
  bindMarketingFusionCheckpoint, marketingFusionInput, recordMarketingFusionCompletion,
  resumingMarketingFusion, withMarketingFusionCheckpoint,
} from "./marketing-fusion-checkpoint.js";

const { PromptFusionAgent } = createRequire(import.meta.url)(
  "../../../vendor/supermickey/hyperreality-system/engines/production-engine/agents/prompt-fusion-agent.js");
const sha = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");
const plan = sha("bound blueprint with approved skill plan");
const roots: string[] = [];
function fresh() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "fusion-test-")));
  roots.push(root);
  mkdirSync(join(root, "native"), { mode: 0o700 });
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: false });
  vi.restoreAllMocks();
});
function refs(dir: string) {
  const native = join(dir, "native");
  const files = readdirSync(native).sort();
  const names = files.filter(file => /^[a-zA-Z0-9_-]+\.json$/u.test(file));
  expect(files).toHaveLength(names.length * 2);
  return names.map(name => {
    const path = join(native, name), data = readFileSync(path);
    expect(readFileSync(path + ".sha256", "utf8")).toBe(sha(data) + "\n");
    expect(statSync(path).mode & 0o777).toBe(0o600);
    return { path, sha256: sha(data), bytes: data.length };
  });
}

type Card = { shotId: string; duration: number; _skillContext: string };
const card = (n: number): Card => ({ shotId: "SC0" + n, duration: 5, _skillContext: "slow tilt " + n });
const cards = [card(1), card(2), card(3)];
const responseData = (id: string) => ({ shots: [{ shotId: id, fields: { scene: "棚顶逐渐开启 " + id } }] });
const draft = (shot: Card) => ({ ...shot, prompt: "镜头 " + shot.shotId, fields: { scene: "开场" }, degraded: false });

/** Exercise the real adapter's completion marker with an in-memory transport. */
async function measured(data: unknown, id = "offline-answer") {
  const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({
    id, model: "deepseek-flash", object: "chat.completion",
    choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: JSON.stringify(data) } }],
    usage: { prompt_tokens: 50, completion_tokens: 40, total_tokens: 90 },
  }));
  const engine = new WorkloomLLMEngine({ baseUrl: "https://provider.invalid", apiKey: "test-only", model: "deepseek-flash", fetchImpl });
  const response = await engine.reasonStructured("原生逐镜输入", { type: "object" });
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  expect(nativeReasonCompleted(response)).toBe(Boolean(id));
  return response;
}

type Config = Parameters<typeof withMarketingFusionCheckpoint>[0];
type Dependencies = NonNullable<Parameters<typeof bindMarketingFusionCheckpoint>[3]>;
const config = (priorDirectory?: string): Config => ({
  directory: fresh(), verify: vi.fn(),
  ...(priorDirectory ? { priorDirectory, priorFiles: refs(priorDirectory) } : {}),
});
type Generate = (shot: Card) => Promise<unknown>;
async function generate(shot: Card) {
  recordMarketingFusionCompletion(await measured(responseData(shot.shotId)));
  return draft(shot);
}
function batch(input: Config, create: Generate = generate, shots = cards, blueprintHash = plan, dependencies?: Dependencies) {
  const calls = vi.fn(create);
  const agent = {
    _currentShotIdx: -1,
    _fuseSingleShotWithDeadline: calls,
    async process(rows: Card[], _blueprint: unknown, opts: { checkpointManager?: unknown; blueprintHash: string }) {
      expect(opts.checkpointManager).toBeUndefined();
      const result = [];
      for (const [i, shot] of rows.entries()) {
        this._currentShotIdx = i;
        result.push(await this._fuseSingleShotWithDeadline(shot));
      }
      return result;
    },
  };
  const run = () => withMarketingFusionCheckpoint(input, async () => {
    bindMarketingFusionCheckpoint(agent, blueprintHash, shots, dependencies);
    return agent.process(structuredClone(shots), dependencies?.blueprint ?? {}, { checkpointManager: {}, blueprintHash });
  });
  return { run, calls, agent };
}

describe("same-attempt marketing fusion", () => {
  it("does nothing outside the active scope", () => {
    const agent = { process: vi.fn() };
    const original = agent.process;
    bindMarketingFusionCheckpoint(agent, "ignored", []);
    recordMarketingFusionCompletion({ success: false });
    expect(agent.process).toBe(original);
    expect(withMarketingFusionCheckpoint(config(), () => 42)).toBe(42);
  });

  it("persists each completed shot before the next one and retains exact bytes across repeated interruptions", async () => {
    const first = config();
    const partial = batch(first, async shot => {
      if (shot.shotId === "SC03") throw new Error("local stop");
      return generate(shot);
    });
    await expect(partial.run()).rejects.toThrow("local stop");
    const source = refs(first.directory);
    expect(source.map(x => basename(x.path))).toEqual(["fusion-1.json", "fusion-2.json"]);
    const second = config(first.directory), next = batch(second);
    expect(await next.run()).toEqual(cards.map(draft));
    expect(next.calls.mock.calls.map(([s]) => s.shotId)).toEqual(["SC03"]);
    expect(refs(second.directory).slice(0, 2).map(x => x.sha256)).toEqual(source.map(x => x.sha256));
    const third = config(second.directory), final = batch(third);
    expect(await final.run()).toEqual(cards.map(draft));
    expect(final.calls).not.toHaveBeenCalled();
    expect(refs(third.directory)).toHaveLength(3);
  });

  it("replays only verified shots around a gap", async () => {
    const first = config();
    await batch(first, async s => ({ ...await generate(s), degraded: s.shotId === "SC02" })).run();
    expect(refs(first.directory).map(x => basename(x.path))).toEqual(["fusion-1.json", "fusion-3.json"]);
    const replay = batch(config(first.directory));
    expect(await replay.run()).toEqual(cards.map(draft));
    expect(replay.calls.mock.calls.map(([s]) => s.shotId)).toEqual(["SC02"]);
  });

  it.each(["v1", "v2"])("runs the native loop, retaining the original draft on measured guard rejection (%s)", async version => {
    const first = version === "v1" ? config() : current();
    const execute = (input: Config) => withMarketingFusionCheckpoint(input, async () => {
      const original = new PromptFusionAgent({ llmTimeout: 45_000 });
      const scoped = Object.create(original);
      const calls = vi.fn(async (_prompt: string, schema: { shots?: Array<{ fields: Record<string, string> }> }) => {
        const fields = schema.shots?.[0]?.fields;
        const data = fields ? { shots: [{ shotId: "SC01", fields: Object.fromEntries(Object.keys(fields)
          .map(key => [key, "天文观测台镜头细节".repeat(32)])) }] } : { prompt: "过短", actions: [] };
        const result = await measured(data);
        recordMarketingFusionCompletion(result);
        return { result: result.data, degraded: false };
      });
      scoped._callLLM = calls;
      scoped._semanticPass = Object.create(original._semanticPass);
      scoped._semanticPass.callLLM = (...args: unknown[]) => scoped._callLLM(...args);
      const load = vi.spyOn(original, "_loadSubCheckpoint");
      bindMarketingFusionCheckpoint(scoped, plan, [card(1)], version === "v1" ? undefined : route());
      const result = await scoped.process([card(1)], {}, { checkpointManager: {}, blueprintHash: plan });
      expect(result.stats).toMatchObject({ total: 1, success: 1, failed: 0 });
      expect(load).not.toHaveBeenCalled();
      expect(result.shots[0].semanticRefinement).toMatchObject({ applied: false, fallbackReason: expect.stringMatching(/^守卫拦截/u) });
      expect(result.shots[0].prompt).not.toBe("过短");
      expect(result.shots[0].degraded).toBe(false);
      return { calls, result };
    });
    const initial = await execute(first);
    expect(initial.calls).toHaveBeenCalledTimes(2);
    expect(refs(first.directory)).toHaveLength(1);
    const replay = await execute(version === "v1" ? config(first.directory) : current(first.directory));
    expect(replay.calls).not.toHaveBeenCalled();
    expect(replay.result).toEqual(initial.result);
  });

  it.each(["blueprint", "skills", "duration", "order", "no ledger"] as const)("does not adopt stale evidence (%s)", async change => {
    const first = config();
    await batch(first).run();
    const next = config(first.directory);
    const shots = structuredClone(cards);
    if (change === "skills") shots[0]!._skillContext = "固定机位";
    if (change === "duration") shots[0]!.duration++;
    if (change === "order") shots.reverse();
    if (change === "no ledger") delete next.priorFiles;
    const replay = batch(next, generate, shots, change === "blueprint" ? sha("new blueprint") : plan);
    await replay.run();
    expect(replay.calls).toHaveBeenCalledTimes(3);
  });

  it.each(["no marker", "counterfeit", "missing response id", "wrong id", "fenced", "degraded", "partial",
    "guard without second call", "empty fields", "error", "credentials", "fill only"] as const)(
    "does not retain or retry a non-reusable result (%s)", async issue => {
      const root = config();
      const one = batch(root, async shot => {
        const data = issue === "fill only" ? { fields: { scene: "local" } } : responseData(issue === "wrong id" ? "wrong" : shot.shotId);
        const answer: LLMReasonResult = await measured(data, issue === "missing response id" ? "" : "offline-answer");
        if (issue === "fenced") answer.content = "invalid json";
        if (issue !== "no marker") recordMarketingFusionCompletion(issue === "counterfeit" ? { ...answer } : answer);
        return { ...draft(shot), degraded: issue === "degraded",
          ...(issue === "error" ? { error: "timeout" } : {}),
          ...(issue === "empty fields" ? { fields: {} } : {}),
          ...(issue === "credentials" ? { agentConfig: { local: true } } : {}),
          ...(issue === "partial" ? { degradedFields: ["scene"] } : {}),
          ...(issue === "guard without second call" ? { semanticRefinement: { applied: false, fallbackReason: "守卫拦截(1项):过短" } } : {}),
        };
      }, [card(1)]);
      await one.run();
      expect(one.calls).toHaveBeenCalledTimes(1);
      expect(refs(root.directory)).toHaveLength(0);
    });

  it.each(["sha", "sidecar", "links", "symlink", "size", "scope", "duplicate", "digest and sidecar", "path", "output link"] as const)(
    "rejects changed evidence before invoking a model (%s)", async issue => {
      const first = config();
      await batch(first, generate, [card(1)]).run();
      const next = config(first.directory), ref = next.priorFiles![0]!;
      const file = ref.path;
      if (issue === "sha") ref.sha256 = sha("replaced");
      if (issue === "sidecar") writeFileSync(file + ".sha256", sha("incorrect") + "\n");
      if (issue === "links") linkSync(file, join(first.directory, "link"));
      if (issue === "symlink") { renameSync(file, file + ".old"); symlinkSync(file + ".old", file); }
      if (issue === "size") ref.bytes = 1;
      if (issue === "scope") next.priorDirectory = fresh();
      if (issue === "duplicate") next.priorFiles!.push(ref);
      if (issue === "digest and sidecar") {
        const changed = readFileSync(file, "utf8").replace("镜头", "坏稿");
        writeFileSync(file, changed);
        writeFileSync(file + ".sha256", sha(changed) + "\n");
      }
      if (issue === "path") ref.path = join(first.directory, "fusion-1.json");
      if (issue === "output link") {
        const target = join(next.directory, "native");
        renameSync(target, target + ".old");
        symlinkSync(target + ".old", target);
      }
      const replay = batch(next, generate, [card(1)]);
      await expect(replay.run()).rejects.toThrow();
      expect(replay.calls).not.toHaveBeenCalled();
    });

  it("refuses duplicate IDs, stale scope and reuse of output files", async () => {
    await expect(batch(config(), generate, [card(1), card(1)]).run()).rejects.toThrow("DUPLICATE");
    const first = config();
    await batch(first, generate, [card(1)]).run();
    const stored = refs(first.directory);
    const repeat = batch(first);
    await expect(repeat.run()).rejects.toThrow("EXISTS");
    expect(repeat.calls).not.toHaveBeenCalled();
    expect(refs(first.directory)).toEqual(stored);
    const invalid = config(first.directory);
    invalid.verify = () => { throw new Error("scope changed"); };
    await expect(batch(invalid).run()).rejects.toThrow("scope changed");
  });

  it("does not overwrite or retry after a concurrent publish", async () => {
    const first = config(), path = join(first.directory, "native", "fusion-1.json");
    const run = batch(first, async shot => {
      writeFileSync(path, "reserved", { flag: "wx" });
      return generate(shot);
    }, [card(1)]);
    await expect(run.run()).rejects.toThrow("EEXIST");
    expect(run.calls).toHaveBeenCalledTimes(1);
    expect(readFileSync(path, "utf8")).toBe("reserved");
  });

  it("keeps later verified shots when another interruption happens at the first gap", async () => {
    const first = config();
    await batch(first, async shot => shot.shotId === "SC01" ? draft(shot) : generate(shot)).run();
    const second = config(first.directory);
    await expect(batch(second, async () => { throw new Error("interrupted again"); }).run()).rejects.toThrow("interrupted again");
    expect(refs(second.directory).map(x => basename(x.path))).toEqual(["fusion-2.json", "fusion-3.json"]);
    const last = batch(config(second.directory));
    expect(await last.run()).toEqual(cards.map(draft));
    expect(last.calls).toHaveBeenCalledTimes(1);
  });

  it("rebinds an inherited blueprint from the current hash-matching input without copying it to every file", async () => {
    const first = config();
    const shots = [{ ...card(1), _blueprint: { config: { scene: "private upstream text" } } }];
    const before = await batch(first, generate, shots).run();
    const ref = refs(first.directory)[0]!;
    expect(readFileSync(ref.path, "utf8")).not.toContain("private upstream text");
    const restored = batch(config(first.directory), generate, shots);
    expect(await restored.run()).toEqual(before);
    expect(restored.calls).not.toHaveBeenCalled();
    shots[0]!._blueprint.config.scene = "revised";
    const after = batch(config(first.directory), generate, shots);
    await after.run();
    expect(after.calls).toHaveBeenCalledTimes(1);
  });

  it("does not reuse a completion object from another execution", async () => {
    const same = await measured(responseData("SC01"));
    const old = config(), next = config();
    for (const result of [old, next]) {
      await batch(result, async shot => {
        recordMarketingFusionCompletion(same);
        return draft(shot);
      }, [card(1)]).run();
    }
    expect(refs(old.directory)).toHaveLength(1);
    expect(refs(next.directory)).toHaveLength(0);
  });

  it("fails closed when a verified source changes mid-process", async () => {
    const first = config();
    await batch(first, async shot => shot.shotId === "SC01" ? draft(shot) : generate(shot)).run();
    const next = config(first.directory);
    const replay = batch(next, async shot => {
      writeFileSync(next.priorFiles![0]!.path, "{}");
      return generate(shot);
    });
    await expect(replay.run()).rejects.toThrow("DIGEST");
    expect(replay.calls).toHaveBeenCalledTimes(1);
  });

  it.each(["applied", "rule", "different", "network", "missing", "degraded"] as const)(
    "requires both measured sources and the matching selected draft for refinement (%s)", async mode => {
      const input = config();
      const owner = {
        _currentShotIdx: 0,
        async process(shots: Card[], _blueprint: unknown, _options: unknown) {
          return this._fuseSingleShotWithDeadline(shots[0]!);
        },
        async _callLLM() {
          const response = await measured({ prompt: "精炼稿", actions: [] });
          if (mode !== "missing") recordMarketingFusionCompletion(response);
          return { result: response.data, degraded: mode === "degraded" };
        },
        async _finalizeShotResult(_shot: Card, original: ReturnType<typeof draft>) {
          await this._callLLM();
          const applied = mode === "applied";
          return { ...original, prompt: applied ? "精炼稿" : mode === "different" ? "异稿" : original.prompt,
            semanticRefinement: { applied, actions: [], fallbackReason: applied ? null
              : mode === "network" ? "LLM调用异常:timeout" : "守卫拦截(2项):台词过长" } };
        },
        async _fuseSingleShotWithDeadline(shot: Card) {
          const original = await generate(shot);
          return this._finalizeShotResult(shot, original);
        },
      };
      await withMarketingFusionCheckpoint(input, async () => {
        bindMarketingFusionCheckpoint(owner, plan, [card(1)]);
        await owner.process([card(1)], {}, { blueprintHash: plan });
      });
      expect(refs(input.directory)).toHaveLength(mode === "applied" || mode === "rule" ? 1 : 0);
    });

  it("isolates simultaneous attempts with the same shot ids", async () => {
    const a = config(), b = config();
    const jobs = [a, b].map((input, n) => batch(input, async shot => ({ ...await generate(shot), prompt: "film-" + n })));
    await Promise.all(jobs.map(j => j.run()));
    for (const [n, input] of [a, b].entries()) {
      const replay = batch(config(input.directory));
      expect((await replay.run()).map(s => (s as { prompt: string }).prompt)).toEqual(cards.map(() => "film-" + n));
      expect(replay.calls).not.toHaveBeenCalled();
    }
  });
});

function current(prior?: string, ...history: string[]): Config {
  return {
    ...config(prior),
    scope: { tenantId: "tenant", workspaceId: "studio", projectId: "film", runId: "run", attempt: 2 },
    priorGroups: history.map(priorDirectory => ({ priorDirectory, priorFiles: refs(priorDirectory) })),
  };
}

function route(blueprint: unknown = {}): Dependencies {
  return { blueprint, policy: { phase: "fusion-test", g1: sha("dossier") },
    registryHash: sha("cards"), model: sha("approved model and route") };
}

describe("verified inputs to marketing fusion", () => {
  const identity = () => ({ modelSha256: sha("route and G4"), requestSha256: sha("complete request") });
  const before = async (input: Config, agent = "SceneDesignAgent") => withMarketingFusionCheckpoint(input, async () => {
    const slot = marketingFusionInput(agent, identity);
    expect(slot?.record).toBeTypeOf("function");
    slot!.record!(await measured(responseData("S01")));
  });

  it.each(["SceneDesignAgent", "OpeningDesignAgent", "OpeningCinematicAgent", "VisualLanguageAgent",
    "AudioDesignAgent", "ContinuityReviewAgent", "CinematicSkillSelection"])(
    "rechecks one %s answer through multiple interruptions without turning it into a shot or a new completion", async agent => {
      const first = current();
      await before(first, agent);
      const oldest = refs(first.directory);
      expect(oldest.map(ref => basename(ref.path))).toEqual([expect.stringMatching(/^fusion-input-[a-f0-9]{64}\.json$/u)]);
      const second = current(first.directory);
      await withMarketingFusionCheckpoint(second, async () => {
        expect(resumingMarketingFusion()).toBe(true);
        const slot = marketingFusionInput(agent, identity);
        expect(slot?.data).toEqual(responseData("S01"));
        expect(slot?.record).toBeUndefined();
        expect(slot!.data).not.toHaveProperty("usage");
        expect(slot!.data).not.toHaveProperty("success");
        const { agent: receiver, calls } = batch(second);
        bindMarketingFusionCheckpoint(receiver, plan, cards, route());
        await receiver.process(cards, {}, { checkpointManager: {}, blueprintHash: plan });
        expect(calls.mock.calls.map(([shot]) => shot.shotId)).toEqual(cards.map(shot => shot.shotId));
      });
      expect(refs(second.directory)).toHaveLength(4);
      const third = current(second.directory, first.directory);
      expect(await withMarketingFusionCheckpoint(third, () => marketingFusionInput(agent, identity)?.data)).toEqual(responseData("S01"));
      expect(refs(third.directory)[0]?.sha256).toBe(oldest[0]!.sha256);
      expect(resumingMarketingFusion()).toBe(false);
    });

  it("pins the actual structured transport input, independently of the remaining live deadline", async () => {
    const bodies: string[] = [];
    const fetchImpl: typeof fetch = async (_url, init) => {
      bodies.push(String(init?.body));
      return Response.json({ id: "upstream-1", model: "deepseek-flash",
        choices: [{ finish_reason: "stop", message: { content: JSON.stringify(responseData("S01")) } }],
        usage: { prompt_tokens: 100, completion_tokens: 24, total_tokens: 124 } });
    };
    const engine = () => {
      const options = { baseUrl: "https://provider.invalid", apiKey: "test-only", fetchImpl };
      const provider = new OpenAiCompatibleProvider("deepseek-flash", options);
      return new WorkloomLLMEngine({ ...options, model: provider.modelId, router: {
        forceModel: provider.modelId, providers: new Map([[provider.modelId, provider]]),
        sink: { recordModelTrace: async () => undefined, recordCircuitBreak: async () => undefined,
          recordDegradation: async () => undefined },
      } });
    };
    const call = (input: Config, timeoutMs: number, prompt = "approved shot", field = "scene") =>
      withMarketingFusionCheckpoint(input, async () => {
        const llm = engine();
        const schema = { shotId: "S01", field };
        const slot = marketingFusionInput("SceneDesignAgent", () => ({
          modelSha256: llm.marketingFusionRouteSha256(),
          requestSha256: llm.structuredReviewInputSha256(prompt, schema, {}),
        }));
        if (slot?.data) return slot.data;
        const response = await llm.reasonStructured(prompt, schema, { timeoutMs, signal: AbortSignal.timeout(timeoutMs) });
        slot?.record?.(response);
        return response.data;
      });
    const first = current();
    expect(await call(first, 80_000)).toEqual(responseData("S01"));
    expect(await call(current(first.directory), 60_000)).toEqual(responseData("S01"));
    expect(bodies).toHaveLength(1);
    await call(current(first.directory), 80_000, "revised shot");
    await call(current(first.directory), 80_000, "approved shot", "audio");
    expect(bodies).toHaveLength(3);
  });

  it("does not import across runs, models, agent roles, unknown hosts or altered requests", async () => {
    const first = current();
    await before(first);
    const next = current(first.directory);
    withMarketingFusionCheckpoint(next, () => {
      expect(marketingFusionInput("SceneDesignAgent", () => ({ ...identity(), modelSha256: sha("different") }))?.data).toBeUndefined();
      expect(marketingFusionInput("SceneDesignAgent", () => ({ ...identity(), requestSha256: sha("different") }))?.data).toBeUndefined();
      expect(marketingFusionInput("VisualLanguageAgent", identity)?.data).toBeUndefined();
      expect(marketingFusionInput("SceneDesignAgent", () => ({}))).toBeUndefined();
      expect(marketingFusionInput("PromptFusionAgent", identity)).toBeUndefined();
    });
    next.scope!.runId = "other-run";
    withMarketingFusionCheckpoint(next, () => expect(marketingFusionInput("SceneDesignAgent", identity)?.data).toBeUndefined());
    expect(refs(next.directory)).toEqual([]);
  });

  it("rejects changed authority after dispatch and never records an unmeasured, copied or credential-bearing result", async () => {
    const next = current();
    await withMarketingFusionCheckpoint(next, async () => {
      let modelSha256 = identity().modelSha256;
      const read = () => marketingFusionInput("AudioDesignAgent", () => ({ ...identity(), modelSha256 }))!;
      read().record!({ success: true, data: { audio: "unmeasured" } });
      read().record!({ ...await measured({ audio: "copied" }) });
      read().record!(await measured({ authorization: "private" }));
      const slot = read();
      const answer = await measured({ audio: "measured" });
      modelSha256 = sha("swapped");
      expect(() => slot.record!(answer)).toThrow("MARKETING_FUSION_INPUT_CHANGED");
    });
    expect(refs(next.directory)).toEqual([]);
  });

  it("rejects an altered historical input before serving the first matching request", async () => {
    const first = current(), middle = current();
    await before(first); await before(middle);
    const saved = refs(first.directory)[0]!;
    const data = JSON.parse(readFileSync(saved.path, "utf8"));
    data.data = { shots: ["altered"] };
    const body = JSON.stringify(data);
    writeFileSync(saved.path, body);
    writeFileSync(saved.path + ".sha256", sha(body) + "\n");
    const next = current(middle.directory, first.directory);
    expect(() => withMarketingFusionCheckpoint(next, () => marketingFusionInput("SceneDesignAgent", identity)))
      .toThrow("MARKETING_FUSION_INPUT_SNAPSHOT");
    expect(refs(next.directory)).toEqual([]);
  });
});

function film(input: Config, shots = cards, deps = route(), create: Generate = generate) {
  const blueprintHash = cinematicSkillHash({ ...deps, shots });
  return batch(input, create, shots, blueprintHash, deps);
}

describe("scoped per-shot marketing fusion v2", () => {
  it.each(["v1", "v2", "older v1", "older v2", "unknown route", "reordered", "one matching slot"])(
    "stops before the first gap when a same-attempt paid draft predates design policy (%s)", async scenario => {
      const v1 = scenario.includes("v1");
      const first = v1 ? config() : current();
      const deps = route(), policy = { version: "workloom.phase3-fusion/v2" };
      const original = cinematicSkillHash({ policy: policy.version, blueprint: deps.blueprint, registryHash: deps.registryHash, shots: cards });
      const old = batch(first, async shot => shot.shotId === "SC02" ? generate(shot) : draft(shot),
        cards, original, v1 ? undefined : { ...deps, policy });
      await old.run();
      const saved = refs(first.directory);
      expect(saved.map(ref => basename(ref.path))).toEqual(["fusion-2.json"]);
      const design = "workloom.design-continuity/v1";
      const updated = scenario === "reordered" ? [card(2), card(3), card(1)] : cards;
      const nextHash = cinematicSkillHash({ policy: policy.version, design, blueprint: deps.blueprint, registryHash: deps.registryHash, shots: updated });
      const changed = { ...deps, policy: { ...policy, design } };
      if (scenario === "unknown route") changed.model = undefined;
      const intermediate = current();
      if (scenario === "one matching slot") {
        await batch(intermediate, async shot => shot.shotId === "SC01" ? generate(shot) : draft(shot),
          cards, nextHash, changed).run();
      }
      const next = scenario.startsWith("older") || scenario === "one matching slot"
        ? current(intermediate.directory, first.directory) : current(first.directory);
      const replay = batch(next, generate, updated, nextHash, changed);
      await expect(replay.run()).rejects.toMatchObject({
        name: "CinematicSkillError", code: "MARKETING_FUSION_POLICY_CHANGED", status: "unverified",
        message: expect.stringMatching(/回执.*预算.*重编/u),
      });
      expect(replay.calls).not.toHaveBeenCalled();
      expect(refs(next.directory)).toEqual([]);
      expect(refs(first.directory)).toEqual(saved);
    });

  it("replays verified replacements even when a superseded draft has an older policy", async () => {
    const old = current(), newer = current(), deps = route();
    await film(old).run();
    deps.policy = { phase: "fusion-test", g1: sha("dossier"), design: "workloom.design-continuity/v1" };
    await film(newer, cards, deps, async shot => ({ ...await generate(shot), prompt: "新版" })).run();
    const next = current(newer.directory, old.directory), replay = film(next, cards, deps);
    expect(await replay.run()).toMatchObject(cards.map(() => ({ prompt: "新版" })));
    expect(replay.calls).not.toHaveBeenCalled();
    expect(refs(next.directory).map(ref => ref.sha256)).toEqual(refs(newer.directory).map(ref => ref.sha256));
  });

  it("preserves integrity failures ahead of drift diagnostics and never enters the native retry loop", async () => {
    const prior = current(), older = current();
    await film(prior).run();
    await film(older).run();
    const scoped = Object.create(new PromptFusionAgent({ llmTimeout: 45_000 }));
    const loop = vi.fn(scoped.process), model = vi.fn(async () => { throw new Error("unexpected dispatch"); });
    scoped.process = loop;
    scoped._callLLM = model;
    const next = current(prior.directory, older.directory);
    next.priorGroups![0]!.priorFiles[0]!.sha256 = sha("tampered");
    const invoke = (input: Config) => withMarketingFusionCheckpoint(input, async () => {
      const receiver = Object.create(scoped);
      bindMarketingFusionCheckpoint(receiver, plan, cards, { ...route(), policy: { design: "revised" } });
      return receiver.process(cards, {}, { blueprintHash: plan });
    });
    await expect(invoke(next)).rejects.toThrow("MARKETING_FUSION_DIGEST");
    await expect(invoke(current(prior.directory))).rejects.toThrow("MARKETING_FUSION_POLICY_CHANGED");
    expect(loop).not.toHaveBeenCalled();
    expect(model).not.toHaveBeenCalled();
  });

  it("does not import a foreign attempt or treat its policy as a conflict in the current attempt", async () => {
    const first = current();
    await film(first).run();
    const next = current(first.directory);
    next.scope!.attempt++;
    const replay = film(next, cards, { ...route(), policy: { design: "revised" } });
    await replay.run();
    expect(replay.calls).toHaveBeenCalledTimes(cards.length);
  });

  it.each(["duration", "skills", "dialogue", "composition", "movement", "transition", "shadowed movement"])(
    "only invalidates the changed card and consumers of its effective neighbor text (%s)", async change => {
      const original = [1, 2, 3, 4, 5].map(n => ({
        ...card(n), dialogue: "台词", cameraString: "缓推", fields: { camera_movement: "固定", composition: "远景", transition: "硬切" },
      }));
      const first = current();
      await film(first, original).run();
      const updated = structuredClone(original), middle = updated[2]!;
      if (change === "duration") middle.duration++;
      if (change === "skills") middle._skillContext = "俯拍";
      if (change === "dialogue") middle.dialogue = "原地转身";
      if (change === "composition") middle.fields.composition = "近景";
      if (change === "movement") middle.fields.camera_movement = "拉远";
      if (change === "transition") middle.fields.transition = "淡入";
      if (change === "shadowed movement") middle.cameraString = "平移";
      const next = current(first.directory);
      const replay = film(next, updated);
      expect(await replay.run()).toEqual(updated.map(draft));
      const changed = ["composition", "movement", "transition"].includes(change) ? ["SC02", "SC03", "SC04"] : ["SC03"];
      expect(replay.calls.mock.calls.map(([s]) => s.shotId)).toEqual(changed);
      const old = refs(first.directory);
      for (const [i, ref] of refs(next.directory).entries()) {
        if (!changed.includes(updated[i]!.shotId)) expect(ref.sha256).toBe(old[i]!.sha256);
      }
    });

  it("projects each shared scene and rebinds the current native skill-plan hash", async () => {
    const start = current();
    const produce = async (input: Config, revision: string, g4Hash = sha("approved")) => {
      const blueprint = {
        timestamp: revision, config: { aspectRatio: "16:9", content_theme: "天文台开放日" },
        scenes: cards.map((s, i) => ({ scene_id: s.shotId, setting: i === 1 ? revision : "展厅" })),
        dialogues: [{ scene_id: "SC02", text: revision }],
        _workloomProductionAuthority: {
          schemaVersion: "workloom.production-authority/v1", hash: sha("diagnostic " + revision),
          scope: input.scope, profile: { titleCard: false }, g4Hash,
        },
      };
      const deps = route(blueprint);
      const source = cards.map(({ shotId, duration }) => ({ shotId, duration, _blueprint: blueprint }));
      const plans = await planCinematicSkills(source, blueprint, {
        assignFilmDirector: () => ({ director: "", source: "default" }),
        normalizeShotMeta: () => ({}), matchSkillsV2: () => [],
        buildSkillContextText: () => "", getSkillQCBlocks: () => [],
      }, { registryHash: deps.registryHash });
      const bound = source.map(s => bindCinematicPlan(s, plans.get(s.shotId)!) as Card);
      const replay = film(input, bound, deps);
      expect(await replay.run()).toEqual(bound.map(draft));
      return replay.calls.mock.calls.map(([s]) => s.shotId);
    };
    expect(await produce(start, "初稿")).toHaveLength(3);
    const next = current(start.directory);
    expect(await produce(next, "修订")).toEqual(["SC02"]);
    expect(await produce(current(next.directory), "修订", sha("new approved content"))).toHaveLength(3);
    const text = readFileSync(refs(next.directory)[0]!.path, "utf8");
    expect(text).not.toContain("天文台开放日");
    expect(text).not.toContain("sourceHash");
    expect(JSON.parse(text).key).toMatchObject({ schemaVersion: "workloom.marketing-fusion/v2", shotId: "SC01" });
  });

  it.each(["tenantId", "workspaceId", "projectId", "runId", "attempt", "model", "registry", "policy",
    "configuration", "character", "unknown model", "no scope"] as const)("refuses a different %s", async field => {
    const first = current();
    const deps = route({ config: { aspectRatio: "16:9" }, character_system: { characters: [{ name: "甲" }] } });
    await film(first, cards, deps).run();
    const next = current(first.directory);
    if (field === "attempt") next.scope!.attempt++;
    else if (field === "model") deps.model = sha("other route");
    else if (field === "registry") deps.registryHash = sha("new quarantine");
    else if (field === "policy") deps.policy = { phase: "fusion-test", g1: sha("changed dossier") };
    else if (field === "configuration") (deps.blueprint as { config: { aspectRatio: string } }).config.aspectRatio = "9:16";
    else if (field === "character") (deps.blueprint as { character_system: unknown }).character_system = { characters: [{ name: "乙" }] };
    else if (field === "unknown model") deps.model = undefined;
    else if (field === "no scope") delete next.scope;
    else next.scope![field] = "different";
    const replay = film(next, cards, deps);
    if (field === "policy" || field === "registry") {
      await expect(replay.run()).rejects.toThrow("MARKETING_FUSION_POLICY_CHANGED");
      expect(replay.calls).not.toHaveBeenCalled();
      expect(refs(next.directory)).toEqual([]);
      return;
    }
    await replay.run();
    expect(replay.calls).toHaveBeenCalledTimes(3);
    expect(refs(next.directory)).toHaveLength(field === "unknown model" || field === "no scope" ? 0 : 3);
  });

  it("walks past gaps and misses across interruptions, preserving the newest matching bytes per position", async () => {
    const first = current();
    await film(first, cards, route(), async s => s.shotId === "SC03" ? draft(s)
      : { ...await generate(s), prompt: "first " + s.shotId }).run();
    const second = current(first.directory);
    const changed = structuredClone(cards);
    changed[0]!.duration++;
    await film(second, changed, route(), async s => ({ ...await generate(s), prompt: "second " + s.shotId })).run();
    const third = current(second.directory, first.directory);
    await film(third, cards, route(), async s => ({ ...await generate(s), prompt: "third " + s.shotId })).run();
    const fourth = current(undefined, third.directory, second.directory, first.directory);
    const replay = film(fourth);
    expect(await replay.run()).toMatchObject([
      { prompt: "first SC01" }, { prompt: "first SC02" }, { prompt: "second SC03" },
    ]);
    expect(replay.calls).not.toHaveBeenCalled();
    const interrupted = current(fourth.directory);
    const revised = structuredClone(cards);
    revised[0]!.duration++;
    await expect(film(interrupted, revised, route(), async () => { throw new Error("local stop"); }).run())
      .rejects.toThrow("local stop");
    expect(refs(interrupted.directory).map(x => basename(x.path))).toEqual(["fusion-2.json", "fusion-3.json"]);
    const last = film(current(interrupted.directory, fourth.directory, second.directory), revised);
    expect(await last.run()).toMatchObject([{ prompt: "second SC01" }, { prompt: "first SC02" }, { prompt: "second SC03" }]);
    expect(last.calls).not.toHaveBeenCalled();
  });

  it("chooses the newest matching source when two independent drafts are valid", async () => {
    const older = current(), newer = current();
    for (const [name, target] of [["older", older], ["newer", newer]] as const) {
      await film(target, cards, route(), async s => ({ ...await generate(s), prompt: name })).run();
    }
    const replay = film(current(newer.directory, older.directory));
    expect(await replay.run()).toMatchObject(cards.map(() => ({ prompt: "newer" })));
    expect(replay.calls).not.toHaveBeenCalled();
  });

  it.each(["stale sha", "sidecar", "duplicate group", "out-of-root", "key", "proof", "size"])(
    "rejects corrupted older evidence even if every slot is already filled (%s)", async issue => {
      const older = current(), newer = current();
      await film(older).run();
      await film(newer).run();
      const next = current(newer.directory, older.directory);
      const group = next.priorGroups![0]!, ref = group.priorFiles[0]!;
      if (issue === "stale sha") ref.sha256 = sha("stale");
      if (issue === "sidecar") writeFileSync(ref.path + ".sha256", sha("tampered") + "\n");
      if (issue === "duplicate group") next.priorGroups!.push(group);
      if (issue === "out-of-root") group.priorDirectory = fresh();
      if (issue === "size") ref.bytes = 1;
      if (issue === "key" || issue === "proof") {
        const copy = JSON.parse(readFileSync(ref.path, "utf8"));
        if (issue === "key") copy.key.shotSha256 = sha("other shot");
        if (issue === "proof") copy.proof.receipts[0] = copy.proof.primary = sha("other proof");
        const text = JSON.stringify(copy);
        writeFileSync(ref.path, text);
        ref.sha256 = sha(text);
        ref.bytes = Buffer.byteLength(text);
        writeFileSync(ref.path + ".sha256", ref.sha256 + "\n");
      }
      const replay = film(next);
      await expect(replay.run()).rejects.toThrow();
      expect(replay.calls).not.toHaveBeenCalled();
      expect(refs(next.directory)).toEqual([]);
    });

  it("keeps legacy evidence exact, byte-for-byte, never upgrading it or applying partial matching", async () => {
    const first = config();
    await batch(first).run();
    const second = current(first.directory);
    const same = batch(second, generate, cards, plan, route());
    await same.run();
    expect(same.calls).not.toHaveBeenCalled();
    expect(refs(second.directory).map(r => r.sha256)).toEqual(refs(first.directory).map(r => r.sha256));
    const changed = structuredClone(cards);
    changed[1]!.duration++;
    const partial = batch(current(first.directory), generate, changed, plan, route());
    await partial.run();
    expect(partial.calls).toHaveBeenCalledTimes(3);
    const older = batch(current(undefined, first.directory), generate, cards, plan, route());
    await older.run();
    expect(older.calls).toHaveBeenCalledTimes(3);
  });

  it.each(["meter", "copy", "rewritten", "unverified receipt", "credential", "redaction", "wrong slot"])(
    "never persists or retries a draft with invalid evidence (%s)", async issue => {
      const root = current();
      const job = film(root, [card(1)], route(), async shot => {
        const response = await measured(responseData(issue === "wrong slot" ? "SC02" : shot.shotId));
        if (issue === "meter") response.usage = undefined;
        if (issue === "rewritten") {
          response.data = { ...responseData(shot.shotId), extra: "changed" };
          response.content = JSON.stringify(response.data);
        }
        recordMarketingFusionCompletion(issue === "copy" ? { ...response } : response);
        return {
          ...draft(shot),
          ...(issue === "unverified receipt" ? { receiptUnverified: true } : {}),
          ...(issue === "credential" ? { nested: { refreshToken: shot.shotId } } : {}),
          ...(issue === "redaction" ? { prompt: "[redacted]" } : {}),
        };
      });
      await job.run();
      expect(job.calls).toHaveBeenCalledTimes(1);
      expect(refs(root.directory)).toHaveLength(0);
    });

  it("stops if the approved dependencies change in flight, without retrying the charge", async () => {
    const next = current(), deps = route();
    const replay = film(next, cards, deps, async shot => {
      const response = await generate(shot);
      deps.model = sha("substituted");
      return response;
    });
    await expect(replay.run()).rejects.toThrow("MARKETING_FUSION_DEPENDENCIES");
    expect(replay.calls).toHaveBeenCalledTimes(1);
    expect(refs(next.directory)).toHaveLength(0);
  });
});
