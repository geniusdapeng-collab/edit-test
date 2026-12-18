# 从原工作单回读到成片

同一项目的前期重试、供应商渲染、原片入库和本机后期有各自的回执。查进度沿用原工作单。看到前期 `finished`、项目 `production`、供应商成功或某个 MP4 文件时，都还不能认定成片交付。

## 营销片的拍摄要求

在简报里用 `visualStyle` 说明影调和摄影手法，用 `scene` 和 `location` 写场景与地点。这三个字段可选，提供时须为非空文本，每项最多 16,384 个 UTF-16 码元。若同时提供字符串 `style` 和 `visualStyle`，去掉首尾空白并按 NFKC 规范化后必须相同，否则返回 `VISUAL_STYLE_CONFLICT`。旧式风格对象可以保留。创意和制作规格优先读取 `visualStyle`，缺省才读取字符串 `style` 或 `style.primary`。

T1 会预检客户明确禁止的正式空间或要求的冲突影调，分别定位到 `T1_FORMAL_SPACE`、`T1_BRIGHTNESS` 和对应字段。片名、摄影要求和拍摄地点不改变角色、服装、素材授权或商品事实。仅拍动物或静物时，“无人物角色出场”须与无人物的定妆审查、出镜声明和本镜参考图绑定相符。若同一说明又要求真人入镜，须先修正冲突再送审。

## 生成前后的文字核验

静物空镜同时具备明确的无人声明、空角色名单和无定妆绑定时，字段补齐器不会强加亮脸与单人出镜要求。转场超过建议字数时保留原文和诊断，提示词总长及审核要求仍然有效。营销纯文镜头的最终评审可对照同镜动作、机位、时间轴与转场指令。附加说明只供核对，不能代替供应商请求中缺少的画面或动作。

制作字幕时，含结构化台词的镜头核对同镜台词块、逐字文本和原始台词字段。正文不一致时返回 `FILM_CAPTION_SOURCE_MISMATCH`。英文按词分行，保留数字分隔符和英文缩合词。字幕处理不回写原稿，也不会重发生成任务。

## 使用方式

1. 使用同一版本的本机 Edit 服务和干净检出。服务的 `HR_WORK_DIR` 与客户端的 `WORKLOOM_EDIT_STUDIO_ROOT` 指向同一私有绝对目录，属主为操作者、权限为 0700，目录在检出之外。双方的 `WORKLOOM_MEDIA_DIR` 指向同一媒资库。保持 Studio 延迟渲染。
2. 先看 `edit.agent.doctor` 的 `production.renderSigning`。服务在 `/health/product` 公布 `videoStudio.serviceFilm=1` 与签发就绪状态。独立的 `WORKLOOM_RENDER_SIGNING_SECRET` 去除两端空白后至少 32 字节，`WORKLOOM_RENDER_SIGNING_KEY_ID` 最长 64 个字母、数字、点、下划线或短横线，缺省使用 `render-v1`。密钥只在服务内配置，沿用原任务签发配置。缺配置的新版服务在新 HappyWan 作业启动前返回 `QUALIFICATION_SIGNING_UNAVAILABLE`。旧服务没有这项能力，无法据此认定已就绪。就绪仅说明具备签发能力，审批和预算仍由各自入口核验。
3. 用 `edit.video.workflow.status` 和原 `jobId` 查询，或用下方第一条命令回读。等到 `service_post_ready` 且 `postAllowed=true`，才在相同任务下执行第二条。Agent 的 `edit.video.workflow.continue` 沿用现有授权字段，由适配器选择仅后期路径。不要删除幂等记录、改写首次启动回执或补造旧版逐镜日志。
4. 必需封面尚未完成时保留草稿，在私有原单目录内准备符合原订单的封面设计稿。使用同一后期命令附加 `--cover-plan` 和适用时的 `--cover-title-layer`，均为原单目录下的绝对路径。已完成的原片不会重发。

以下示例中，`RECEIPT` 是原单 `studio-start.json` 的绝对路径。

```sh
node --import tsx scripts/tools/codex-video-workflow.mjs --status --receipt "$RECEIPT"
node --import tsx scripts/tools/codex-video-workflow.mjs --continue --service-post --receipt "$RECEIPT"
```

`--service-post` 仅允许与 `--continue` 同用。即使服务缺少原片凭据，也不会回退到生成模式。该路径只开放本机后期阶段，不向 Film 传供应商凭证、签发私钥或预算网关令牌。全片无配乐时停用 BGM，原声无配乐但后期需加音乐时保留配乐阶段。

