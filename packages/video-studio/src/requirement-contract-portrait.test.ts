import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OpenAiCompatibleProvider, resetCircuit } from "@workloom/base/model-router";
import { WorkloomLLMEngine } from "./llm-adapter.js";
import { installRequirementContractBridge, withRequirementContractScope } from "./requirement-contract-bridge.js";
import { requirementHash, type RequirementRecord as Row } from "./requirement-contract.js";

// Use the actual vendor's four serial agents and their closed-over schemas, with no external calls.
const { RequirementDiscoveryEngine } = createRequire(import.meta.url)(
  "../../../vendor/supermickey/hyperreality-system/engines/requirement-discovery-engine.js",
) as { RequirementDiscoveryEngine: {
  new(options: Row): { discover(input: Row): Promise<Row>; agents: Record<string, Row> };
  prototype: Row;
} };
const pin = "a".repeat(64);
function fixture(tag = "A") {
  const profile = { profilePath: "fixture.json", profileSha256: "b".repeat(64), registrySha256: "c".repeat(64) };
  const identity = { id: "actor-" + tag, name: "测试人物" + tag };
  const person = { ...identity, role: "主角", kind: "authorized-real", authorization: { status: "real-authorized" },
    builtinCharacterSource: profile };
  const metadata = {
    pipelineRoute: { kind: "narrative" }, customerOriginalIntent: "原始诉求-" + tag,
    brief: { videoModelId: "happywan", character: identity.id, constraints: { portraitReuseSha256: pin }, duration: 30 },
    builtinCharacterSelection: { schemaVersion: "workloom.video-character-selection/v1", mode: "builtin",
      characters: [{ ...identity, ...profile, source: "builtin" }], registrySha256: profile.registrySha256 },
    characters: [person],
  };
  const input = { theme: "测试上游-" + tag, type: "叙事", duration_sec: 30, description: "G2内容-" + tag,
    dialogue_requirement: "本次发声要求-" + tag, special_notes: "本次备注-" + tag, _originalStoryText: "原始故事-" + tag };
  const node = (suffix: string) => ({
    duration: 15, purpose: "本次模拟场景的完整目的-" + tag + suffix, keyElements: ["模拟元素"],
    productionContract: { props: [{ name: "模拟道具", description: "模拟道具的用途" }],
      actions: [{ actorId: identity.id, description: "此处用于核对本次场景的动作" }] },
  });
  const scene = { opening: node("前"), scenes: [], ending: node("后"), totalDuration: 30, sceneCount: 2 };
  const prompts: string[] = [];
  const references = { filmReferences: [] as Row[], adReferences: [], styleReferences: ["测试手法一", "测试手法二"] };
  const model = {
    _extractJsonObject: (text: string) => text,
    async reason(prompt: string) {
      prompts.push(prompt);
      return { success: true, content: JSON.stringify(scene) };
    },
    async reasonStructured(prompt: string, schema: { properties: Row }) {
      prompts.push(prompt);
      const data = schema.properties.primaryAudience
        ? { primaryAudience: { ageRange: "18-24", gender: "all", interestTags: ["兴趣一", "兴趣二"], consumptionLevel: "medium" },
          emotionTriggers: ["推测一", "推测二"], contentExpectations: ["期望一", "期望二"] }
        : schema.properties.technicalRisks
          ? { technicalRisks: [{ risk: "测试风险", level: "medium", impact: "测试影响" }],
            businessConstraints: ["测试约束"], mitigationSuggestions: ["测试建议"] }
          : references;
      return { success: true, data: structuredClone(data) };
    },
  };
  // First use of the real router also loads its provider modules. Keep
  // that cold start within the test runner's own deadline on busy workers.
  const engine = new RequirementDiscoveryEngine({ llmEngine: model, agentTimeoutMs: 5_000 });
  const run = () => withRequirementContractScope(metadata, () => engine.discover(input));
  return { metadata, input, scene, prompts, references, engine, run };
}

const target = {
  _convertDiscoveryToRequirementList: vi.fn(async (..._args: unknown[]) => ({ keyPoints: [] })),
  _renderRequirementContract: vi.fn((..._args: unknown[]) => "native report"),
};
let dispose: () => void;
beforeEach(() => {
  vi.stubEnv("HR_REAL_PORTRAIT_MANIFEST_SHA256", pin);
  dispose = installRequirementContractBridge(target, RequirementDiscoveryEngine.prototype);
});
afterEach(() => {
  dispose();
  resetCircuit("preproduction");
  vi.unstubAllEnvs();
});

