# 叙事片酷炫运镜 v2（edit-test 原生）

edit-test 在叙事片 G6 送审前原生接入高级运镜 v2。它从 edit-mini 主线的
`motion-library.mjs` / `advanced-motion.mjs` 迁入，代码落在
`packages/video-studio/src/motion-v2/`，运行时不再依赖 edit-mini 目录。

## 启用

在 `video.studio.start` 的 `metadata.brief.motion` 中显式开启，其他新闻片不改变行为：

```json
{
  "motion": {
    "version": 2,
    "genre": "travel",
    "intensity": "bold"
  }
}
```

可用 `genre`：`auto|travel|portrait|product|action`；`intensity`：`calm|balanced|bold`。
可选的 `motion.shots.S01.motion_id` 仅用于人工指定；不确定时省略，由规划器从 31 条库
自动选型。启用 v2 时不得再给规划器所在 beat 附自由文本 camera（edit-test 的正常
prompt 字段由宿主投影，不通过该入口传 camera）。

## 硬约束：至少 30% 酷炫镜头

- `COOL_MIN_SHARE = 0.3`，本片最少 `max(1, ceil(镜头数 × 0.3))` 个 cool 镜。
  5 镜至少 2 镜，10 镜至少 3 镜。
- cool 档只计 A4–A7 与全部 B1–B16、D1–D7，共 27 条；A1–A3、A8 永远不计配额。
- 选定路径由全片动态规划得出；硬约束（单视角、口播、时长、需人物、需上一/下一镜等）
  不得为了凑配额而放宽。不能达成时在 G6 前抛 `MOTION_COOL_QUOTA`，不创建送审报告。
- 规划结果在 `_workloomMotionV2.policy` 留存 `minimumShare/total/minimum/count/share/
  satisfied/countedMotionIds`；`assertCoolMotionV2` 在 G6 与 G7 复核，缺 cool 镜即拒绝。

## 在 edit-test 流程中的位置

1. G4 与原生视觉/声音设计完成后，G6 `_confirmPrompts` 的 prompt 包仍带完整 25 字段。
   适配器从 `shotId`、`duration`、`fields.character/scene/action/dialogue/
   director_instruction/portraits` 还原 card，调用同一 v2 规划器。
2. 规划器写回八个字段：`director_instruction`、`composition`、`camera_movement`、
   `action`、`depth_of_field`、`timeline`、`pacing`、`transition`，然后用 vendor 的
   `assemblePromptFromFields` 重组 prompt；不改镜数、开始时间、总时长或供应商参数。
3. 每个 prompt 的 `_workloomMotionV2` 记录 schema、digest、policy 与 motion id/cool。
   摘要进入候选和 G7 冻结；G7 再次断言配额。
4. 之后原有 G6 提示词质量审核、提示词合同摘要、G7、授权与渲染门全部照常执行。
   本模块只证明规划和送审文本含约束，**不把规划配额当作成片物理相机轨迹已达成**；
   真实成片回看与测量仍需另行核验。

## 代码

- `packages/video-studio/src/motion-v2/library.ts`：31 条运镜数据及 cool 分层。
- `packages/video-studio/src/motion-v2/planner.ts`：确定性全片选型、连续性、coolQuota。
- `packages/video-studio/src/motion-v2/adapter.ts`：edit-test prompt 适配、字段写回与 G6/G7 配额断言。
- `packages/video-studio/src/studio.ts` 的 G6 `_confirmPrompts` 注入与 G6/G7 断言。
- 测试：`packages/video-studio/src/motion-v2.test.ts`。

```sh
pnpm exec vitest run packages/video-studio/src/motion-v2.test.ts
pnpm -C packages/video-studio typecheck
```

来源：edit-mini main `8b5c5fa`（motion-library v1 / advanced-motion v2，含 2026-12-19
「至少 30% 酷炫镜头」修复口径）。迁入的是代码和约束，不是对 edit-mini 的路径依赖。
