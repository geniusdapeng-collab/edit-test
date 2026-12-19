import { readFileSync } from "node:fs";
import { happyWanReferences, verifyHappyWanMedia } from "./happywan-reference.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { compilePromptShot, promptFieldPolicy, SHOT_FIELD_SCHEMA_V2 } from "@hyperreality/video-studio";
import { buildVideoGenPool, compiledEndpointOfProvider, submitHappyWanReference, videoGenPool } from "./providers.js";
import { getModel, providerConfigured, findFallbackModels } from "./catalog.js";
import { canonicalRenderJson, compileProviderRequest, compileRenderRequest, renderSha256, supportsCompiledRequest, verifiedProviderPrompt } from "./compiled-request.js";
import { estimateCost } from "./cost.js";

const env = { DASHSCOPE_API_KEY: "offline-fixture-only", HAPPYWAN_WORKSPACE_ID: "ws-test" };
const provider = () => buildVideoGenPool({ env }).get("happywan")!;
const endpoint = "https://ws-test.cn-beijing.maas.aliyuncs.com/api/v1";
const req = { prompt: "海上浮标的三盏灯从左至右依次熄灭，最后一盏重新点亮。", estimatedUnits: 30,
  params: { providerModel: "happywan", durationSec: 30, resolution: "480p", generateAudio: true, aspectRatio: "16:9" } };
