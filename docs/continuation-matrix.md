# 全链路“从失败处接着修”设计矩阵

2026-12-19。适用范围：营销片与通用 narrative 片；从前期 G2 到 G8，不把一次失败答成新的项目或新的前期。

## 1. 统一对象和红线

一次续接（continuation）只绑定一个失败来源：

`projectId + pipelineKind + sourceRunId + sourceAttempt + sourceOutputSha256 + failedGate + gateEvidenceHash`

以及该来源里已验证的通过门原件、当轮输入快照摘要和修复预算。`planDigest` 必须从**服务读回的原件**计算，调用方只提交 `planDigest / expectedLatestAttempt`，不能提交提示词、门结论、图片或伪造历史。

- 只重跑 `failedGate` 及其下游。之前通过的门保留原件哈希，不重新签发。
- 原件被替换、来源不属于当前租约、回执未知或发现先调用的产物已有变化：停止，不自动“重头来”。
- 同一来源的修复认领必须唯一；重复请求回同一 `runId`（或明确的 `busy/stale`），不能因为重试新建第二轮。
- 每个门把修复次数记在自己的决定/gate record 上。次数用尽后只能换来源或走新的用户指令，不重置计数。
- 已通过门 ≠ 永久资格：下游只使用本次、同源、同哈希的证据。G8 仍是一次性审批与核销。

## 2. 逐门设计

| 门 | 已有机制 | 完整设计 | 当前实现状态（2026-12-19） |
|---|---|---|---|
| G1／Dossier | 营销片来源事实、原始资料有效期；不进入 `resumeGate` | 来源过期或造假不能靠续接修；必须换来源。通过后只读保存。 | 既有边界。不做“改写事实”的续接。 |
| G2／主题 | 营销片 `g3-resume-runner` 支持 `resumeGate: G2_THEME`；narrative 本轮新增 `narrative-gate-resume-runner`（仅 G2_THEME，同 attempt） | 无上游门可保留。失败时只重做主题，原始 intent、brief、人物授权不能动。narrative gate checkpoint 校验唯一 G2 拒绝门、receipt/artifact 哈希与范围，新门绑定 `supersedesDecisionId`，每源最多一次同轮续接。 | 营销：已有。narrative G2：已有（`continuePrompts`/`promptRepairPlan` mode `narrative-g2-continue`）。G3/G4：待建；此前 G3/G4 失败仍只能 `video.studio.resume restartPreproduction`。 |
| G3／洞察 | 营销片 `resumeGate: G3_INSIGHT`；narrative 本轮接入 `narrative-gate-resume-runner` 的 `resumeGate: G3_INSIGHT` | 保留 G2 通过证据；从 `vendorConfirmations.creativeTheme.theme` 原样恢复主题并重算 G2 摘要与门原件比对，只重做 G3，不重发 G2。 | 营销：已有。narrative G3：已有（`promptRepairPlan` mode `narrative-g3-continue`）。 |
| G4／PRD | 营销片 `resumeGate: G4_PRD`；已有营销 G4 原稿重审、固定需求合同；narrative 本轮接入 `resumeGate: G4_PRD` | 保留 G2/G3；失败 output 的 `narrativeGateState.discovery`（原样 requirementDiscovery.data，带 sha256/gateArtifactSha256/themeSha256，1MB 上限，输出哈希绑定）恢复，重算 G3 markdown 与已审原件比对，只重写 G4。 | 营销：已有。narrative G4：已有（`promptRepairPlan` mode `narrative-g4-continue`）；无该快照的旧失败源仍只能重启。 |
| G5／定妆／肖像 | 全类型：`continuePromptCheckpoint` 自动分派 `resumeGate: G5_PORTRAIT`；`promptRepairPlan` mode `narrative-g5-continue`（marketing/narrative 同计划形状） | 只重验当前项目复制图与同一 manifest 字节，不重出图、不改换人；复用已过 G1–G4/G6/G7 及其 prompt 合同。G5 失败 output 携带 hash-bound `g5ResumeState`（shots/prompts/stages/确认/bookkeeping）；仅同 attempt 一次，再拒绝 → `G5_RESUME_RETRY_EXHAUSTED`。 | 全类型：已接入（narrative + marketing）；缺 `g5ResumeState` 的历史失败源不能续。 |
| G6／提示词 | 逐镜语义质检：每镜内容定点修复 1 次、技术性重问 1 次；营销 `resumeGate: G6_PROMPT`；narrative 已有 `G6 checkpoint`→`continuePrompts` | 保留 G2–G4 和当轮 G6 checkpoint；不重写未失败字段。narrative 的 gate-ready 计划通过 **`video.studio.promptRepairPlan` → `repairPrompts`** 暴露（本轮新增）；调用方不能提交字段。 | 营销修复计划：已有。narrative：**本轮 PR #45 `13af49f6`** 接入同轮 G6 checkpoint；无 G6 退修回执的早期失败返回 `NARRATIVE_G6_CHECKPOINT_REQUIRED`。 |
| G7／终审 | 营销 `resumeGate: G7_FINAL`；narrative 的 G6 续跑会继续审 G7 | 复用已通过的 G6 合同与已审包，只重做确定性的 G7 校验；**不重发 G6 语义评审**。G7 失败是最终资格失败，不换稿、不删门证据。 | 营销：已有。narrative：**本轮 `T-2026-1220-0100` 已接上**：G6 通过后保存 `promptReviewedCheckpoint`（审后 shots），`prepareG7Resume`/`continueG7Review` 只重审 G7；`promptRepairPlan` 对该源返回 `narrative-g7-continue`。`finalContinuation` 记录 serial/limit（上限 1 次），G6 proof 保留；用尽后 `NARRATIVE_G7_RESUME_EXHAUSTED`，不重置。 |
| G8／付费资格 | `qualification` + 一次性 G8 审批（人工/任务授权）；`recoverG8Qualification`；`production-review-reuse` 窄恢复 | G8 不重新做 G6/G7、不重做资格：缺审批就回 `G8_HUMAN_APPROVAL_REQUIRED`，批准后**同 qualification + 同 g8ApprovalId** 继续；已有 valid approval 不重复批。审批已过期只用默认关闭、逐字节可核的 review-reuse；未知/已核销不重投。 | 既有 `recoverG8Qualification` + 一次性核销可用。**新增只读 `video.production.g8ContinuationPlan`**：返回 ticket 与下一步（qualify / await_approval / retry_submit / poll / reconcile / stop），不建资格、不消费审批、不泄露 token。 |
| Film／后期 | 账本/轮询驱动；有原片、进度与恢复记录 | 以已接受媒体任务为来源续跑；不重排队已接受任务、不产生第二个文件。超时先对账，未知不重投。 | 既有轮询/账本路径；不属于前期门修复。 |