### 在首镜叠加封面标题

原单要求在首镜叠字时，将封面设计稿和带透明背景的标题 PNG 放在 `studio-start.json` 同一目录。用上方后期命令同时传入 `--cover-plan` 和 `--cover-title-layer`。设计稿中的 `background.shotId` 填首镜编号，`background.atSec` 设为 `0`，`person.enabled` 设为 `false`，`titleLayerSha256` 填该 PNG 文件的 SHA-256 小写十六进制摘要。

工作流核验并保存两份文件的快照后，自动向 Film 传入 `--cover-hero subject`。这个参数由内部设置，无需在工作流命令中填写。封面和片头共用同一张标题图，首镜原有画面保留，不另叠人物卡。未提供标题图时，独立封面和前置片头沿用原有版式。

回读时核对 `delivery.coverMode=overlay` 和 `delivery.coverVerified=true`。交付清单中 `coverProof.coverFrames` 是标题覆盖的帧数，`coverProof.introSeconds=0` 表示没有增加片长。叠字保留原音轨。

## 前期失败后如何使用原工作单

先用上面的 `--status` 查询。核对 `projectId`、当前 `runId` 和 `currentAttempt`，再查同一任务的文字生成授权、已用金额、预占和结果不明的费用。普通 `--continue` 遇到失败前期只返回提示，不重新创作。前期已通过时它仍可能进入原有 Film 流程。只查进度应使用 `--status`。

### 在原轮次定位失败步骤

服务重启后，`currentGate` 可能为空。使用 `--status` 查同一回执的 `checkpoint`。工作单入口 `edit.video.workflow.status` 会把这份结果带给原 `jobId`。先核对运行编号和当前轮次，再看下表。

| 读数 | 使用方法 |
|---|---|
| `evidence=archive` | 已按当前服务工作目录、项目、工作区、运行、轮次及原件摘要读到前期记录。`passed` 列出已有通过记录，`gate` 和 `label` 标明停止步骤。核对 `outputSha256`，勿将旧退修意见用于新版本。 |
| `cause=rejected` | 该步审核退修。查同一项目的审核意见和镜头卡，处理对应问题。 |
| `cause=local-preparation` | 归档的 `insightInterruption` 显示本地准备中断，`dispatchOutcome=not-dispatched` 只适用于这一步。前序调用仍按原账本结算。 |
| `cause=provider-refused` | 服务已核对提示词融合时的余额不足拒绝，并保留原请求费用上界。G1 至 G3 的通过记录仍有效。原 G4 缺少完整审核回执，下一步要把原稿交回 G4 独立重审。 |
| `cause=fusion-invalid` | 该次续办的文字请求已结算，服务核对了本地拦截降级镜头或无效技能选择的记录。保留 G1 至 G3，先独立重审 G4 原稿，再按本次输入核验可沿用的单镜草稿。 |
| `cause=fusion-recovered` | 已签收 G4，融合中断的文字调用已核账。核对来源和已通过的四步，按原单申请继续准备 G6。 |
| `cause=report` | 无人营销片在终审通过后读取报告标题时中断。服务须独立核验原结果、全部审批和报告摘要。核验通过后，沿用已审 G6 包，重新执行 G7 和交接。 |
| `cause=continuation` | 同一来源已登记续办。`sourceGate` 指向续办起点，最新进度见下表的 `checkpoint.continuation`。保留原工作单和防重记录。 |
| `evidence=ledger-only` | CLI 没有共享私有目录，只能定位运行与轮次。设置与受信服务相同的 `WORKLOOM_EDIT_STUDIO_ROOT` 或使用已有的绝对路径 `HR_WORK_DIR`，重新查询。 |
| `action=inspect` 或 `evidence=unverified` | 先查原回执、前期目录、用量和运行状态。未核实、冲突、结果不明或已受理但无新退修时均不要再次派发。 |
| `action=reconcile` | 营销片已收到同一来源的接续受理回执。共享目录下还须读到匹配的结果。只有台账可读时，由服务查验结果。先等执行者结束，核对原单，再按下方说明补交。 |
| `action=verify-on-service` | 可以请求服务复核。此处没有审核放行或新增预算。 |

