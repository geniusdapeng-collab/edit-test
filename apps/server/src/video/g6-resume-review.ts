/** Re-enter the real host gates with the original structured cards. No authoring or submission here. */
import { createRequire } from "node:module";
import { join } from "node:path";
import { fieldSpec, type ApprovalCallback, type VideoStudio } from "@hyperreality/video-studio";
import { renderSha256, canonicalRenderJson } from "./gen/compiled-request.js";
import type { G6ResumeContext } from "./g6-resume-runner.js";
import type { G7ResumeContext } from "./g7-resume-runner.js";

type Row = Record<string, unknown>;
type Result = Awaited<ReturnType<VideoStudio["runPreproduction"]>>;
function requireCurrent(value: unknown, code: string): asserts value {
  if (!value) throw new Error("G6_RESUME_" + code);
}
function requireFinal(value: unknown, code: string): asserts value {
  if (!value) throw new Error("G7_RESUME_" + code);
}

export async function reviewRecoveredPackage(input: G6ResumeContext, review: ApprovalCallback): Promise<Result> {
  const { runId, shots, cards, previousOutput, continuationDir } = input;
  const packageShots: Row[] = structuredClone(shots);
  const sameBinding = (s: Row, i: number) => {
    const source = shots[i];
    return source && s.shotId === source.shotId && s.duration === source.duration
      && canonicalRenderJson(s.portraits) === canonicalRenderJson(source.portraits)
      && canonicalRenderJson(s._workloomNarrativePortrait) === canonicalRenderJson(source._workloomNarrativePortrait);
  };
  requireCurrent(packageShots.length && packageShots.every((s,i) => sameBinding(s,i)
    && s.prompt === cards.sourceContracts[i]?.prompt), "SOURCE_CHANGED");
  const stages: Row = {};
  const prior = structuredClone(previousOutput.vendorConfirmations as Row);
  const confirmations: Row = { ...prior, priorPrompts: prior.prompts };
  const rejected = (): Result => ({ success: false, resumed: true, stages, confirmations });
  const report = () => packageShots.map(s => "### " + s.shotId + "（" + s.duration + " 秒）\n\n" + s.prompt).join("\n\n");
  const content = report();
  const verdict = await review({ gate: "G6_PROMPT", runId, vendorType: "prompts",
    title: "本轮原镜头提示词复审", contentMd: content, structuredArtifact: packageShots });
  confirmations.prompts = { ...verdict, report: content };
  if (!verdict.approved || verdict.fatal) return rejected();
  // G6 may have repaired a diagnosed field. G7 must see the resulting complete cards.
  requireCurrent(packageShots.length === shots.length && packageShots.every(sameBinding), "SHOT_DRIFT");
  const reviewed = structuredClone(packageShots);
  const final = await review({ gate: "G7_FINAL", runId, vendorType: "preproduction",
    title: "同轮复审后的预生产终审", contentMd: report(), structuredArtifact: packageShots });
  confirmations.preproduction = final;
  if (!final.approved || final.fatal) return rejected();
  requireCurrent(canonicalRenderJson(reviewed) === canonicalRenderJson(packageShots), "G7_DRIFT");
  const { RenderPipelineGuard } = createRequire(import.meta.url)("../../../../vendor/supermickey/hyperreality-system/engines/render-pipeline-guard.js");
  const guard = new RenderPipelineGuard({ strictMode: true, logPath: join(continuationDir, "pipeline-guard.json") });
  const result = guard.check(structuredClone(packageShots).map(shot => ({ ...shot, maxLength: fieldSpec().lengths.hardMax })));
  requireCurrent(result.pass === true && Array.isArray(result.errors) && !result.errors.length, "GUARD");
  const { sources, outputs } = cards.copies;
  requireCurrent(outputs.length && outputs.length === sources.length && outputs.every((f,i) =>
    f.sha256 === sources[i]?.sha256 && f.bytes === sources[i]?.bytes), "COPIES");
  stages.portraitStudio = { status: "completed", characters: 1, products: 0, completedPortraits: outputs.length,
    pendingPortraits: 0, reusedPortraits: outputs.length, generatedPortraits: 0 };
  stages.pipelineGuard = result;
  stages.productionEngine = { shots: reviewed, prompts: packageShots, mode: "same-attempt-g6" };
  stages.directorSkills = { details: reviewed.map(s => ({
    shotId: s.shotId, promptHash: renderSha256(String(s.prompt)),
    directiveHash: (s._workloomSkillPlan as Row | undefined)?.directiveHash,
    skills: Array.isArray(s._cinematicDirectives) ? s._cinematicDirectives.map((d: Row) => ({
      file: d.file, skill_id: d.skill_id, techniqueHash: d.techniqueHash, instructionHash: renderSha256(String(d.instruction)),
      retained: typeof d.instruction === "string" && !!d.instruction && String((s.fields as Row).director_instruction).includes(d.instruction)
        && String(s.prompt).includes(d.instruction),
    })) : [],
  })) };
  return { success: true, resumed: true, shots: reviewed, prompts: packageShots, stages, confirmations };
}