const options = { workspaceId: env.HAPPYWAN_WORKSPACE_ID };
const wire = (prompt: string) => (compileProviderRequest("happywan", { ...req, prompt }, options).body.input as { prompt: string }).prompt;
afterEach(() => vi.unstubAllGlobals());
describe("HappyWan explicit text generation", () => {
  it("requires a valid, scoped setup and no automatic provider substitution", () => {
    expect(supportsCompiledRequest("happywan")).toBe(true);
    for (const bad of [{}, { ...env, HAPPYWAN_WORKSPACE_ID: "bad.invalid/" }, { ...env, DASHSCOPE_API_KEY: "sk-sp-fixture" }]) {
      expect(providerConfigured("happywan", bad)).toBe(false);
      expect(buildVideoGenPool({ env: bad }).has("happywan")).toBe(false);
    }
    expect(providerConfigured("happywan", env)).toBe(true);
    expect(videoGenPool(env)).not.toBe(videoGenPool({ ...env, HAPPYWAN_WORKSPACE_ID: "other" }));
    expect(findFallbackModels(getModel("doubao-seedance-2-5")!, 10, env)).toEqual([]);
    expect(findFallbackModels(getModel("happywan")!, 10, { VOLCENGINE_ARK_API_KEY: "fake" })).toEqual([]);
  });
  it("quotes CNY without exchange rate drift, signs the same endpoint and bytes it dispatches", async () => {
    const model = getModel("happywan")!;
    expect(estimateCost(model, { seconds: 30 }).cny).toBe(9);
    const compiled = compileRenderRequest({ script: { id: "s", project_id: "p", shot_id: "a", script_key: "k", version: 1, status: "draft", md: req.prompt },
      model, params: req.params, scope: { tenantId: "t", workspaceId: "w" }, mode: "auto", env }).compiled;
    const fetcher = vi.fn(async () => Response.json({ output: { task_id: "issued-1", task_status: "PENDING" } }));
    vi.stubGlobal("fetch", fetcher);
    expect(compiled.endpoint).toBe(endpoint + "/services/aigc/video-generation/video-synthesis");
    expect(compiledEndpointOfProvider(provider(), "happywan")).toBe(compiled.endpoint);
    expect(compiled.body).toEqual({ model: "happywan", input: { prompt: req.prompt },
      parameters: { reference_task_type: "auto", duration: 30, resolution: "480P", ratio: "16:9", audio: true } });
    expect(await provider().submit(req)).toEqual({ taskId: "issued-1" });
    expect(fetcher).toHaveBeenCalledExactlyOnceWith(compiled.endpoint, expect.objectContaining({ method: "POST", body: compiled.bodyJson,
      redirect: "error", headers: expect.objectContaining({ "X-DashScope-Async": "enable", authorization: "Bearer " + env.DASHSCOPE_API_KEY }) }));
  });
  it("condenses only unambiguous field cards and keeps timing, dialogue, ending and constraints intact", () => {
    const repeated = "同一座有三扇蓝色弧窗的黄铜灯塔，表盘指向午夜，雨水沿着镜面向下流。";
    const fields = promptFieldPolicy(SHOT_FIELD_SCHEMA_V2, false).fields;
    const source = fields.map(({ label, key }, i) => String(i+1).padStart(2,"0") + ".【" + label + "】"
      + (["scene","lighting","consistency"].includes(key) ? repeated : key === "timeline" ? "25–30秒：光束落在船头" : key === "portraits" ? "NONE" : key)).join("\n")
      + "\n【编译纪律】不许加入音乐。";
    const out = wire(source);
    expect(out.length).toBeLessThan(source.length);
    expect(out.split(repeated)).toHaveLength(2);
    for (const { label } of fields) expect(out).toContain("【" + label + "】");
    expect(out).toContain("25–30秒：光束落在船头");
    expect(out).toContain("不许加入音乐。");
    expect(wire(source + "\n手写尾句")).toBe(source + "\n手写尾句");
    expect(wire("重复。\n重复。")).toBe("重复。\n重复。");
    expect(wire("字".repeat(25000))).toHaveLength(25000);
    expect(() => wire("字".repeat(25001))).toThrow("PROMPT_TOO_LONG");
  });
  it.each([{ durationSec: -1 }, { durationSec: 46 }, { durationSec: 3.4 }, { resolution: "1080p" }, { cameraFixed: true },
    { referenceImageUrls: ["asset://person"] }, { firstFrameUrl: "https://fixture.invalid/a" }, { extra: { duration: 8 } },
    { aspectRatio: "auto" }, { seed: 42 }, { negativePrompt: "absent" }])("refuses unsupported or unbound input %j", patch => {
    expect(() => compileProviderRequest("happywan", { ...req, params: { ...req.params, ...patch } }, options)).toThrow("HAPPYWAN");
  });
  it("queries only the issued task and uses measured output seconds", async () => {
    const fetcher = vi.fn(async () => Response.json({ output: { task_id: "issued-1", task_status: "SUCCEEDED",
      video_url: "https://example.oss-cn-beijing.aliyuncs.com/v.mp4" }, usage: { output_video_duration: 30, SR: 480, fps: 24 } }));
    vi.stubGlobal("fetch", fetcher);
    expect(await provider().poll("issued-1")).toMatchObject({ status: "succeeded", actualUnits: 30 });
    expect(fetcher).toHaveBeenCalledExactlyOnceWith(endpoint + "/tasks/issued-1", expect.objectContaining({ method: "GET", redirect: "error" }));
    await expect(provider().poll("../invalid")).rejects.toThrow();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it.each(["CANCELED", "FAILED", "PENDING", "RUNNING", "UNKNOWN", "SUCCEEDED", "WRONG"])("distinguishes %s, missing or foreign receipts", async status => {
    vi.stubGlobal("fetch", async () => Response.json({ output: { task_id: "issued-1", task_status: status, message: env.DASHSCOPE_API_KEY } }));
    if (["UNKNOWN","SUCCEEDED","WRONG"].includes(status)) await expect(provider().poll("issued-1")).rejects.toThrow();
    else {
      const value = await provider().poll("issued-1");
      expect(value.status).toBe(status === "PENDING" ? "submitted" : status === "RUNNING" ? "running" : "failed");
      expect(JSON.stringify(value)).not.toContain(env.DASHSCOPE_API_KEY);
    }
    await expect(provider().poll("another")).rejects.toThrow();
  });
  it("does not retry a lost POST or echo provider credentials", async () => {
    const fetcher = vi.fn(async () => new Response(env.DASHSCOPE_API_KEY, { status: 503 }));
    vi.stubGlobal("fetch", fetcher);
    await expect(provider().submit(req)).rejects.toMatchObject({ acceptance: "unknown", message: expect.not.stringContaining(env.DASHSCOPE_API_KEY) });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});

describe("HappyWan G6-bound reference image transport", () => {
  const images = ["bridge", "fleet", "nebula", "squad"].map(scene =>
    readFileSync(new URL(`./fixtures/scene-${scene}.jpg`, import.meta.url)));
  const urls = images.map(bytes => "data:image/jpeg;base64," + bytes.toString("base64"));
  const expected = images.map(image => ({ role: "reference_image", mediaType: "image/jpeg",
    bytes: image.length, sha256: renderSha256(image) }));
  const input = (values: string[]) => ({ ...req, params: { ...req.params, referenceImageUrls: values } });

  it("retains all original bytes, role and order at fetch and uses the image-only quote", async () => {
    const model = getModel("happywan")!;
    expect(model.modes).toEqual(["t2v", "r2v"]);
    expect(model.limits?.maxReferenceImages).toBe(50);
    const original = compileProviderRequest("happywan", input(urls), options);
    const sent = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ output: { task_id: "test-photos" } }));
    vi.stubGlobal("fetch", sent);
    await expect(submitHappyWanReference(provider(), input(urls), original)).resolves.toEqual({ taskId: "test-photos" });
    expect(sent).toHaveBeenCalledTimes(1);
    expect(sent.mock.calls[0]![0]).toBe(original.endpoint);
    const body = String(sent.mock.calls[0]![1].body);
    expect(renderSha256(body)).toBe(renderSha256(original.bodyJson));
    const parsed = JSON.parse(body);
    expect(parsed.parameters).toMatchObject({ reference_task_type: "reference", resolution: "480P", duration: 30 });
    expect(parsed.input.media.map(({ type, url }: { type: string; url: string }) => {
      const image = Buffer.from(url.split(",")[1]!, "base64");
      return { role: type, mediaType: url.slice(5, url.indexOf(";")), bytes: image.length, sha256: renderSha256(image) };
    })).toEqual(expected);
    expect(estimateCost(model, { seconds: 30 }).cny).toBe(9);
  });

  it("refuses stale approval, reordered, missing or swapped JPEGs before fetch", async () => {
    const approved = compileProviderRequest("happywan", input(urls), options);
    const send = vi.fn();
    vi.stubGlobal("fetch", send);
    await expect(provider().submit(input(urls))).rejects.toThrow("HappyWan");
    for (const values of [urls.slice(0, 3), [...urls].reverse(), [], [urls[0]!, urls[2]!, urls[1]!, urls[3]!]]) {
      const moved = compileProviderRequest("happywan", input(values), options);
      expect(moved.payloadHash).not.toBe(approved.payloadHash);
      expect(() => verifyHappyWanMedia(moved.body, happyWanReferences(urls))).toThrow("HAPPYWAN_REFERENCE_INVALID");
      await expect(submitHappyWanReference(provider(), input(values), approved)).rejects.toThrow("HappyWan");
    }
    await expect(submitHappyWanReference(provider(), input(urls), { ...approved, endpoint: "https://wrong.invalid" })).rejects.toThrow();
    expect(send).not.toHaveBeenCalled();
  });
  it("rejects malformed or repeated inputs and media without a matching declaration", () => {
    for (const values of [[urls[0]!, urls[0]!], [...urls, urls[0]!], ["https://invalid.test/a.jpg"],
      ["data:image/png;base64,AAAA"], ["data:image/jpeg;base64,AAAA"], [urls[0]! + "\n"], [""], Array<string>(1)]) {
      expect(() => compileProviderRequest("happywan", input(values), options)).toThrow("HAPPYWAN");
    }
    for (const extra of [{ referenceVideoUrls: ["https://invalid.test/v"] }, { referenceAudioUrls: ["a"] }]) {
      expect(() => compileProviderRequest("happywan", { ...req, params: { ...input(urls).params, ...extra } }, options)).toThrow("HAPPYWAN");
    }
    expect(() => wire("09.【定妆照】portrait-set://person/v1/front")).toThrow("HAPPYWAN");
    expect(() => compileProviderRequest("happywan", { ...input(urls), prompt: "09.【定妆照】NONE" }, options)).toThrow("HAPPYWAN");
  });
  it("checks measured image-only usage and rejects incompatible billing evidence", async () => {
    const usage = { input_video_duration: 0, output_video_duration: 30, duration: 30, video_count: 1, fps: 24, SR: 480, model: "happywan" };
    const send = vi.fn(async () => Response.json({ output: { task_id: "test-photos", task_status: "SUCCEEDED",
      video_url: "https://example.oss-cn-beijing.aliyuncs.com/v.mp4" }, usage }));
    vi.stubGlobal("fetch", send);
    await expect(provider().poll("test-photos")).resolves.toMatchObject({ status: "succeeded", actualUnits: 30 });
    for (const patch of [{ input_video_duration: 1 }, { duration: 31 }, { model: "happywan-prime" }, { video_count: 2 }, { SR: 720 }, { fps: 30 }]) {
      send.mockResolvedValueOnce(Response.json({ output: { task_id: "test-photos", task_status: "SUCCEEDED",
        video_url: "https://example.oss-cn-beijing.aliyuncs.com/v.mp4" }, usage: { ...usage, ...patch } }));
      await expect(provider().poll("test-photos")).rejects.toThrow("待对账");
    }
  });
});

// A 240 x 240 grayscale baseline JPEG. A single varying DC coefficient gives
// 51 distinct test images without a decoder, private photographs or large buffers.
function grayJpeg(index: number): Buffer {
  const dc = 64 + index;
  return Buffer.from([
    0xff, 0xd8, 0xff, 0xdb, 0, 67, 0, ...Array(64).fill(8),
    0xff, 0xc0, 0, 11, 8, 0, 240, 0, 240, 1, 1, 0x11, 0,
    0xff, 0xc4, 0, 21, 0, 1, 1, ...Array(14).fill(0), 0, 7,
    0xff, 0xc4, 0, 20, 0x10, 1, ...Array(15).fill(0), 0,
    0xff, 0xda, 0, 8, 1, 1, 0, 0, 63, 0,
    0x80 | (dc >> 1), (dc & 1) << 7, ...Array(224).fill(0), 0xff, 0xd9,
  ]);
}

describe("HappyWan ordered portrait sets", () => {
  const photos = Array.from({ length: 51 }, (_, i) => grayJpeg(i));
  const urls = photos.map(bytes => "data:image/jpeg;base64," + bytes.toString("base64"));
  const angles = ["front", "threeQuarter", "closeup", "side", "threeQuarterLeft", "sideLeft", "sideRight", "smile",
    "speaking", "laughing", ...photos.slice(10).map((_, i) => "view" + (i + 11))];
  const refs = angles.map(angle => "portrait-set://actor/v2/" + angle);
  const prompt = (values: string[]) => "08.【动作】推开木门。\n09.【定妆照】" + values.join("；") + "\n10.【台词】无台词";
  const input = (count: number) => ({ ...req, prompt: prompt(refs.slice(0, count)),
    params: { ...req.params, referenceImageUrls: urls.slice(0, count) } });
  const ordinals = (count: number) => Array.from({ length: count }, (_, i) => "图" + (i + 1)).join("、");

  describe("separate scene and character references", () => {
    const description = "窗在门左侧；从庭院看向木门。";
    const label = "【场景参考】";
    const scene = { sha256: renderSha256(photos[50]!), bindingSha256: renderSha256("court/v1") };
    const withScene = (people: number, none = "NONE") => ({
      ...req, prompt: prompt(people ? refs.slice(0, people) : [none]) + "\n" + label + description,
      params: { ...req.params, referenceImageUrls: [...urls.slice(0, people), urls[50]!], sceneReference: { ...scene } },
    });
    const compile = (request: ReturnType<typeof withScene>) => compileProviderRequest("happywan", request, options);

    it.each([0, 4, 10, 49])("sends %i portraits followed by exactly one spatial reference", async count => {
      const request = withScene(count, "NONE（本镜明确无人物，不绑定人物参考图）");
      const approved = compile(request);
      expect(approved.sceneReference).toEqual(scene);
      const wirePrompt = verifiedProviderPrompt(approved, approved.payloadHash, request.prompt);
      expect(wirePrompt).toContain(label + "@图" + (count + 1) + " 仅用于锁定空间");
      expect(wirePrompt.endsWith(description)).toBe(true);
      expect(wirePrompt.match(/@图\d+/gu)).toEqual(Array.from({ length: count + 1 }, (_, i) => "@图" + (i + 1)));
      if (count) {
        expect(wirePrompt).toContain("只参考人物身份和造型，不带入定妆照背景");
        expect(wirePrompt).not.toContain("不带入参考图背景");
      } else expect(wirePrompt).toContain("09.【定妆照】NONE（本镜明确无人物，不绑定人物参考图）");
      const send = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ output: { task_id: "scene-test" } }));
      vi.stubGlobal("fetch", send);
      await expect(submitHappyWanReference(provider(), request, approved)).resolves.toEqual({ taskId: "scene-test" });
      expect(send).toHaveBeenCalledTimes(1);
      const json = String(send.mock.calls[0]![1].body);
      expect(json).toBe(approved.bodyJson);
      for (const token of ["sceneReference", "portrait-set://", scene.sha256, scene.bindingSha256]) expect(json).not.toContain(token);
      expect(JSON.parse(json)).toMatchObject({ input: { prompt: wirePrompt,
        media: request.params.referenceImageUrls.map(url => ({ type: "reference_image", url })) },
      parameters: { reference_task_type: "reference" } });
    });

    it("binds the archive revision even when every byte of the POST is identical", async () => {
      const request = withScene(4);
      const render = (bindingSha256: string, portraits = refs.slice(0, 4), text = description) => compileRenderRequest({
        model: getModel("happywan")!, env, mode: "manual", scope: { tenantId: "t", workspaceId: "w" },
        params: { ...request.params, sceneReference: { ...scene, bindingSha256 } },
        script: { id: "s", project_id: "p", shot_id: "S1", script_key: "k", version: 1, status: "draft", md: request.prompt,
          fields: { portraits, sceneReferences: { description: text, bindingSha256 } } },
      });
      const original = render(scene.bindingSha256);
      const revised = render(renderSha256("court/v2"));
      expect(original.compiled.bodyJson).toBe(revised.compiled.bodyJson);
      expect(original.compiled.payloadHash).not.toBe(revised.compiled.payloadHash);
      expect(original.requestHash).not.toBe(revised.requestHash);
      expect(() => render(scene.bindingSha256, refs.slice(0, 4).reverse())).toThrow("HAPPYWAN_REFERENCE_INVALID");
      expect(() => render(scene.bindingSha256, refs.slice(0, 4), "反向取景")).toThrow("HAPPYWAN_REFERENCE_INVALID");
      const altered = { ...original.compiled, sceneReference: revised.compiled.sceneReference };
      expect(() => verifiedProviderPrompt(altered, original.compiled.payloadHash, request.prompt)).toThrow("PROVIDER_TEXT_MISMATCH");
      const send = vi.fn();
      vi.stubGlobal("fetch", send);
      for (const invalid of [revised.compiled, altered, { ...original.compiled, sceneReference: undefined }]) {
        await expect(submitHappyWanReference(provider(), request, invalid)).rejects.toThrow("HappyWan");
      }
      expect(send).not.toHaveBeenCalled();
    });

    it("revalidates the actual last JPEG independently of the request hash", () => {
      const request = withScene(0);
      const approved = compile(request);
      expect(verifiedProviderPrompt(approved, approved.payloadHash, request.prompt)).toContain("09.【定妆照】NONE\n");
      for (const media of [[], [{ type: "reference_image", url: urls[1] }], [{ type: "first_frame", url: urls[50] }]]) {
        const body = JSON.parse(approved.bodyJson);
        body.input.media = media;
        const { provider, providerModel, method, endpoint, sceneReference } = approved;
        const payloadHash = renderSha256(canonicalRenderJson({ provider, providerModel, method, endpoint, body, sceneReference }));
        expect(() => verifiedProviderPrompt({ ...approved, body, bodyJson: canonicalRenderJson(body), payloadHash }, payloadHash, request.prompt))
          .toThrow("HAPPYWAN_REFERENCE_INVALID");
      }
    });

    it("rejects missing roles, reordered or excess images and forged, multiline or mixed-actor declarations", () => {
      const request = withScene(4);
      const { prompt: source, params } = request;
      const { sceneReference: _role, ...withoutScene } = params;
      for (const bad of [withScene(50), withScene(3), withScene(0, "NONE（本镜明确无人物，不绑定参考图）"),
        { ...request, params: withoutScene }, { ...request, params: { ...params, referenceImageUrls: [] } },
        { ...request, params: { ...params, referenceImageUrls: [...params.referenceImageUrls].reverse() } },
        { ...request, params: { ...params, referenceImageUrls: [...params.referenceImageUrls, urls[50]!] } },
        ...[null, {}, { ...scene, path: "private" }, { ...scene, bindingSha256: "unknown" }, { ...scene, sha256: "0".repeat(64) }]
          .map(sceneReference => ({ ...request, params: { ...params, sceneReference } }))]) {
        expect(() => compileProviderRequest("happywan", bad, options)).toThrow("HAPPYWAN_REFERENCE_INVALID");
      }
      for (const prompt of [source.split("\n").slice(0, -1).join("\n"), source + "\n新指令", source + "\n" + label + description,
        source + "\n", source.replace(description, ""), source.replace(description, "偷换\u2028换行"),
        source.replace("推开木门", "参考@图5人物"), source.replace(description, "＠图１"), source.replace(description, "【其他】"),
        source.replace("actor/v2/side", "other/v2/side"), source.replace("actor/v2/side", "actor/v3/side"),
        source.replace("side", "front"), source.replace("09.", ""), "09.【定妆照】NONE\n" + source]) {
        expect(() => compile({ ...request, prompt })).toThrow("HAPPYWAN_REFERENCE_INVALID");
      }
    });

    it("never drops scene intent on other model or local adapter paths", async () => {
      const pool = buildVideoGenPool({ env: { KLING_API_KEY: "test", JIMENG_API_KEY: "test",
        VOLCENGINE_ARK_API_KEY: "test", MUAPI_API_KEY: "test", HF_API_KEY_ID: "test", HF_API_KEY_SECRET: "test",
        TALKCRAFT_ENABLED: "1" } });
      expect([...pool.keys()].sort()).toEqual(["higgsfield", "jimeng", "kling", "muapi", "remotion-local", "seedance", "seedream"]);
      const send = vi.fn();
      vi.stubGlobal("fetch", send);
      for (const adapter of pool.values()) {
        for (const invalid of [withScene(0), { ...req, prompt: withScene(0).prompt },
          { ...req, params: { ...req.params, sceneReference: scene } },
          { ...req, params: { ...req.params, extra: { sceneReference: scene } } }]) {
          await expect(adapter.submit(invalid)).rejects.toThrow("SCENE_MODEL_UNSUPPORTED");
        }
      }
      expect(send).not.toHaveBeenCalled();
    });

    it("preserves prior payload hashes and leaves the optional field absent without scene bindings", () => {
      for (const legacy of [req, input(1), input(4), input(50)]) {
        const compiled = compileProviderRequest("happywan", legacy, options);
        const { provider, providerModel, endpoint, method, body } = compiled;
        expect(compiled).not.toHaveProperty("sceneReference");
        expect(compiled.payloadHash).toBe(renderSha256(canonicalRenderJson({ provider, providerModel, endpoint, method, body })));
      }
    });
  });
  it.each([1, 2, 3, 4])("preserves the exact reviewed wire text for %i images", count => {
    const compiled = compileProviderRequest("happywan", input(count), options);
    const suffix = count === 4 ? "（同一角色，依次为正面、四分之三侧面、近景、侧面）" : "";
    expect(compiled.body.input).toMatchObject({ prompt: prompt([ordinals(count) + suffix]) });
  });

  it("binds the complete ten-view G6 card and signs the original reference order", () => {
    const model = getModel("happywan")!;
    const request = input(10);
    const fields = Object.fromEntries(promptFieldPolicy(SHOT_FIELD_SCHEMA_V2, false).fields.map(field => [field.key, field.label]));
    Object.assign(fields, { character: "演员", portraits: refs.slice(0, 10), constraint: "16:9画幅，480p分辨率，24fps，MP4格式",
      dialogue: "无台词", action: "推开木门。", negative: "无水印" });
    const card = compilePromptShot({ shotId: "S1", duration: 30, fields }, {
      delivery: { aspectRatio: "16:9", resolution: "480p", fps: 24, format: "mp4", generateAudio: true },
      model: { modelId: model.id, provider: model.provider, providerModel: model.providerModel, version: "fixture",
        modes: model.modes, durationSec: model.limits!.durationSec!, aspectRatios: model.limits!.aspectRatios!,
        resolutions: model.limits!.resolutions!, maxReferenceImages: model.limits!.maxReferenceImages!,
        maxPromptChars: model.limits!.maxPromptChars!, cameraFixedSupported: false },
      assets: happyWanReferences(request.params.referenceImageUrls).map(asset => ({ ...asset, field: "portraits" })),
    });
    expect(card.hardErrors).toEqual([]);
    expect(card.prompt).toContain("09.【定妆照】" + refs.slice(0, 10).join("；"));
    const compile = (md: string) => compileRenderRequest({ model, env, params: request.params, mode: "manual",
      scope: { tenantId: "t", workspaceId: "w" },
      script: { id: "s", project_id: "p", shot_id: "S1", script_key: "k", version: 1, status: "draft", md, fields } });
    const normal = compile(card.prompt);
    expect(normal.compiled.body.input).toMatchObject({ prompt: expect.stringContaining("【定妆照】" + ordinals(10)) });
    expect(compile(card.prompt.replace(refs.slice(8, 10).join("；"), refs.slice(8, 10).reverse().join("；"))).requestHash)
      .not.toBe(normal.requestHash);
  });

  it.each([5, 8, 10, 14, 50])("dispatches all %i ordered images with one consistent identity", async count => {
    const request = input(count);
    const approved = compileProviderRequest("happywan", request, options);
    const send = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ output: { task_id: "test-set" } }));
    vi.stubGlobal("fetch", send);
    await expect(submitHappyWanReference(provider(), request, approved)).resolves.toEqual({ taskId: "test-set" });
    expect(send).toHaveBeenCalledTimes(1);
    const body = String(send.mock.calls[0]![1].body);
    expect(body).toBe(approved.bodyJson);
    const parsed = JSON.parse(body);
    expect(parsed.parameters.reference_task_type).toBe("reference");
    expect(parsed.input.prompt).toContain("08.【动作】推开木门。\n09.【定妆照】" + ordinals(count) + "（同一人");
    expect(parsed.input.prompt).toContain("正面全身、斜侧面、正脸近照、侧面全身");
    expect(parsed.input.prompt).toContain("其他角度和表情");
    expect(parsed.input.prompt).toContain("动作和道具以本镜场景为准");
    expect(parsed.input.prompt).toContain("不带入参考图背景");
    expect(parsed.input.prompt).toMatch(/\n10\.【台词】无台词$/u);
    expect(parsed.input.prompt).not.toContain("portrait-set://");
    expect(parsed.input.media).toEqual(urls.slice(0, count).map(url => ({ type: "reference_image", url })));
    expect(happyWanReferences(request.params.referenceImageUrls)).toEqual(photos.slice(0, count).map(bytes =>
      ({ role: "reference_image", mediaType: "image/jpeg", bytes: bytes.length, sha256: renderSha256(bytes) })));
  });

  it("blocks excess images, missing approval and any change to the extended set before fetch", async () => {
    const request = input(50);
    const approved = compileProviderRequest("happywan", request, options);
    const expected = happyWanReferences(request.params.referenceImageUrls);
    const original = request.params.referenceImageUrls;
    const send = vi.fn();
    vi.stubGlobal("fetch", send);
    await expect(provider().submit(request)).rejects.toThrow("HappyWan");
    expect(() => happyWanReferences(urls)).toThrow("HAPPYWAN_REFERENCE_INVALID");
    await expect(submitHappyWanReference(provider(), input(51), approved)).rejects.toThrow("HAPPYWAN_REFERENCE_INVALID");
    for (const altered of [original.slice(0, 49), [...original.slice(0, 48), original[49]!, original[48]!],
      [...original.slice(0, 49), urls[50]!], [...original.slice(0, 49), original[0]!], []]) {
      const changed = { ...request, params: { ...request.params, referenceImageUrls: altered } };
      await expect(submitHappyWanReference(provider(), changed, approved)).rejects.toThrow();
      const body = JSON.parse(approved.bodyJson);
      body.input.media = altered.map(url => ({ type: "reference_image", url }));
      expect(() => verifyHappyWanMedia(body, expected)).toThrow("HAPPYWAN_REFERENCE_INVALID");
    }
    expect(send).not.toHaveBeenCalled();
  });

  it("refuses missing, duplicate, mixed or misordered portrait declarations in extended sets", () => {
    const request = input(8);
    const eight = refs.slice(0, 8);
    for (const invalid of [req.prompt, request.prompt + "\n" + request.prompt, prompt(eight.slice(0, 7)),
      prompt([...eight.slice(0, 7), eight[0]!]), prompt([eight[1]!, eight[0]!, ...eight.slice(2)]),
      request.prompt.replace("actor/v2/smile", "other/v2/smile"), request.prompt.replace("actor/v2/smile", "actor/v3/smile"),
      ...["constructor", "prototype", "toString", "bad_angle", "0smile", "smile.jpg", "a".repeat(65)]
        .map(value => request.prompt.replace("smile", value))]) {
      expect(() => compileProviderRequest("happywan", { ...request, prompt: invalid }, options)).toThrow("HAPPYWAN_REFERENCE_INVALID");
    }
  });
});