| `checkpoint.continuation.status` | 怎样处理 |
|---|---|
| `result-missing` | 已登记，尚未读到结果。查原服务任务及在途调用，等待原回执，不再派发。 |
| `exception` | 已核对异常记录，缺少 `result.json`，当前无结果可补交。保留占用记录，核对异常前的调用、费用与在途状态。命令不会自动重启。 |
| `result-present` | 已看到与本次登记相符的结果文件。只有服务核过独立登记的摘要、原审核链和原工作单后才可补交。结果也可能是失败。 |

异常时若显示 `beforeGate=G6_PROMPT`、`nativeG4Observed`、`scriptObserved` 或 `visibleFusionShots`，说明本机能读到相应快照。镜头数只统计可见的融合草稿。判断哪些步骤已通过，仍查服务绑定的 `passed`。即便快照齐全，也不能据此申报 G4 或 G6 通过。原件损坏或归属不符时先按 `inspect` 排查。余额不足和融合降级的核账条件见[档案手册](PRODUCTION-ARCHIVE.md#营销片续办异常与核账)。草稿和退修稿的区别见[逐镜恢复说明](marketing-review-context.md#营销片逐镜草稿与退修稿)。

**同轮接续**需要原工作单、当前工作区写权限和对应制作授权。只有最新前期为 `failed` 且原调用结果已核实，才按下方命令申请。客户端使用服务档案中的当前摘要，禁止手填摘要、轮次和镜号。服务持有项目租约并复核原输入、作用域、已审原件、审批、退修决定及可用断点。明确重开与同轮接续互斥，不能与后期或封面参数混用。

- **叙事片 G6** 沿用本次已核验的定妆照、人物清单及镜头卡。新版服务公布 `videoStudio.narrativeCheckpoint=1` 时，每次新退修均按新的原件摘要申请一次，保留运行和轮次。旧版仅首次兼容，不得补造历史摘要。接续后仍须通过 G6 与 G7。
- **无人营销片** 按服务验证的断点接续。G2 复用已审 G1，G3 核对需求，G4 核对制作规格，G6 核对提示词，G7 复核同轮已审 G6 原件。缺少原件、来源冲突或上次请求结果不明时停止。G7 不得用临时拼接的镜头卡替代已审包。
- **单人实名营销片** 仅适用已绑定 HappyWan 原图的项目。原服务须保有本次 G4 独立签收、剧本和蓝图，G5 尚未验收，G6 尚未送审。沿用原任务、原话、角色版本和选图顺序，按[实名接续条件](PRODUCTION-ARCHIVE.md#实名营销片的接续条件)核验。缺少授权或项目绑定时停止，不补办绑定或生成替代图片。

```sh
node --import tsx scripts/tools/codex-video-workflow.mjs --continue --resume-preproduction --receipt "$RECEIPT"
```

**仅补交营销片结果**。只在原工作单已收到同一摘要的受理回执且服务有确切结果时使用。不会发起新模型调用。回读 `preproduction_reconciled` 后仍须查原单和 `success`，退修结果也可以成功归档。

```sh
node --import tsx scripts/tools/codex-video-workflow.mjs --continue --reconcile-preproduction --receipt "$RECEIPT"
```

**字段修复计划不可用时**，先用原回执查询状态。`video.studio.promptRepairPlan` 需要完整的 G6 字段合同和诊断。若尚未送审，查 `recovery.attempts` 中最近 20 次失败或中断记录，`hasEarlierAttempts` 表示还有更早的记录。`indexed` 只代表台账有输入输出索引，`missing-index` 表示索引不完整，`reconcile` 要求核账。以同轮服务复核结果为准，禁止自行指定旧轮次覆盖当前工作单。

**明确从头重做前期**。仅在获准重新创作并核过剩余额度后使用。按原项目的已核验输入快照启动新运行，可能再次计费。已完成的前期还须回读同轮逐镜状态，每镜均为 `unsubmitted` 且授权、提交和入库计数为零。项目已有资格记录、在途提交、受理回执或渲染任务时保留原记录，继续核对原任务。

```sh
node --import tsx scripts/tools/codex-video-workflow.mjs --continue --restart-preproduction --receipt "$RECEIPT"
```

接续和重开都保留原始 `studio-start.json`。客户端在发请求前独占创建 `<原工作单路径>.preproduction-<轮次>.json`，先记结果未知，再写入应答摘要。同一工作单的同一轮次共用这条初始防重记录。收到与来源摘要一致的接续受理回执后，只有同轮出现新的可接续失败输出摘要，才能产生下一条 `.after-<上一来源摘要>.json` 记录。遇到重复、回退、记录缺失或无摘要的旧回执先对账。查询继续使用原工作单。不可删除标记、换工作单或重置预算来重试。G8、逐镜真实请求、原片签名、媒体生成授权和成片验收仍独立核验。前期受理时 `delivered=false`。

| 返回状态或错误码 | 处理 |
|---|---|
| `preproduction_resumed` | 原运行、原轮次已受理接续。查原工作单直至看到实际审核和归档结果。 |
| `preproduction_restarted` | 保存返回的新 `runId`，用 `sourceRunId` 和 `sourceAttempt` 核对来源。等待新轮次出现在原项目档案。 |
| `preproduction_not_started` | 查看 `kind`。执行者忙、审批待办、来源已变或没有可执行动作时，查原项目和审批，勿自动重试。 |
| `PREPRODUCTION_RECONCILE_UNBOUND`、`PREPRODUCTION_RESULT_UNVERIFIED` | 前者缺少与当前来源绑定的营销续办受理记录，后者表示本机无法核实可补交的结果。保留原记录，查 `checkpoint`。勿将异常文件改名为结果文件。 |
| `preproduction_dispatch_unknown`、`preproduction_dispatch_exists`、`receipt_persistence_failed` | 保留工作单及接续记录。核对服务台账、归档、审批和扣费。断线、拒绝、应答不匹配或本地落盘失败都不能授权再次请求。 |
| `PREPRODUCTION_CHECKPOINT_UNSUPPORTED` | 服务未声明新版绑定能力或未启用延迟渲染。用原单查状态，核对服务版本和配置，勿直调旧版重开。 |
| `PREPRODUCTION_CHECKPOINT_UNVERIFIED`、`PREPRODUCTION_FAILED_REQUIRED` | 核对连续轮次、运行编号、未决事项与前期状态。G2 失败见[真人创意说明](narrative-speech-policy.md#真人创意的输入与失败处理)。 |
| `PREPRODUCTION_RENDER_ACTIVITY_UNVERIFIED`、`PREPRODUCTION_HAS_FILM` | 回读原片、提交及后期记录，已有操作或证据不足时停止重开。 |

服务端路由、绑定参数及接续证据位置见[制片档案手册](PRODUCTION-ARCHIVE.md#33-恢复)。

## 提示词通过后怎样完成 HappyWan 交付

1. **核实 G7 和任务授权。** 原单显示 `preproduction_archived` 时，读取 `video.production.shots`。逐项核对当前轮次、镜号、时长、画幅、音频、来源及提示词摘要。按[任务级付费授权](video-task-authorization.md)保留原账本和依据，扣除已用、预占及不明费用。由受信服务核销有效的任务配置。未获得对应授权时不得提交。
2. **先查原单，再提交未派发的镜头。** 用 `video.production.g8Status` 查每镜，用 `video.gen.jobs` 查项目既有任务。首次提交只选明确未提交的获批镜号，保留新汇总。下例使用原服务的 `WORKLOOM_API` 和成员 `WORKLOOM_TOKEN`，只在获准的受控进程设置。变量分别为项目编号、已审画幅、逗号分隔的镜号、本批人民币上限及新的私有汇总路径。若原合同禁用生成音频，另加 `--no-audio`。

```sh
node --import tsx scripts/tools/render-project.mts --model happywan \
  --project "$PROJECT" --resolution 480p --aspect "$ASPECT" --only "$SHOT_IDS" \
  --max-estimated-cny "$BATCH_CAP" --summary-out "$NEW_SUMMARY"
```

3. **恢复审批或渲染。** 人工审批路径仅在原待批汇总对应的同一张票已批准、未过期且无任务时，按原参数加 `--resume-g8-from <原待批汇总>`，`--only` 限单个镜号，另指定单镜限额和新汇总。任务级自动核销不使用此选项。提交超时、结果不明或已预占时先查原单，不换键。已受理的任务由原服务轮询，下载失败只修入库。核对 `renderProgress` 中每镜状态，入库完成后仍须验证原片签名。
4. **完成后期与验收。** 原单出现 `service_post_ready` 且 `postAllowed=true` 后，按上方 `--continue --service-post` 执行本地后期。封面草稿继续使用这条命令加原单目录设计文件。回读 `finished`、`delivered=true`、`delivery.technicalQuality=passed`、`delivery.coverVerified=true` 和当前母版清单摘要、时长，再复核画面和声音。外发另需授权。

## 如何看状态

| 读数 | 含义和处理 |
| --- | --- |
| `preproduction_running`、`awaiting_approval`、`preproduction_failed` | 当前前期仍在运行、等待审批或已失败。若 `renderProgress` 中出现 `approval_pending`，等待的是渲染审批。 |
| `preproduction_source_unverified` | 项目、运行与档案不一致。核对同一工作区的原项目和归档。 |
| `preproduction_archived`、`project_retry_archived` | 前期已归档。重试不会自动继承原工作单的生成授权。 |
| `render_partial`、`rendering` | 已有资格或部分原件，或者供应商仍在渲染、服务仍在入库。按镜号读 `renderProgress`。 |
| `render_unverified`、`render_failed` | 已预留、结果未知、凭据异常或已有失败。逐镜的 `approval_expired` 表示审批或对应资格已到期，`reconciliation_required` 包括已核销且没有明确发单回执的情形。先核对原请求，不能凭此重投。 |
| `service_post_ready` | 已核对本次原片清单签名。仍须逐件核验本地原片并完成后期。 |
| `film_dispatch_unknown`、`film_interrupted`、`delivery_unverified` | 后期缺退出回执、非正常退出、母版或封面尚未通过核查。保留原目录对账。 |
| `finished` 且 `delivered=true` | 本次回读通过了当前档案、签发原件、Film 退出记录、当前发布指针、清单、技术质量、时长和封面核验。对外发布和观感评价另行处理。 |

原单只有在旧运行已终结、工作区与项目吻合、旧运行和最新运行都能在前期档案中定位、尝试号连续向前推进且新运行状态可查时，才跟随新运行。保留 `originalRunId`、`originalAttempt`、`originalStudioStatus`。当前运行见 `runId`、`currentAttempt`。后期日志按工作区、项目和尝试号存放在 Studio 私有目录的 `workspaces/<workspace>/service-film/<project>/attempt-<n>/` 下。同一尝试的另一张合法工作单能读到同一母版。后期前后均复核来源，新尝试不会继承旧母版。

## 三个互相独立的读数

- `preproductionMetrics` 从原单尝试数到当前尝试。分别统计尝试、失败、中断、失败或中断后的重试、成功后的修订、可识别的门禁驳回。同一运行中监制打回后自动重试，计作新的尝试。独立计算时如缺行、尝试号重复、运行编号不连续地复用或顺序不可靠，返回 `unknown`。回读遇到含糊的重试关系会停在 `preproduction_source_unverified`。首次成功后再修订，前期 `firstPass` 仍为真。
- `renderMetrics` 只统计当前前期来源。分开统计待批、过期、核销的 G8 单，账本中的发单启动次数，以及有非模拟回执的不同供应商任务数、结果未明数和入库镜头数。`additionalDispatches` 对每镜只计首次之后的发单启动。审批过期、重新审批或重复查单本身不增加发单次数。每镜仅一次启动，已入库，获接受任务数吻合且无未明提交时，渲染 `firstPass` 才为真。有额外启动则为假，其余为 `unknown`。
- `delivered` 仅说明当前技术交付结果。这三个读数都不能替代供应商账单。一次制作也不能估计长期成功率。

## 项目级只读接口与凭据

受保护的 `video.production.serviceFilm` 查询接收 `projectId`、`runId`、正整数 `attempt` 和可选布尔值 `includeDelivery`。租户与工作区取自登录身份。每次查询按当前成员、角色、游客状态和权限覆盖计算 `postAllowed`。只读成员可查询同工作区已完成的共享母版。创建共享后期目录、继续封面或派发后期任务都需要 `workspace.write`，Film 启动前会再次核对。权限缺失或旧服务未提供授权读数时，执行返回 `SERVICE_POST_WRITE_DENIED`。查询只认最新已完成前期，同一事务中正式非模拟任务获接受时项目从 `preproduction` 转到 `production`，本地合成不会将项目标成已对外发布。

- 返回逐镜进度和指标。原件未齐时 `receipt=null`。完成后复核最新前期档案、原片单、资格签名、请求和正文摘要、提交回执、供应商任务、入库事件、已登记素材及文件的字节数和摘要。HappyWan 另查原 G8 审批核销和对应的已提交任务。结果引用任务号与摘要，不返回下载地址或提交令牌。
- 原片齐备且本次前期有摄影记录时，项目接口与原工作单还会返回 `cinematography`。每镜的 `retained` 表示编入已接受请求的导演动作与前期记录、选卡、技法摘要相符。用 `shotId` 与 `payloadHash` 对到本次签名清单，用 `skills` 查看技能标识、动作和技法摘要。明确空选显示 `not_applicable`，证据不全或冲突显示 `unverified`，历史原件没有记录则不加这个字段。画面是否真的完成动作，仍须看原片。此处 `visualReview` 始终为 `unverified`。
- 项目接口另发 `cinematographySignature`，以同一公钥验证 Ed25519 分离签名。签名正文为紧凑 UTF-8 JSON，字段顺序为 `schemaVersion`（固定为 `workloom.service-film-cinematography/v1`）、`serviceReceiptSha256`、`cinematography`。其中摘要按原片回执的紧凑 JSON 加一个换行计算。这样原片回执和历史母版摘要保持不变。工作单只展示验签过且与本次签名清单对应的技能。缺少摄影签名、挪用另一张回执或改动技能摘要，整批摄影归因降为 `unverified`，原件有效性和后期派单次数不受影响。
- 服务按独立用途派生 Ed25519 签名，记录格式为 `workloom.service-film-sources/v1`。公钥来自同一校验过身份的本机服务。验签覆盖租户、工作区、项目、运行、尝试号、档案、逐镜次序与来源。仅从工作区内按摘要命名的原片复制至私有后期目录，后续重新校验原片和交付清单中的摘要。服务签收原片不能授权再次发单。密钥轮换后若无法复核原资格，须恢复可信核对能力，不会自动重签旧资格。
- `includeDelivery=true` 在凭据完整时额外读取当前后期记录并执行技术核查。通过才返回 `delivery.delivered=true`、清单摘要、凭据摘要、实测时长及封面模式。损坏的本地日志不会使有效原片变成可重新生成的请求。

实现入口见 [项目查询](../apps/server/src/video/service-film.ts)、[签发](../apps/server/src/video/render-signing.ts)、[CLI 状态](../scripts/tools/codex-video-workflow.mjs)、[原片核验](../scripts/tools/lib/service-film-receipt.mts)、[后期与回读](../scripts/tools/lib/codex-video-film.mjs)。密钥封装依据 [RFC 8410 第 10.3 节](https://www.rfc-editor.org/rfc/rfc8410#section-10.3) 和 [Node.js Crypto](https://nodejs.org/api/crypto.html)。

## 离线回归

- [首镜叠字测试](../scripts/tools/lib/codex-video-film.test.mjs) 用 Film 的设计稿解析器核对首镜、人物层开关及标题图摘要，检查独立封面和前置片头的参数保持不变。
- [原工作单和服务回执测试](../scripts/tools/lib/service-film-workflow.test.mjs) 使用本机测试服务、一次性密钥、合成视频和真实 Film。覆盖缺签阻断、失败后重试、原件被改、摄影证据移植、权限变更、共享回读以及无配乐指令。运行 `node --import tsx --test scripts/tools/lib/service-film-workflow.test.mjs`。
- [数据库测试](../apps/server/src/video/production-authority.pg.test.ts) 需要单独建好的测试 PostgreSQL 与测试账号。只在隔离库启用 `RUN_DB_TESTS=1`。附加 `RUN_FILM_DB_TESTS=1` 后，使用本机 FFmpeg 生成多一帧的合成输入，并覆盖真实选卡与导演字段、正式资格、G8、替代供应商网络的回包、轮询、入库、请求摘要、合成和服务端回读。不会证明线上供应商效果或真实扣款。
- [转场电平](../apps/web/src/extensions/ai-video/tests/film-review-levels.test.ts) 校验显示精度、短窗、无声和无数据。用 `node apps/web/src/extensions/ai-video/tests/review-navigation.chrome.mjs` 在本机 Chrome 中离线运行[页面回归](../apps/web/src/extensions/ai-video/tests/review-navigation.chrome.mjs)。脚本采用真实导航、交付页与测试数据，隔离登录、远端服务和其他业务页面。输出草稿提示和按钮的字符遮挡、滚动与抽屉焦点、逐镜验片点击结果和截图。入口采用独立行，避免滚动页面的正文经过悬浮按钮下方。