describe("G3 portrait narrative discovery", () => {
  const controlled = () => {
    const f = fixture();
    const shots = [4, 6, 9, 11].map((duration, i) => ({
      shotId: "Cut-" + (10 - i), sceneId: "林坡", duration, subject: "示例", scene: "林坡",
      cast: i > 0, action: "停步望向溪面", line: null,
    }));
    const nodes = shots.map(({ duration, cast }, i) => ({
      ...structuredClone(f.scene.opening), duration, ...(i === 1 || i === 2 ? { index: i, emotionalBeat: "rising" } : {}),
      productionContract: { ...f.scene.opening.productionContract, actions: [{ actorId: cast ? f.metadata.brief.character : "$scene",
        description: "此处用于核对本次场景的动作" }] },
    }));
    const plan = { version: 1, shots };
    Object.assign(f.metadata, { shotControlPlan: plan });
    Object.assign(f.scene, { opening: nodes[0], scenes: nodes.slice(1, 3), ending: nodes[3], sceneCount: nodes.length });
    return { ...f, shots, nodes, plan };
  };

  it("binds variable cuts in G3 and leaves concurrent automatic allocation unchanged", async () => {
    const left = controlled(), right = fixture("B");
    const [result] = await Promise.all([left.run(), right.run()]);
    expect(result.sceneStructure).toEqual(left.scene);
    const fixed = left.prompts[1]!;
    expect(fixed).toContain("逐镜精控已指定 4 镜");
    expect(fixed).toContain('"slot":"scenes[1]","shotId":"Cut-8","duration":9');
    expect(fixed).toContain('"slot":"opening","shotId":"Cut-10","duration":4,"cast":false');
    expect(fixed).not.toMatch(/自行决定开场|根据叙事自行决定|按实际叙事决定长度|climax 场景时长/);
    expect(right.prompts[1]).toContain("根据叙事自行决定");
    expect(right.prompts[1]).not.toContain("Cut-8");
    expect(right.prompts.join("")).not.toContain("【逐镜视听依据】");
    expect(right.prompts.join("")).not.toContain("【精控场景核对】");
  });

  it("keeps exact voice windows and the effective shot-specific techniques at both writing boundaries", async () => {
    const f = controlled();
    const window = "镜内发声窗为0.6至3.25秒。先听溪水。";
    Object.assign(f.shots[0]!, { line: "听，水来了。", speech: "voiceover", voice: "画外叙述",
      sound: window, framing: "低机位近景", camera: "固定机位", lighting: "右侧漫射光",
      overrides: { depth_of_field: "溪石清晰", transition: "顺水声直切", negative: "不对外附加此项" } });
    Object.assign(f.shots[1]!, { lighting: "旧光向", sound: "旧声场",
      overrides: { lighting: "正面柔光", audio: "脚步声停下" } });
    Object.assign(f.plan, { defaults: { depth_of_field: "深景深", makeup: "排除的妆造" },
      scenes: { 林坡: { camera_movement: "短距离跟随" }, 未采用: { lighting: "未采用的光向" } } });
    Object.assign(f.metadata.brief, { productionRequirements: { subtitleMode: "both", titleCard: false } });
    const previous = structuredClone(f.metadata);
    const result = await f.run();
    expect(result.sceneStructure).toEqual(f.scene);
    expect(result.referenceCases).toEqual(f.references);
    expect(f.metadata).toEqual(previous);
    expect(f.prompts).toHaveLength(4);
    const scene = f.prompts[1]!, reference = f.prompts[3]!;
    for (const prompt of [scene, reference]) {
      expect(prompt).toContain(window);
      expect(prompt).toContain("脚步声停下");
      expect(prompt).toContain("右侧漫射光");
      expect(prompt).toContain("正面柔光");
      expect(prompt).toContain('"subtitleMode":"both"');
      expect(prompt).not.toMatch(/旧光向|旧声场|排除的妆造|不对外附加此项|未采用的光向|fixture\.json|portraitReuseSha256/);
      expect(prompt).not.toContain(pin);
      expect(prompt).toContain("不增删后期");
    }
    expect(scene).toContain("听，水来了。");
    expect(scene).toContain('"sound":"' + window + '"');
    expect(scene.indexOf("【精控场景核对】")).toBeGreaterThan(scene.indexOf(f.input._originalStoryText));
    expect(scene).toContain("purpose 不另排发声时点");
    expect(scene).toContain("不取整");
    expect(scene).toContain("不写人物开口");
    expect(reference).toContain("每条点明对应的 shotId");
    expect(reference).toContain("不得推及全片或所有空镜");
    expect(reference).not.toContain("听，水来了。");
    expect(reference.indexOf("【逐镜视听依据】")).toBeGreaterThan(reference.indexOf(f.input._originalStoryText));
    const evidence = JSON.parse(reference.split("【逐镜视听依据】\n")[1]!.split("\n")[0]!);
    expect(evidence.map((item: Row) => item.shotId)).toEqual(f.shots.map(s => s.shotId));
    expect(evidence[0]).toEqual({ shotId: "Cut-10", composition: "低机位近景", camera_movement: "固定机位",
      lighting: "右侧漫射光", depth_of_field: "溪石清晰", transition: "顺水声直切",
      speech: "voiceover", audio: "画外叙述；" + window, scene: "林坡", action: "停步望向溪面" });
    expect(evidence[1]).toMatchObject({ camera_movement: "短距离跟随", depth_of_field: "深景深",
      lighting: "正面柔光", audio: "脚步声停下" });
    expect(evidence[2]).not.toHaveProperty("lighting");
    for (const i of [0, 2]) expect(f.prompts[i]).not.toContain("【逐镜视听依据】");
  });

  it("retains the same selected techniques on the single native reference correction", async () => {
    const f = controlled();
    Object.assign(f.shots[2]!, { events: [{ id: "cue", start: 0.6, end: 2.3, action: "停步望向溪面",
      sound: "鞋底触地", focus: "焦点落在溪石", protectCut: true }] });
    const reference = { ...f.references, styleReferences: ["Cut-8 焦点落在溪石", "Cut-8 以鞋底触地声衔接停步"] };
    const raw = nativeAgent(f, "reference",
      { text: JSON.stringify({ ...reference, PRIVATE_FIELD: "不可回显" }) }, { text: JSON.stringify(reference) });
    await expect(f.run()).resolves.toMatchObject({ referenceCases: reference });
    expect(raw.fetchImpl).toHaveBeenCalledTimes(2);
    const inputs = [0, 1].map(i => raw.body(i).messages[1].content as string);
    const views = inputs.map(input => input.split("【逐镜视听依据】\n")[1]!.split("\n")[0]!);
    expect(views[1]).toBe(views[0]);
    expect(JSON.parse(views[0]!)[2]).toMatchObject({ shotId: "Cut-8", transition: "不得早于2.3秒切出",
      audio: "0.6至2.3秒 鞋底触地", depth_of_field: "0.6至2.3秒 焦点落在溪石" });
    expect(inputs[1]).toContain("additionalProperties");
    expect(inputs[1]).not.toMatch(/PRIVATE_FIELD|不可回显|protectCut|"events"/u);
  });

  it("keeps the controlled schema for non-portrait runs without enabling portrait-specific agents", async () => {
    const f = controlled();
    f.metadata.characters[0]!.kind = "generated";
    const result = await f.run();
    expect(result.sceneStructure).toEqual(f.scene);
    expect(f.prompts[1]).toContain("逐镜精控已指定 4 镜");
    expect(f.prompts[1]).not.toContain("唯一生效造型");
    expect(f.prompts.join("")).not.toMatch(/【精控场景核对】|【逐镜视听依据】/u);
    expect(f.prompts[2]).not.toContain("拆分为2-3个连续特写");
    expect(f.prompts[2]).toContain("Cut-10");
    expect(f.prompts[2]).toContain("不拆镜、不合镜");
  });

  it.each(["index", "duration", "cast"] as const)("rejects %s drift before risk, retries only against the original controls", async kind => {
    const f = controlled();
    const original = JSON.stringify(f.scene);
    if (kind === "index") f.nodes[1]!.index = 2;
    if (kind === "duration") [f.nodes[1]!.duration, f.nodes[2]!.duration] = [9, 6];
    if (kind === "cast") f.nodes[1]!.productionContract.actions[0]!.actorId = "$scene";
    const raw = nativeScene(f, { text: JSON.stringify(f.scene) }, { text: original });
    const result = await f.run();
    expect(result.sceneStructure).toEqual(JSON.parse(original));
    expect(raw.fetchImpl).toHaveBeenCalledTimes(2);
    expect(raw.body(1).messages[1].content).toContain("上次场景与精控方案不一致");
    for (const i of [0, 1]) expect(raw.body(i).messages[1].content).toContain("【精控场景核对】");
    expect(f.prompts[1]).toContain(original);
  });

  it.each(["duplicate", "wrong-total", "bounds", "quantity"])("rejects an impossible %s control plan without a scene request", async kind => {
    const f = controlled();
    if (kind === "duplicate") f.shots[1]!.shotId = f.shots[0]!.shotId.toLowerCase();
    if (kind === "wrong-total") f.shots[0]!.duration++;
    if (kind === "bounds") [f.shots[1]!.duration, f.shots[2]!.duration] = [3, 12];
    if (kind === "quantity") f.shots.splice(0, 4, { ...f.shots[0]!, duration: 30 });
    await expect(f.run()).rejects.toThrow(/CONTROL_SHOT|DUPLICATE_SHOT/);
    expect(f.prompts).toHaveLength(kind === "bounds" || kind === "quantity" ? 1 : 0);
  });

  it("keeps G2, customer text and native ordering while binding the validated scene to risk", async () => {
    const f = fixture();
    const original = structuredClone(f.input);
    const result = await f.run();
    expect(f.input).toEqual(original);
    expect(f.prompts).toHaveLength(4);
    for (const prompt of f.prompts) {
      expect(prompt).toContain(f.input._originalStoryText);
      expect(prompt).toContain(f.input.dialogue_requirement);
      expect(prompt).toContain(f.input.special_notes);
      expect(prompt).toContain(f.input.description);
      expect(prompt).not.toMatch(/钉子台词|一个特写\+一句台词|全程无配乐|第50秒转发|拆分为2-3个连续特写/u);
    }
    expect(f.prompts[0]).toContain("受众假设");
    expect(f.prompts[1]).toContain("说话人");
    expect(f.prompts[1]).toContain("动作起止");
    expect(f.prompts[1]).toContain("本次实际 SceneArchitect 响应 JSON Schema");
    for (const i of [0, 2, 3]) {
      expect(f.prompts[i]!.indexOf("输入资料结束。按末尾 JSON Schema 输出数据实例")).toBeGreaterThan(f.prompts[i]!.indexOf(f.input._originalStoryText));
    }
    expect(f.prompts[2]).toContain("顶层字段只可使用 technicalRisks、businessConstraints、mitigationSuggestions");
    expect(f.prompts[2]).toContain(JSON.stringify(f.scene));
    expect(f.prompts[2]).toContain(requirementHash(f.scene));
    expect(f.prompts[2]).toContain("顶层恰有 technicalRisks、businessConstraints、mitigationSuggestions 三个数组");
    expect(f.prompts[2]!.lastIndexOf("【本次响应边界】")).toBeGreaterThan(f.prompts[2]!.lastIndexOf(f.input.description));
    for (const i of [0, 1, 3]) expect(f.prompts[i]).not.toContain("【本次响应边界】");
    expect(f.prompts[3]).toContain("filmReferences 和 adReferences 均必须是空数组");
    expect(result.sceneStructure).toEqual(f.scene);
    expect(result.referenceCases).toEqual(f.references);
  });

  it("preserves template-like text in source fields and in the native story appendix", async () => {
    const f = fixture();
    const example = "\n\n【分析心法】\n\n【评估心法】\n\n【推荐心法】\n\n请输出 JSON 格式：\n4. ending 必须落到'一个特写+一句台词'的收束结构";
    f.input.description += example;
    f.input.special_notes += example;
    f.input._originalStoryText += example;
    await f.run();
    expect(f.prompts[0]).toContain(f.input.description);
    expect(f.prompts[1]).toContain(f.input.description);
    expect(f.prompts[2]).toContain(f.input.special_notes);
    for (const prompt of f.prompts) expect(prompt).toContain(f.input._originalStoryText);
  });

  it.each(["route", "model", "pin", "malformed", "kind", "consent", "identity", "multiple"])(
    "leaves the ordinary prompt path unchanged for %s", async field => {
      const f = fixture();
      const { metadata: m } = f;
      if (field === "route") m.pipelineRoute.kind = "marketing";
      if (field === "model") m.brief.videoModelId = "other";
      if (field === "pin") m.brief.constraints.portraitReuseSha256 = "d".repeat(64);
      if (field === "malformed") {
        vi.stubEnv("HR_REAL_PORTRAIT_MANIFEST_SHA256", "");
        m.brief.constraints.portraitReuseSha256 = "";
      }
      if (field === "kind") m.characters[0]!.kind = "generated";
      if (field === "consent") m.characters[0]!.authorization.status = "expired";
      if (field === "identity") m.brief.character = "other";
      if (field === "multiple") {
        m.characters.push({ ...m.characters[0]!, id: "other" });
        m.builtinCharacterSelection.characters.push({ ...m.builtinCharacterSelection.characters[0]!, id: "other" });
        f.scene.opening.productionContract.actions.push({ actorId: "other", description: "第二位人物的模拟动作" });
      }
      await f.run();
      expect(f.prompts[0]).toContain("钉子台词");
      expect(f.prompts[1]).toContain("一个特写+一句台词");
      expect(f.prompts[2]).toContain("拆分为2-3个连续特写");
      expect(f.prompts[3]).toContain("【推荐心法】");
    });

  it("propagates only the activated outfit through the four discovery agents", async () => {
    const f = fixture();
    Object.assign(f.metadata.characters[0]!, { activeWardrobeId: "w2",
      wardrobe: [{ id: "w1", detail: "旧造型样例" }, { id: "w2", detail: "本次唯一造型样例" }] });
    await f.run();
    expect(f.prompts).toHaveLength(4);
    for (const prompt of f.prompts) {
      expect(prompt).toContain("本次唯一造型样例");
      expect(prompt).not.toContain("旧造型样例");
    }
  });

  it("does not route concurrent risk assessments to another run's scene", async () => {
    const left = fixture("甲"), right = fixture("乙");
    await Promise.all([left.run(), right.run()]);
    for (const [a, b] of [[left, right], [right, left]] as const) {
      expect(a.prompts[2]).toContain(requirementHash(a.scene));
      expect(a.prompts[2]).not.toContain(requirementHash(b.scene));
      expect(a.prompts.join("")).not.toContain(b.input.description);
    }
  });

  it("blocks unsupported case names and malformed reference techniques without a fallback", async () => {
    const f = fixture();
    f.references.filmReferences.push({ title: "《模拟片名》", keyTakeaway: "示例", relevance: "high" });
    await expect(f.run()).rejects.toThrow(/REQUIREMENT_DISCOVERY_UNVERIFIED/u);
    const second = fixture();
    second.references.styleReferences[0] = "《模拟片名》";
    await expect(second.run()).rejects.toThrow(/REQUIREMENT_DISCOVERY_UNVERIFIED/u);
  });

  it("cannot evaluate a scene with a different performer", async () => {
    const f = fixture();
    f.scene.opening.productionContract.actions[0]!.actorId = "unselected";
    await expect(f.run()).rejects.toThrow(/REQUIREMENT_SCENE_UNVERIFIED/u);
    expect(f.prompts.some(prompt => prompt.includes("技术制片人"))).toBe(false);
  });
});

