// Offline text-only preview. No keys, no database, no model, no approval.
import { readFileSync } from "node:fs";
import {
  importCompactPlan,
  resolveControls,
  controlImpact,
  controlLockIssues,
} from "../../packages/video-studio/src/shot-controls.ts";
import {
  controlledCompile,
  controlledHandoff,
  projectControlSources,
} from "../../packages/video-studio/src/control-projection.ts";
import { compilePromptShot } from "../../packages/video-studio/src/prompt-compiler.ts";
import { sha256Json } from "../../packages/video-studio/src/prompt-contract.ts";
import { getModel } from "../../apps/server/src/video/gen/catalog.ts";
import { happyWanBody } from "../../apps/server/src/video/gen/happywan.ts";
import { controlDelivery } from "../../apps/server/src/video/control-delivery.ts";

const read = (file) => JSON.parse(readFileSync(file, "utf8"));
const [file, seconds, compare] = process.argv.slice(2);
if (!file) throw new Error("需要计划 JSON 路径，可选总秒数及上一个版本路径");
const model = getModel("happywan");
const parse = (file) => {
  const raw = read(file);
  const duration = seconds === undefined ? raw.shots.reduce((sum, s) => sum + s.duration, 0) : Number(seconds);
  return importCompactPlan(raw, { duration, ...model.limits.durationSec });
};
const plan = parse(file);
const old = compare ? parse(compare) : null;
const locks = old ? controlLockIssues(old, plan) : [];
if (locks.length) throw new Error(JSON.stringify(locks));
const delivery = { resolution: "480p", aspectRatio: "9:16", generateAudio: true, fps: 24, format: "mp4" };
const options = {
  model: {
    modelId: model.id,
    provider: model.provider,
    providerModel: model.providerModel,
    version: "sandbox",
    modes: model.modes,
    ...model.limits,
    cameraFixedSupported: false,
  },
  delivery,
};
const resolved = resolveControls(plan);
const out = {
  preview: true,
  approved: false,
  dispatched: false,
  plan,
  delivery,
  impact: old ? controlImpact(old, plan) : plan.shots.map((s) => s.shotId),
  resolved: resolved.shots,
};
if (plan.shots.some((s) => s.cast)) {
  out.pending = ["有人物的镜头需由正式选角与档案服务绑定人物和图序，离线预览止于创作层。"];
} else {
  const suggestions = {
    director_instruction: "完整呈现本镜动作及其结果。",
    baseline: "自然呈现主体与空间。",
    lighting: "沿用场景中的现有光源。",
    camera_movement: "保持视点稳定。",
    negative: "禁水印、额外对白和镜外配乐。",
    consistency: "保持同一主体和空间方向。",
    composition: "让主体和关键动作完整入画。",
    color_palette: "保持场景中的固有色。",
    depth_of_field: "保持主体清晰。",
    mood: "依据动作自然呈现。",
    bright_constraint: "保留明暗层次。",
    character_constraint: "不增加出镜者。",
    props: "只用场景中明确的物件。",
    pacing: "自然速度。",
    audio: "保留现场环境声。",
    transition: "动作完成后切镜。",
  };
  const rows = plan.shots.map((s, i) => ({
    shotId: s.shotId,
    duration: s.duration,
    sceneType: s.opening ? "opening" : "content",
    noPeople: true,
    fields: { ...suggestions, ...resolved.shots[i].fields, constraint: "9:16画幅，480p分辨率，24fps，MP4格式" },
  }));
  const candidate = projectControlSources(plan, rows, !!plan.shots[0].opening);
  const compiled = candidate.map(({ source, required }) =>
    compilePromptShot(source, controlledCompile(options, required)),
  );
  const failures = compiled.flatMap((row) => row.hardErrors);
  if (failures.length) throw new Error(JSON.stringify(failures));
  const contracts = compiled.map((row) => row.contract);
  out.receipt = controlDelivery(plan, contracts);
  out.handoff = controlledHandoff(
    plan,
    candidate.map(({ source }) => source),
  );
  out.shots = compiled.map(({ contract, prompt, fieldValues }, i) => {
    const body = happyWanBody(model.providerModel, prompt, {
      durationSec: plan.shots[i].duration,
      resolution: delivery.resolution,
      aspectRatio: delivery.aspectRatio,
      generateAudio: true,
      outputFormat: "mp4",
      referenceImageUrls: [],
      negativePrompt: fieldValues.negative,
    });
    return {
      shotId: contract.shotId,
      count: contract.fieldCount,
      fields: fieldValues,
      suggested: Object.keys(suggestions).filter((key) => !resolved.shots[i].fields[key]),
      body,
      previewSha256: sha256Json(body),
    };
  });
}
console.log(JSON.stringify(out, null, 2));