## 3. 这轮已经真正生效的

`video.studio.promptRepairCapability` 对 narrative 返回 supported；
`video.studio.promptRepairPlan` 从**最新失败 **narrative preproduction** 读回 G2–G4 通过门、G6 退修证据和 `promptCheckpoint`，`mode:"narrative-g6-continue"`，带 `sourceOutputSha256` 与 `planDigest`；
`video.studio.repairPrompts` 调既有 `continuePromptCheckpoint`——同 run/attempt，重审 G6 后继续 G7，不新建项目或新 attempt。
没有 G6 退修回执（早期失败）返回 `NARRATIVE_G6_CHECKPOINT_REQUIRED`，没有伪造 ready。
narrative G2 失败（最新输出唯一 G2_THEME 拒绝门）另有 `video.studio.promptRepairPlan` → `mode:"narrative-g2-continue"`，`repairPrompts`/`continuePrompts` 经 `narrative-gate-resume-runner` 同 attempt 重审 G2；不保留通过门，`supersedesDecisionId` 绑定原拒绝决策。G3/G4 续接同一 runner 泛化：`gates` 为连续通过前缀 + 最后一道 rejected 门（1/2/3 门），旧通过门证明逐项不变，新门 `supersedesDecisionId` 绑定；`narrativeGateState` 只在 G3 通过且 run 失败时的 output 落盘，G4 失败源缺快照/快照哈希不符即拒。每门每源同轮续接 1 次。

**narrative G7 续审（T-2026-1220-0100）**：G6 通过后保存 hash-bound 的 `promptReviewedCheckpoint`（G6 审后、可能修过字段的 shots；`g6-checkpoint` 仍只是送审前草稿）；G6 通过/G7 拒绝的 5 门源由 `prepareG7Resume` 验出，`reviewRecoveredFinalPackage` 只调用 G7 并复用 G6 proof/合同，G6 proof 与旧门逐字节保留。成功继续既有 G5 复用验收与 prompts/shotlist 手交；新失败或成功都写 `finalContinuation` 并沿 ledger 输出 hash 逐环复核。G7 独立拒绝后最多续审 1 次（`finalContinuation.serial/limit` 与 G7 gate `finalReviewResume`），再拒为 `G7_RESUME_RETRY_EXHAUSTED` / plan `NARRATIVE_G7_RESUME_EXHAUSTED`。`video.studio.promptRepairPlan` 对 G7 源返回 `mode:"narrative-g7-continue"`，`repairPrompts` 调 `continueG7Review` 并沿用 `planDigest/expectedLatestAttempt` 检查。

## 4. 后续实现顺序（每一步独立 PR，独立正反证）

1. **narrative G7 续审**（已实现，`T-2026-1220-0100`）：接上 G7 独立拒绝的 checkpoint；复用上一次已通过的 G6 合同，不重审 G6。
2. **G8 continuation plan**（已实现，`video.production.g8ContinuationPlan`）：只读汇总 `productionG8Status`；下一动作是“等审批 / 用同 g8ApprovalId 重投 / 对账未知 / 停止（过期、已核销）”，不新建资格。
3. **narrative G2–G4 gate checkpoint**：复制已验证的过门证据，按失败门恢复，保持原 attempt/输入。
4. **G5 独立续接**（T-2026-1220-0400）：G5 失败时把本次 handoff 载荷（shots/prompts/stages/confirmations/character/promptQuality）和 gate proof 摘要写入 `g5ResumeState` + `g5ResumeStateSha256`；`prepareG5Resume` 校验全部门证据、当前 manifest/copy/scene 字节和状态摘要后，原 worker 只重跑 G5 gate（不调 `studio.runPreproduction`、不调 `evaluatePromptPackage`/G6、不重新出图），通过则写 `g5Continuation`、原 prompts/shotlist handoff 并 done；再次 G5 拒绝则 `G5_RESUME_RETRY_EXHAUSTED`。营销 G5 的 plan 也由 `readG5PromptRepairPlan` 走同一 mode（router 的 promptRepairPlan 会在营销路径先试 G5），原有 G1–G4 修复路径不变。
5. 让营销与 narrative 共用一套 plan 形状与测试夹具，避免两套语义漂移。

这份矩阵不把“计划”写成“已实现”：没有列在 §3 的项，不对外宣称支持。