type Reply = { text: string; id?: string; status?: number; finish?: string; refusal?: string; total?: number };
function nativeAgent(f: ReturnType<typeof fixture>, name: "audience" | "scene" | "risk" | "reference", ...replies: Reply[]) {
  // Exercise the real adapter, parser, accounting and JSON Chat request with
  // an in-memory fetch implementation. No server, service account or sockets.
  const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
    const reply = replies.shift();
    if (!reply) throw new Error("Unexpected " + name + " call");
    if (new URL(String(url)).pathname === "/responses") {
      const request = JSON.parse(String(init?.body));
      return Response.json({
        id: reply.id ?? name + "-" + replies.length, object: "response", model: "deepseek-flash",
        status: reply.finish ?? "completed", text: request.text, reasoning: request.reasoning,
        max_output_tokens: request.max_output_tokens,
        output: [{ type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: reply.text }] }],
        usage: { input_tokens: 120, output_tokens: 80, total_tokens: reply.total ?? 200 },
      }, { status: reply.status ?? 200 });
    }
    return new Response(JSON.stringify({
      id: reply.id ?? name + "-" + replies.length, object: "chat.completion", model: "deepseek-flash",
      choices: [{ index: 0, finish_reason: reply.finish ?? "stop",
        message: { role: "assistant", content: reply.text, refusal: reply.refusal } }],
      usage: { prompt_tokens: 120, completion_tokens: 80, total_tokens: reply.total ?? 200 },
    }), { status: reply.status ?? 200 });
  });
  const cfg = { baseUrl: "https://fixture.invalid", apiKey: "", fetchImpl };
  const provider = new OpenAiCompatibleProvider("deepseek-flash", cfg);
  const sink = { recordModelTrace: vi.fn(async () => undefined), recordDegradation: vi.fn(async () => undefined),
    recordCircuitBreak: vi.fn(async () => undefined) };
  const model = new WorkloomLLMEngine({ ...cfg, model: provider.modelId, router: {
    scene: "preproduction", forceModel: provider.modelId, providers: new Map([[provider.modelId, provider]]), sink,
  } });
  const agent = f.engine.agents[name]!;
  agent.llmEngine = model;
  agent.maxRetries = 2;
  const body = (i: number) => JSON.parse(String(fetchImpl.mock.calls[i]?.[1]?.body));
  return { fetchImpl, body, sink, model };
}

