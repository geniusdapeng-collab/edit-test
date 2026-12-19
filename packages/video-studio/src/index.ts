/**
 * @hyperreality/video-studio —— SuperMickey 制作引擎 ↔ 视频经理运行时 适配层
 */
export * from "./gates.js";
export * from "./llm-adapter.js";
export * from "./llm-config.js";
export * from "./material-policy.js";
export * from "./av-sync.js";
export * from "./beat-verify.js";
export * from "./library-bpm.js";
export * from "./character-consistency.js";
export * from "./shot-order.js";
export * from "./cover-design.js";
export * from "./cover-platforms.js";
export * from "./platform-intent.js";
export * from "./sfx-synth.js";
export * from "./portrait-runtime.js";
export * from "./portrait-binding.js";
export * from "./character-archive.js";
export * from "./portrait-agent.js";
export * from "./portrait-decision.js";
export * from "./portrait-owner-authorization.js";
export * from "./likeness-policy.js";
export * from "./producer-gate.js";
export * from "./reference-anchor-contract.js";
export * from "./intent-continuity.js";
export * from "./frame-cadence.js";
export * from "./video-motion-measurement.js";
export * from "./shot-spec.js";
export * from "./prompt-contract.js";
export * from "./prompt-compiler.js";
export { inspectCinematicConflicts, applyCinematicFusion, planCinematicSkills, readCinematicDirectives } from "./cinematic-skill-policy.js";
export { visualReview, inspectContinuity, materialClaims, writingView, type MaterialClaim } from "./visual-grounding.js";
/** Shared text/JSON semantics for service-side controlled character selection. */
export { shotIntentHash, shotText, splitShotAssertions } from "./shot-intent.js";
export * from "./route-preflight.js";
export * from "./real-person-asset-sync.js";
export * from "./duration-rules.js";
export * from "./duration-contract.js";
export * from "./vendor-compat.js";
export * from "./confirmation.js";
export * from "./studio.js";
export * from "./render-scripts.js";
export * from "./stage-registry.js";
export * from "./micromotion.js";
export * from "./continuity.js";
export * from "./gate-ledger.js";
export * from "./plate-prompt.js";
export * from "./plate-cache.js";
export * from "./narration.js";
export * from "./pronunciation.js";
export * from "./prompt-language.js";
export * from "./deliver.js";
export * from "./revise.js";
export * from "./pipeline-router.js";
export * from "./archive/index.js";
export * from "./scene-bible.js";
export * from "./scene-archive.js";
export * from "./scene-handoff.js";
export {
  inspectIpeInventory, listIpeDemands, ingestIpeCandidate, reuseIpeCandidate, type IpeInbox, type IpeDemand, type IpeReview,
  type IpeIntakeInput, type IpeIntakeReceipt, type SceneRect,
} from "./scene-ipe.js";
export * from "./scene-media.js";
export * from "./scene-policy.js";
export * from "./opening-hook.js";
export * from "./device-policy.js";
export * from "./quality-evidence.js";
/** 固定影片工位的受限通道与服务客户端（T-2026-0927-0039）。 */
export * from "./film-worker-channel.js";
export * from "./film-worker-runtime.js";
export * from "./film-service-client.js";
/** 影片作者合同与监制评审（服务侧固定工位用冻结原稿构建合同）。 */
export * from "./film-contracts.js";
/** 真实商品档案：涉及公司/品牌的片子必须绑定真实产品图（客户上传优先，系统检索次之）。 */
export * from "./product-archive.js";
/** 认证真人素材主档与一致性门（人物属性唯一事实源；禁止猜）。 */
export * from "./real-person-asset.js";
/** 花钱前的提示词红线 linter（提高一次过率）。 */
export * from "./prompt-redlines.js";
/** 一次过就绪度（花钱前判定风险与改卡建议；高风险先渲）。 */
export * from "./first-pass.js";
export * from "./dialogue-contract.js";
export * from "./plausibility-review.js";
export {
  COOL_MOTION_IDS, COOL_MIN_SHARE, MOTION_BY_ID, MOTION_LIBRARY, motionSpec,
} from "./motion-v2/library.js";
export {
  MOTION_FPS, planAdvancedMotion, coolQuota, validateAdvancedMotion,
} from "./motion-v2/planner.js";
export {
  applyNarrativeMotionV2, assertCoolMotionV2, NARRATIVE_MOTION_V2_LIBRARY_VERSION,
  type NarrativeMotionV2Application,
} from "./motion-v2/adapter.js";

/** 成功渲染素材默认接收，不按后置品质裁决重复付费。 */
export * from "./rendered-shot-acceptance.js";
export * from "./rhythm-plan.js";
export * from "./cinematic-contract.js";
export * from "./bullet-time.js";
export * from "./bullet-time-qc.js";
/** 当前真实 G1、客户生产要求和已审 G3 到 PRD 的私有宿主权威边界。 */
export * from "./prd-authority.js";
export * from "./prd-portrait-source.js";
export * from "./marketing-prompt-contract.js";
export * from "./audience-authority.js";
export * from "./speech-direction.js";
export { isMarketingReportInterruption } from "./marketing-report-interruption.js";