/**
 * Re-enter only the deterministic G7 gate with the exact cards and G6
 * approval that were reviewed before. No G6 reviewer or prompt-quality call
 * happens here; G6 evidence is already verified and seeded by the worker.
 */
export async function reviewRecoveredFinalPackage(input: G7ResumeContext, review: ApprovalCallback): Promise<Result> {
  const { runId, shots, previousOutput, continuationDir, portraitCount } = input;
  const packageShots: Row[] = structuredClone(shots);
  requireFinal(packageShots.length && packageShots.every((shot, i) => {
    const source = shots[i];
    return source && shot.shotId === source.shotId && shot.duration === source.duration
      && shot.prompt === source.prompt && canonicalRenderJson(shot.fields) === canonicalRenderJson(source.fields)
      && canonicalRenderJson(shot.portraits) === canonicalRenderJson(source.portraits)
      && canonicalRenderJson(shot._workloomNarrativePortrait) === canonicalRenderJson(source._workloomNarrativePortrait);
  }), "SOURCE_CHANGED");
  const stages: Row = {};
  const prior = structuredClone(previousOutput.vendorConfirmations as Row);
  const confirmations: Row = { ...prior };
  const rejected = (): Result => ({ success: false, resumed: true, stages, confirmations });
  const report = () => packageShots.map(s => "### " + s.shotId + "（" + s.duration + " 秒）\n\n" + s.prompt).join("\n\n");
  const final = await review({ gate: "G7_FINAL", runId, vendorType: "preproduction",
    title: "同轮复用已通过 G6 的预生产终审", contentMd: report(), structuredArtifact: packageShots });
  confirmations.preproduction = final;
  if (!final.approved || final.fatal) return rejected();
  requireFinal(canonicalRenderJson(packageShots) === canonicalRenderJson(shots), "G7_DRIFT");
  const { RenderPipelineGuard } = createRequire(import.meta.url)("../../../../vendor/supermickey/hyperreality-system/engines/render-pipeline-guard.js");
  const guard = new RenderPipelineGuard({ strictMode: true, logPath: join(continuationDir, "pipeline-guard.json") });
  const result = guard.check(structuredClone(packageShots).map(shot => ({ ...shot, maxLength: fieldSpec().lengths.hardMax })));
  requireFinal(result.pass === true && Array.isArray(result.errors) && !result.errors.length, "GUARD");
  stages.portraitStudio = { status: "completed", characters: 1, products: 0, completedPortraits: portraitCount,
    pendingPortraits: 0, reusedPortraits: portraitCount, generatedPortraits: 0 };
  stages.pipelineGuard = result;
  stages.productionEngine = { shots: structuredClone(packageShots), prompts: packageShots, mode: "same-attempt-g7" };
  return { success: true, resumed: true, shots: structuredClone(packageShots), prompts: packageShots, stages, confirmations };
}