function nativeScene(f: ReturnType<typeof fixture>, ...replies: Reply[]) {
  return nativeAgent(f, "scene", ...replies);
}

const sha256 = (v: string) => createHash("sha256").update(v).digest("hex");
const audience = {
  primaryAudience: { ageRange: "31-35", gender: "all", interestTags: ["音乐", "舞蹈"], consumptionLevel: "medium" },
  emotionTriggers: ["熟悉的旋律", "节奏的变化"], contentExpectations: ["动作清楚", "保留环境声"],
};
const risk = {
  technicalRisks: [{ risk: "转身时失去平衡", level: "high", impact: "道具与手分离" }],
  businessConstraints: ["沿用原造型"], mitigationSuggestions: ["开场保持支点可见"],
};

describe("portrait discovery JSON contracts", () => {
  it("places valid instance examples after the complete source and removes ambiguous enum alternatives", async () => {
    const f = fixture();
    await f.run();
    const [profile, scene, risks] = f.prompts as [string, string, string];
    const template = (text: string) => {
      const at = text.lastIndexOf("【本次数据实例格式】\n");
      expect(at).toBeGreaterThan(text.lastIndexOf(f.input._originalStoryText));
      return JSON.parse(text.slice(at + "【本次数据实例格式】\n".length).split("\n仅参照键名")[0]!);
    };
    expect(profile).not.toMatch(/18-24\|25-30|male\|female/);
    expect(template(profile).primaryAudience).toMatchObject({ gender: "all", interestTags: [expect.any(String), expect.any(String)] });
    expect(risks).not.toContain("high|medium|low");
    expect(template(risks)).toEqual({
      technicalRisks: [{ risk: expect.any(String), level: "medium", impact: expect.any(String) }],
      businessConstraints: [expect.any(String)], mitigationSuggestions: [expect.any(String)],
    });
    expect(scene).not.toContain("每个场景必须有 emotionalBeat");
    expect(scene.indexOf("【主体节点格式】")).toBeGreaterThan(scene.indexOf(f.input._originalStoryText));
    const mid = JSON.parse(scene.split("【主体节点格式】\n")[1]!.split("\n")[0]!);
    expect(mid.productionContract.actions[0].actorId).toBe(f.metadata.brief.character);
    expect(mid.emotionalBeat).toBe("rising");
    expect(mid.productionContract).not.toHaveProperty("noPropsReason");
  });

  it.each([
    ["audience", JSON.stringify({ ...audience, PRIVATE_EXTRA: "不可回显" }), "additionalProperties"],
    ["risk", JSON.stringify({ ...risk, PRIVATE_EXTRA: "不可回显" }), "additionalProperties"],
    ["risk", JSON.stringify({ ...risk, businessConstraints: [{ constraint: "不可回显", source: "PRIVATE_EXTRA" }] }), "/businessConstraints/0"],
    ["risk", '{"PRIVATE_EXTRA":"不可回显" ""}', "JSON 语法纠正"],
  ] as const)("corrects %s after %s using only validator facts on the same native route", async (name, text, detail) => {
    const f = fixture(), expected = name === "risk" ? risk : audience;
    const raw = nativeAgent(f, name, { text }, { text: JSON.stringify(expected) });
    const result = await f.run();
    expect(result[name === "risk" ? "riskAssessment" : "audienceProfile"]).toEqual(expected);
    expect(raw.sink.recordModelTrace).toHaveBeenCalledTimes(2);
    const initial = raw.body(0).messages[1].content, correction = raw.body(1).messages[1].content;
    expect(initial).not.toContain("上一次原生需求");
    expect(correction).toContain(detail);
    expect(correction.indexOf("上一次原生需求")).toBeGreaterThan(correction.indexOf(f.input._originalStoryText));
    expect(correction).toContain("【本次数据实例格式】");
    expect(correction).not.toMatch(/PRIVATE_EXTRA|不可回显/);
    expect({ ...raw.body(0), messages: null }).toEqual({ ...raw.body(1), messages: null });
  });

  it.each([
    { status: 500 }, { status: 201 }, { refusal: "拒绝" }, { id: "" }, { total: 199 }, { finish: "length" },
  ])("does not consume an unverified provider envelope or retry it %j", async patch => {
    const f = fixture();
    const raw = nativeAgent(f, "risk", { text: JSON.stringify(risk), ...patch }, { text: JSON.stringify(risk) });
    await expect(f.run()).rejects.toThrow("REQUIREMENT_DISCOVERY_UNVERIFIED");
    expect(raw.fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("rejects duplicate escaped keys and does not treat the final key as authoritative", async () => {
    const f = fixture();
    const text = '{"\\u0062usinessConstraints":["矛盾约束"],' + JSON.stringify(risk).slice(1);
    const raw = nativeAgent(f, "risk", { text });
    await expect(f.run()).rejects.toThrow("REQUIREMENT_DISCOVERY_UNVERIFIED");
    expect(raw.fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("stops after one correction and retains the last validator error", async () => {
    const f = fixture();
    const raw = nativeAgent(f, "risk", { text: JSON.stringify({ ...risk, extra: true }) },
      { text: JSON.stringify({ ...risk, mitigationSuggestions: [{ suggestion: "保留", extra: true }] }) },
      { text: JSON.stringify(risk) });
    await expect(f.run()).rejects.toMatchObject({ details: { path: "RiskAssessor response/mitigationSuggestions/0", keyword: "type" } });
    expect(raw.fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("rejects replay of a completion identity even when the second body validates", async () => {
    const f = fixture();
    const raw = nativeAgent(f, "risk", { text: JSON.stringify({ ...risk, extra: true }), id: "reused" },
      { text: JSON.stringify(risk), id: "reused" });
    await expect(f.run()).rejects.toThrow("REQUIREMENT_DISCOVERY_UNVERIFIED");
    expect(raw.fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("does not accept response data on an explicitly failed adapter result", async () => {
    const f = fixture();
    const reasonStructured = vi.fn(async () => ({ success: false, data: risk, error: "PRIVATE_FAILURE" }));
    f.engine.agents.risk!.llmEngine = { reasonStructured };
    await expect(f.run()).rejects.toThrow("REQUIREMENT_DISCOVERY_UNVERIFIED");
    expect(reasonStructured).toHaveBeenCalledTimes(1);
  });

  it("records reversible text wrappers without changing order, punctuation, whitespace or raw receipts", async () => {
    const f = fixture();
    const original = {
      ...risk,
      businessConstraints: [{ constraint: '  原始 "要求" \n保留  ' }, "第二项", { text: "第三项" }, "第四项"],
      mitigationSuggestions: ["第一项", { suggestion: "镜头内处理" }],
    };
    const raw = nativeAgent(f, "risk", { text: JSON.stringify(original) });
    await withRequirementContractScope(f.metadata, async () => {
      const discovery = await f.engine.discover(f.input);
      const accepted = discovery.riskAssessment as Row;
      expect(accepted).toEqual({
        ...risk,
        businessConstraints: ['  原始 "要求" \n保留  ', "第二项", "第三项", "第四项"],
        mitigationSuggestions: ["第一项", "镜头内处理"],
      });
      const list = await target._convertDiscoveryToRequirementList(discovery, f.input, f.metadata);
      const report = () => target._renderRequirementContract("", f.metadata, list, discovery);
      const receipt = JSON.parse(report().trim().split("\n").at(-1)!);
      expect(receipt).toEqual({
        schemaVersion: "workloom.portrait-risk-text/v1", originalHash: requirementHash(original),
        riskHash: requirementHash(accepted), wrappers: [
          { field: "businessConstraints", index: 0, key: "constraint" },
          { field: "businessConstraints", index: 2, key: "text" },
          { field: "mitigationSuggestions", index: 1, key: "suggestion" },
        ],
      });
      const restored = structuredClone(accepted);
      for (const { field, index, key } of receipt.wrappers) {
        const items = restored[field] as unknown[];
        items[index] = { [key]: items[index] };
      }
      expect(restored).toEqual(original);
      accepted.businessConstraints = [];
      expect(report).toThrow("REQUIREMENT_DISCOVERY_CHANGED");
    });
    expect(raw.fetchImpl).toHaveBeenCalledTimes(1);
    expect(raw.sink.recordModelTrace).toHaveBeenCalledTimes(1);
    expect(raw.model.getStats()).toMatchObject({ totalCalls: 1, totalFailures: 0 });
  });

  it.each([
    { text: "" }, { constraint: "  " }, { suggestion: "不能改作约束" },
    { text: { nested: "不展开" } }, { text: 5 }, { text: "保留", context: "不可丢" },
  ])("preserves strict validation for ambiguous or incomplete wrappers %j", async item => {
    const f = fixture();
    const answer = { text: JSON.stringify({ ...risk, businessConstraints: [item] }) };
    const raw = nativeAgent(f, "risk", answer, answer);
    await expect(f.run()).rejects.toMatchObject({ details: { path: "RiskAssessor response/businessConstraints/0", keyword: "type" } });
    expect(raw.fetchImpl).toHaveBeenCalledTimes(2);
  });

  it.each(["risk", "scene"] as const)("rejects a copied %s template and requests fresh content once", async name => {
    const f = fixture();
    const expected = name === "risk" ? risk : f.scene;
    const copied = name === "risk" ? { ...risk, businessConstraints: ["__示例__原文给出的真实限制"] }
      : { ...f.scene, opening: { ...f.scene.opening, purpose: "__示例__写清可见画面与本场叙事作用" } };
    const raw = nativeAgent(f, name, { text: JSON.stringify(copied) }, { text: JSON.stringify(expected) });
    const result = await f.run();
    expect(result[name === "risk" ? "riskAssessment" : "sceneStructure"]).toEqual(expected);
    expect(raw.fetchImpl).toHaveBeenCalledTimes(2);
    expect(raw.body(1).messages[1].content).toContain("上次响应仍有格式示例文字");
  });
});

describe("G3 portrait native Chat JSON", () => {
  it("binds a single measured missing separator to the original UTF-8 content, risk and G3", async () => {
    const f = fixture();
    f.scene.opening.purpose += ' 保持作者的 "原句" 及转义符 \\ 和换行\n。';
    const valid = JSON.stringify(f.scene, null, 2);
    const broken = valid.replace(',\n  "scenes"', '\n  "scenes"');
    expect(() => JSON.parse(broken)).toThrow(SyntaxError);
    const raw = nativeScene(f, { text: broken });
    await withRequirementContractScope(f.metadata, async () => {
      const discovery = await f.engine.discover(f.input);
      expect(discovery.sceneStructure).toEqual(f.scene);
      const list = await target._convertDiscoveryToRequirementList(discovery, f.input, f.metadata);
      const report = target._renderRequirementContract(f.metadata.customerOriginalIntent, f.metadata, list, discovery);
      const receipt = JSON.parse(report.trim().split("\n").at(-1)!);
      expect(receipt).toMatchObject({
        schemaVersion: "workloom.scene-chat-single-comma/v1", originalSha256: sha256(broken),
        insertionByteOffset: Buffer.byteLength(broken.slice(0, broken.indexOf('"scenes"'))),
        sceneHash: requirementHash(f.scene),
      });
      const restored = Buffer.from(broken);
      const pos = receipt.insertionByteOffset;
      const fixed = Buffer.concat([restored.subarray(0, pos), Buffer.from(","), restored.subarray(pos)]).toString();
      expect(receipt.repairedSha256).toBe(sha256(fixed));
      expect(f.prompts[1]).toContain(fixed);
      expect(f.prompts[1]).toContain(receipt.originalSha256);
      expect(() => target._renderRequirementContract("", f.metadata, list, structuredClone(discovery)))
        .toThrow("REQUIREMENT_DISCOVERY_CHANGED");
    });
    expect(raw.fetchImpl).toHaveBeenCalledTimes(1);
    expect(raw.sink.recordModelTrace).toHaveBeenCalledTimes(1);
    expect(raw.model.getStats()).toMatchObject({ totalCalls: 1, totalFailures: 1 });
    expect(raw.fetchImpl.mock.calls[0]?.[0]).toBe("https://fixture.invalid/chat/completions");
    expect(raw.body(0)).toMatchObject({ response_format: { type: "json_object" }, model: "deepseek-flash" });
    const prompt = raw.body(0).messages[1].content;
    expect(prompt).toContain("原生场景 JSON 排版自检");
    expect(prompt).toContain(f.input._originalStoryText);
    expect(prompt).toContain(f.input.dialogue_requirement);
  });

  it("keeps the entire valid scene beyond the legacy extractor limit", async () => {
    const f = fixture();
    f.scene.opening.purpose += "长".repeat(201_000);
    const raw = nativeScene(f, { text: JSON.stringify(f.scene) });
    const result = await f.run();
    expect(result.sceneStructure).toEqual(f.scene);
    expect(raw.fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("uses only one new complete measured request for invalid quotes and never echoes malformed text", async () => {
    const f = fixture();
    const invalid = '{"purpose":"不可回显的"原句""}';
    const raw = nativeScene(f, { text: invalid }, { text: JSON.stringify(f.scene) });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const result = await f.run();
      expect(result.sceneStructure).toEqual(f.scene);
      expect(raw.fetchImpl).toHaveBeenCalledTimes(2);
      expect(raw.body(1).messages[1].content).toContain("上一次原生场景 JSON 语法纠正");
      expect(raw.body(1).messages[1].content).not.toContain("不可回显");
      expect(JSON.stringify(warn.mock.calls)).not.toContain("不可回显");
    } finally { warn.mockRestore(); }
  });

  it.each(["duplicate", "tampered-cast", "malformed-twice", "two-missing", "trailing"])(
    "does not salvage partial or unverified output for %s", async kind => {
      const f = fixture();
      if (kind === "tampered-cast") f.scene.opening.productionContract.actions[0]!.actorId = "wrong";
      const exact = JSON.stringify(f.scene);
      const invalid = kind === "duplicate" ? exact.replace('"sceneCount":2', '"sceneCount":1,"sceneCount":2')
        : kind === "tampered-cast" ? exact.replace(',"scenes"', '"scenes"')
        : kind === "two-missing" ? exact.replace(',"scenes"', '"scenes"').replace(',"ending"', '"ending"')
        : kind === "trailing" ? exact + "{}" : '{"opening":';
      const raw = nativeScene(f, { text: invalid }, { text: invalid });
      await expect(f.run()).rejects.toThrow("REQUIREMENT_SCENE_UNVERIFIED");
      expect(raw.fetchImpl.mock.calls.length).toBeLessThanOrEqual(2);
      expect(f.prompts).toHaveLength(1);
    });
  it.each([
    { status: 500 }, { status: 201 }, { id: "" }, { total: 199 }, { refusal: "拒绝" }, { finish: "length" },
  ])("never repairs or retries an incomplete, unknown or unmeasured response %j", async patch => {
    const f = fixture();
    const valid = JSON.stringify(f.scene);
    const raw = nativeScene(f, { text: valid.replace(',"scenes"', '"scenes"'), ...patch }, { text: valid });
    await expect(f.run()).rejects.toThrow("REQUIREMENT_SCENE_UNVERIFIED");
    expect(raw.fetchImpl).toHaveBeenCalledTimes(1);
    expect(f.prompts).toHaveLength(1);
  });
});

describe("portrait risk assessment using pinned Responses", () => {
  it.each(["truncated", "duplicate", "missing"])("preserves all three mandatory arrays and rejects a second incomplete %s report", async kind => {
    vi.stubEnv("WORKLOOM_VIDEO_RISK_RESPONSE_FORMAT", "json_schema");
    const f = fixture();
    const missing = JSON.stringify({ technicalRisks: risk.technicalRisks, mitigationSuggestions: risk.mitigationSuggestions });
    const first = kind === "truncated" ? '{"businessConstraints":["PRIVATE"'
      : kind === "duplicate" ? '{"businessConstraints":["PRIVATE"],' + JSON.stringify(risk).slice(1) : missing;
    const wire = nativeAgent(f, "risk", { text: first }, { text: missing });
    await expect(f.run()).rejects.toMatchObject({ details: { path: "RiskAssessor response/businessConstraints", keyword: "required" } });
    expect(wire.fetchImpl).toHaveBeenCalledTimes(2);
    for (const i of [0, 1]) {
      const text = wire.body(i).input;
      expect(text).toContain("三个数组缺一不可");
      expect(text).toContain('【本次数据实例格式】\n{\n  "technicalRisks":');
      expect(text).not.toContain("PRIVATE");
      expect(text).toContain(f.input._originalStoryText);
    }
    if (kind === "missing") expect(wire.body(1).input).toContain("RiskAssessor response/businessConstraints");
  });

  it("accepts only the new measured risk content after missing mandatory constraints", async () => {
    vi.stubEnv("WORKLOOM_VIDEO_RISK_RESPONSE_FORMAT", "json_schema");
    const f = fixture();
    const missing = { technicalRisks: risk.technicalRisks, mitigationSuggestions: ["旧建议不能回填"] };
    const wire = nativeAgent(f, "risk", { text: JSON.stringify(missing) }, { text: JSON.stringify(risk) });
    await expect(f.run()).resolves.toMatchObject({ riskAssessment: risk });
    expect(wire.fetchImpl).toHaveBeenCalledTimes(2);
    expect(wire.body(1).input).not.toContain("旧建议不能回填");
  });

  it("measures both distinct requests, corrects after the final story, keeps the original high risk", async () => {
    vi.stubEnv("WORKLOOM_VIDEO_RISK_RESPONSE_FORMAT", "json_schema");
    const f = fixture();
    const wire = nativeAgent(f, "risk", { text: JSON.stringify({ ...risk, PRIVATE_FIELD: "隐私" }) }, { text: JSON.stringify(risk) });
    await expect(f.run()).resolves.toMatchObject({ riskAssessment: risk });
    expect(wire.fetchImpl).toHaveBeenCalledTimes(2);
    expect(wire.sink.recordModelTrace).toHaveBeenCalledTimes(2);
    const [first, next] = [wire.body(0), wire.body(1)];
    expect(first.text.format).toMatchObject({ name: "workloom_risk_assessor", type: "json_schema",
      schema: { additionalProperties: false, properties: { technicalRisks: { items: { additionalProperties: false } } } } });
    expect(first.text).toEqual(next.text);
    expect(first.input).toContain(f.input._originalStoryText);
    expect(first.input).not.toContain("上一次原生需求");
    expect(next.input.indexOf("上一次原生需求")).toBeGreaterThan(next.input.indexOf(f.input._originalStoryText));
    expect(next.input).toContain("additionalProperties");
    expect(next.input).not.toMatch(/PRIVATE_FIELD|隐私/);
  });

  it.each([
    [{ finish: "incomplete" }, 1], [{ status: 502 }, 1], [{ total: 1 }, 1], [{ id: "copy" }, 2],
  ] as const)("blocks an unverifiable native receipt %j without falling through to Chat", async (change, count) => {
    vi.stubEnv("WORKLOOM_VIDEO_RISK_RESPONSE_FORMAT", "json_schema");
    const f = fixture();
    const raw = nativeAgent(f, "risk", { text: JSON.stringify({ ...risk, extra: 1 }), ...change },
      { text: JSON.stringify(risk), id: "copy" });
    await expect(f.run()).rejects.toThrow();
    expect(raw.fetchImpl).toHaveBeenCalledTimes(count);
    expect(raw.fetchImpl.mock.calls.every(([url]) => String(url).endsWith("/responses"))).toBe(true);
  });

  it("rejects invalid configuration before dispatch", async () => {
    vi.stubEnv("WORKLOOM_VIDEO_RISK_RESPONSE_FORMAT", "invalid");
    const f = fixture();
    await expect(f.run()).rejects.toMatchObject({ code: "REQUIREMENT_VENDOR_UNAVAILABLE" });
    expect(f.prompts).toHaveLength(0);
  });
});

describe("portrait risk array bounds", () => {
  it.each(["chat", "responses"])("groups real constraints at the %s boundary and never copies rejected extras", async route => {
    if (route === "responses") vi.stubEnv("WORKLOOM_VIDEO_RISK_RESPONSE_FORMAT", "json_schema");
    const f = fixture();
    const first = { ...risk, businessConstraints: ["甲", "乙", "丙", "丁", "PRIVATE_REJECTED"] };
    const grouped = { ...risk, businessConstraints: ["保持原造型、身份和服装", "原镜序和时长不变", "保留指定声源", "按交付表输出"] };
    const raw = nativeAgent(f, "risk", { text: JSON.stringify(first) }, { text: JSON.stringify(grouped) });
    await expect(f.run()).resolves.toMatchObject({ riskAssessment: grouped });
    expect(raw.fetchImpl).toHaveBeenCalledTimes(2);
    for (const i of [0, 1]) {
      const body = raw.body(i);
      const text = route === "responses" ? body.input : body.messages[1].content;
      expect(text).toContain("按主题归并");
      expect(text).toContain("不得遗漏");
      expect(text).not.toContain("PRIVATE_REJECTED");
      if (i) {
        expect(text).toContain("maxItems");
        expect(text).toContain("路径提到的必填字段仍须输出");
      }
    }
  });
  it("does not truncate five constraints or accept a fourth field on correction", async () => {
    const f = fixture();
    const raw = nativeAgent(f, "risk", { text: JSON.stringify({ ...risk, businessConstraints: ["一", "二", "三", "四", "五"] }) },
      { text: JSON.stringify({ ...risk, correctionNote: "已经合并" }) }, { text: JSON.stringify(risk) });
    await expect(f.run()).rejects.toMatchObject({ details: { keyword: "additionalProperties" } });
    expect(raw.fetchImpl).toHaveBeenCalledTimes(2);
  });
});


describe("portrait risk report field order and corrections", () => {
  it.each(["chat", "responses"])("keeps examples, schema and retry in the same order on %s", async route => {
    if (route === "responses") vi.stubEnv("WORKLOOM_VIDEO_RISK_RESPONSE_FORMAT", "json_schema");
    const f = fixture();
    const missing = { businessConstraints: ["PRIVATE_FAILED"], mitigationSuggestions: ["原回复未列风险"] };
    const wire = nativeAgent(f, "risk", { text: JSON.stringify(missing) }, { text: JSON.stringify(risk) });
    await expect(f.run()).resolves.toMatchObject({ riskAssessment: risk });
    expect(wire.fetchImpl).toHaveBeenCalledTimes(2);
    for (const i of [0, 1]) {
      const body = wire.body(i);
      const text = route === "responses" ? body.input : body.messages[1].content;
      const schema = route === "responses" ? body.text.format.schema : JSON.parse(text.split("逐项核对英文逗号、引号和括号闭合。\n").at(-1));
      const example = JSON.parse(text.split("【本次数据实例格式】\n").at(-1).split("\n仅参照键名")[0]);
      expect(Object.keys(example)).toEqual(schema.required);
      expect(Object.keys(example)).toEqual(Object.keys(schema.properties));
      expect(Object.keys(example)).toEqual(Object.keys(risk));
      expect(text).toContain(f.input._originalStoryText);
      expect(text).not.toMatch(/PRIVATE_FAILED|校验反馈中的键名不能写进回答|先写 businessConstraints/u);
      if (i) {
        expect(text).toContain("RiskAssessor response/technicalRisks");
        expect(text).toContain("路径提到的必填字段仍须输出");
      }
    }
  });
  it.each(["chat", "responses"])("does not synthesize missing risks after malformed JSON on %s", async route => {
    if (route === "responses") vi.stubEnv("WORKLOOM_VIDEO_RISK_RESPONSE_FORMAT", "json_schema");
    const f = fixture();
    const missing = { businessConstraints: risk.businessConstraints, mitigationSuggestions: risk.mitigationSuggestions };
    const wire = nativeAgent(f, "risk", { text: '{"technicalRisks":[' }, { text: JSON.stringify(missing) }, { text: JSON.stringify(risk) });
    await expect(f.run()).rejects.toMatchObject({ details: { path: "RiskAssessor response/technicalRisks", keyword: "required" } });
    expect(wire.fetchImpl).toHaveBeenCalledTimes(2);
  });
});
