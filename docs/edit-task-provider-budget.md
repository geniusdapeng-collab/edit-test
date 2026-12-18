# Edit 本机真实验收：单作业供应商用量账本

使用 [Agent 接入指南](AGENT-CLIENTS.md) 部署本机 Edit。这是隔离验收工具，用于给一项经授权的真实供应商作业留存请求和用量回执。它记录真实用量，但不设置产品自有的默认调用次数、金额、图片数、视频数、任务时长或 45 分钟窗口上限。正式 Studio 审批、供应商自身配额、账户余额和 Film 门禁仍独立生效。

1. 为本轮准备私有目录（`0700`）、唯一任务号和新的账本路径。`--scope` 文件形如 `{"video":{"seconds":10,"ratio":"9:16","resolution":"1080p"},"inlineImageSha256":[]}`。只把本轮批准外发的内联图片原字节 SHA-256 加入清单。范围并不授予外发权。
2. 只在独立网关进程注入 `WORKLOOM_BUDGET_GATEWAY_TOKEN`（本轮随机值）及 `WORKLOOM_BUDGET_DEEPSEEK_API_KEY`。只有经授权接入方舟媒体时才提供 `WORKLOOM_BUDGET_ARK_API_KEY`。启动命令如下。

   ```bash
   node --import tsx scripts/tools/provider-budget-gateway.mts \
     --port 58797 --task EDIT-EXAMPLE-01 --journal /private/task/budget.jsonl \
     --scope /private/task/scope.json
   ```

3. Edit 只拿本地随机值作为供应商 bearer。`LLM_PROVIDER=deepseek`、`LLM_MODEL=deepseek-flash`、`LLM_BASE_URL=http://127.0.0.1:58797`；`SEEDREAM_ENDPOINT`、`SEEDANCE_ENDPOINT` 和使用中的 `ARK_BASE_URL` 为 `http://127.0.0.1:58797/api/v3`。按正式流程分开前期与出片，在渲染提交前验证同轮审批、图片范围与实际供应商额度。`GET /budget/status`（本地 bearer）回读待结算预占、已结算用量与任务 ID。
4. 复核 `reserve` 与 `settle`：先持久化本次完整输入估算加原生 `max_tokens`，原样转发请求，再用供应商真实 usage 结算。`deepseek-flash` 单请求允许输出 `min(393216, 1048576 - 输入估算)`；任务合计按已用加未结算预占持续记账。供应商返回截断或结构无效时由正常模型适配器拒收；已经发生的真实用量仍入账。参见 [DeepSeek 请求契约](https://api-docs.deepseek.com/zh-cn/api/create-chat-completion/) 与 [模型能力](https://api-docs.deepseek.com/zh-cn/quick_start/pricing/)。
5. 遇到结果未知或进程中断，保留原账本。使用同一任务号、端口和范围恢复，只读回已登记的供应商任务，先对账。不能因为请求超时换账本、换供应商或再次提交。同字节视频请求返回原已登记 ID；未知结果与其他同字节请求会拒绝新提交。

## 按本次授权限制支出

默认不设任务级上限。需要限额时，在**网关进程**设置 `WORKLOOM_BUDGET_APPROVED_MICRO_CNY`，值为本次单独批准给该网关的人民币微元数，1 元等于 1,000,000 微元。使用不带前导零的正十进制安全整数。空串、零、负数、小数、科学计数和溢出均拒绝启动。只在客户端设置此变量无法约束网关。其他供应商和其他账本需要独立设限，分配前先从总额扣除给它们预留的金额。

三种策略都在转发前同步检查「已结算金额 + 所有未结算预占 + 本次预占 ≤ 批准金额」，写入账本并同步到磁盘后才发出请求。超过限额返回 HTTP 429 和 `BUDGET_CNY_EXCEEDED`。本次不转发，先读回已有任务。账本不可写或结果未知时冻结新增提交。对已登记视频仍可查询任务结果。相同任务恢复时须保留同一份完整账本、任务号、端口、策略、范围、限额和供应商组合，不能直接改额、撤额或切换组合。指定纯文字任务经明确授权后，可按下文分别签收一次追加、一次总额内分配及一次原总额内的重新分配。新建空白账本无法追溯以前的支出。

在开启限额的任务中，Flash 默认按[官方高峰价](https://api-docs.deepseek.com/zh-cn/quick_start/pricing/)计算上界。每百万 token 的缓存未命中输入为 2 元，缓存命中输入为 0.04 元，输出为 8 元。保留业务请求的完整输出窗口。为覆盖本地输入估算误差，预占按「最大输出 × 8 + (1,048,576 − 最大输出) × 2」微元计算。最大输出 393,216 时单次预占 4,456,448 微元。回执到账即释放差额，根据实际用量和可核实的缓存命中量重新计算，向上取整到微元。没有命中明细时按未命中计，明细矛盾时保留预占并冻结。空闲时段账单可能更低。媒体按当前视频规格或图片数量估算，供应商回报超出预占时记录实际用量并冻结。网关只能约束经它转发的提交，实际费用和余额以供应商账单为准。

认证查询 `GET /budget/preflight` 的 `budget.fullTextWindow.requiredMicroCny` 是当前费率下一次完整原生输出的最高预占，`shortfallMicroCny` 是相对任务剩余额度的差额。未设置任务金额上限时差额为零。差额为正时 `ready=false`，即使供应商账户仍有余额。此查询不预占、不改变限额。它不保证后续多笔请求、并发准入或供应商付款成功，已发送和未决请求仍查原账本。实际发单仍逐笔核验原始输入与合法输出窗口。字段语义检查或修复收到明确的 `BUDGET_CNY_EXCEEDED` 拒绝时，停止该次检查并报告额度问题，不能作为有效字段报告继续。

### 仅对已核价周末当日的新请求启用空闲价

已分别核对北京时间 **2026 年 12 月 13 日（周日）和 12 月 19 日（周六）** 的 [DeepSeek 官方价格](https://api-docs.deepseek.com/zh-cn/quick_start/pricing/)。当日 Flash 的缓存未命中输入、缓存命中输入和输出分别为每百万 token 1 元、0.02 元和 4 元。未来日期必须重新核对官方价目、时间范围和模型后更新受控日期，不能按星期几直接沿用。使用前核对本机时钟和标准 API 计价条件。不了解计价条件时沿用默认高峰价。

仅限显式限额的纯文字任务。使用原任务、端口、账本、范围和批准金额，在启动参数中明确提供 `--task`、`--scope`、`--profile workflow-v2` 并追加当日选项，例如 `--flash-weekend-cst 2026-12-19`。网关拒绝未核准日期、媒体模式、无上限或其他策略。启动后核对 `GET /budget/status` 的 `flashWeekendCst`、`flashWeekendCutoffAt`、原限额及剩余额度。默认重启只对新提交恢复高峰价。

- 当日 00:00 至 23:00 前允许预占和发出。落盘后再次检查时钟，单次上游请求从预占时起最长 300 秒，23:00 起拒绝新提交。跨日、时钟倒退至预占之前、超时或用量无法核对时保留本次预占并冻结。客户端超时无法证明供应商停止计费。
- 原生最大输出 393,216 时单次最多预占 2,228,224 微元。每笔按完整输入、输出和可核验缓存量核收，向上取整到微元。无缓存证据按未命中算，缓存计数矛盾或发现无法核实的工具用量时冻结。总限额、旧结算、旧预占及既有永久预留均保持原值，绝不追溯折价。
- 账本新增 `reserve-weekend` 与 `settle-weekend` 配对记录。预占写入核价日期、模型、三档单价、时间戳及请求摘要。重放逐笔复核时间、窗口、金额、计价与原限额。旧版网关不能重放新增记录。未知周末请求不适用下文的高峰价永久预留措施。见[周末计价回归测试](../scripts/tools/provider-budget-weekend.test.ts)。

## 只运行文字前期

省略网关的方舟密钥，在业务进程只设置 `LLM_PROVIDER=deepseek`、`LLM_MODEL=deepseek-flash`、`LLM_BASE_URL`（本机网关根地址）和 `LLM_API_KEY`（本地随机令牌）。网关拒绝图像和视频提交及方舟任务查询，返回 HTTP 403 和 `BUDGET_MEDIA_DISABLED`。不接受内联图片白名单。纯文字模式可按实际计划声明 `{"video":{"seconds":30,"ratio":"16:9","resolution":"480p"},"inlineImageSha256":[]}`。冻结多段作业的 `seconds` 仍按每段秒数填。该范围仅供文字前期使用，不代表媒体已获授权。

启动后用本地令牌回读 `GET /budget/status`。启用限额或纯文字时，账本文件采用 v2，旧网关不能重新打开。状态接口沿用 v1，附加 `journalSchema`、`approvedMicroCny`、`remainingMicroCny` 和 `textOnly`。检查显式额度时读取顶层 `approvedMicroCny`，`caps` 仍描述原策略默认值。纯文字时 `phaseRelays.llm.configured` 为真，`image.configured` 和 `video.configured` 均为假。任何实际值与授权不符时停止。

### 并发文字请求依次扣款

同一批文字请求若同时预占会超过已批额度，可在原有**纯文字且明确限额**的网关启动参数后增加 `--serialize-text 1`。未指定时保留原并发逻辑。参数只接受 `1`，提供媒体密钥或未设置限额会拒绝启动。它不改变任务限额、预留款项、模型、原生输出窗口、计价策略或业务审批。

- Chat 与 Responses 共用一条队列。按请求上传并完成格式、原生窗口及范围校验的顺序，上一笔预占、转发和结算结束后才允许下一笔预占。等待中的请求不占用金额，出队时按原账本重新检查冻结、时间、余额和重复提交。队列不自动重试。
- 每次最多等待 4 笔，等待中的原始请求字节合计最多 48 MiB，每笔最多等待 90 秒。超限返回 HTTP 429 `BUDGET_TEXT_QUEUE_FULL`，等待超时返回 HTTP 408 `BUDGET_TEXT_QUEUE_TIMEOUT`。等待中客户端断开、超时或网关停止会移除该笔，不发送且不写预占。等候队列仅在内存中存在，重启不重放。
- 请求已发出后客户端断开，网关仍处理该笔回执。结果未知时保留预占并冻结，后续请求禁止发出。客户端超时本身无法判断请求是否已发出。先核对原账本与原始请求摘要，切勿重发。
- `GET /budget/status` 与 `GET /models` 可独立查询。开启时前者额外提供 `textQueue.active`、`waiting`、`maxWaiting` 和 `maxWaitMs`，分别表示是否正处理一笔、等待笔数、等待数上限及等待时限（毫秒）。[串行专项回归](../scripts/tools/provider-budget-serial.test.ts)使用本地模拟供应商。

### 字段语义检查

原生十项语义检查保留单镜输入，按合法 JSON 示例报告问题。整份回复只能有一个 issues 数组。重复键、正文之外的文字、示例残留、缺失字段名或严重性不明，均不能作为有效语义回执。以原始内容和解析后的记录逐项比对字段名和严重性。失败时停止本轮，不用空数组代替，也不申请第二个判决。用量仍按原始回执入账。

### 真人叙事声音设计

有声设计沿用原场景、已审声音规格、原句及逐镜要求。声音提示按本批实际镜号和数量列出完整结构，不使用其他影片的配乐和单镜示例。验收沿用原生声场描述或完整声音文本检查，镜号必须按序且唯一。结构提示不会自动补齐缺失内容。原有一次计量可核验的格式纠正仍受原时限约束，连续性审核独立进行。

若出现 `DESIGN_JSON_SYNTAX`，返回内容未能解析。若出现 `DESIGN_RECEIPT_UNVERIFIED`、`DESIGN_CORRECTION_UNVERIFIED` 或 `DESIGN_CORRECTION_EXPIRED`，先查原始调用的回执和账本，不自动重发。未验证的输出不保存为设计断点。

### 真人叙事风险评估

风险评估的提示、示例和结构定义按同一顺序列出技术风险、业务限制和对策。三组上限分别为五、四、四项。各组至少一项，纠正提示提到的必填字段仍须保留。校验按字段名处理，不要求模型按固定顺序返回。同类限制可在一句内列出，须保留实际条件与适用场次。纠正回答不能夹带校验记录或说明字段。缺少任何一个必填数组时不得补默认值。仅在原有核验通过的响应和剩余时限内允许一次带校验反馈的完整纠正。纠正仍缺项时保留失败，原生循环的重复错误日志不代表发出了更多请求，按账本预占和结算核对。

### 逐镜画面与声音审核

给 HappyWan 叙事片指定机位、构图、景深或光线时，制作规格按镜号列出实际采用的画面要求，并保留原有场次动作供 G4 比对。全片每镜均指定机位或光线时，相应总表按镜号汇集该列。只有部分镜头指定时，保留原总述与逐镜要求，遇到冲突仍需退修。各镜使用与后续编译相同的项目默认值、场景和单镜覆盖顺序。

HappyWan 叙事分镜的 sound 可选用独立短句 `镜内发声窗为1.5至4秒。` 指明本镜相对时间，最多三位小数。每镜至多一段，需有台词。制作规格会扣除首尾留白，按目标平台语速核算原句所需秒数，超出本镜或目标语速容量时拒绝。普通自然语言继续交给原有审查，不自动推断发声秒点。精控场景继承逐镜声音、目的和声源。发声窗只限制人声，现场声与动作声按各镜标注和静音要求分别核验。逐镜转场和收尾随对应场次列出。真人角色的一致性要求会显示档案编号。定妆清单引用号以 `REF-` 开头，取 `SHA256("portrait-plan/v1:" + portraitReuseSha256)` 的前 24 个十六进制字符。仍须核对每张原图和随后发单时的原有授权。

真人叙事明确选择逐镜 `speech=voiceover` 时，先核对编剧原始返回的镜号与唯一原句，再将声源绑定到旁白，关闭口型同步。逐镜提示词融合仅还原已核实的原句，语气和时点保留在声音设计中。画面无人时不增加服装、化妆或定妆图。自动校正只能同步本次原生组装实际修改的字段，无法核对的旧值或额外台词仍拒绝。出现 `CONTROL_VOICEOVER_CONFLICT`、`FUSION_VOICEOVER_DRIFT` 或 `FUSION_ALIAS_UNVERIFIED` 时先查本轮脚本和来源，禁止原样重发或手工改写回执。

### 同一叙事项目中断后复用写稿结果

这是本机隔离服务的可选能力。仅在原任务的纯文字、显式限额、串行网关上，保留原参数并追加 `--profile workflow-v2 --serialize-text 1 --resume-narrative TENANT/WORKSPACE/PROJECT`，已存在的参数只写一次。只在网关进程通过 `WORKLOOM_BUDGET_NARRATIVE_KEY` 提供独立的 32 字节随机密钥，编码为 64 位小写十六进制。不要把密钥交给 Studio 或写入仓库。Studio 只拿本地令牌和 `WORKLOOM_NARRATIVE_RESUME_SCOPE=TENANT/WORKSPACE/PROJECT`，网关根地址须为本机 HTTP 回环地址，端口大于 1023。仅用于该项目的独立实例。恢复时使用同一把密钥和原路径。密钥丢失、账本不符或缓存损坏时先停发核查，不新建账本绕过。

启动后核对 `GET /budget/status` 内的 `narrative.scopeSha256`、`hits`、原限额、已用和在途。网关把启用之后有完整计量、合格响应封装和可解析对象的写稿结果加密保存到原账本同级的 `.narrative` 目录。目录限当前用户私有，随同原任务的私有数据保管和清理。仅同一范围的新一轮、同一路径及相同请求字节可以回读。命中后仍按原生逻辑解析、核验与审核，模型调用记录标记复用、积分为零。回读不改变原结算，不授予新的费用额度。

真人叙事声音设计保留原生写稿身份及本镜声源和时点。仅合格的同项目、相同字节声音稿可以在后续轮次读回。同轮重复、早期未识别身份的旧声音稿仍拒绝重复提交。原生逐镜字段语义检查与风险、连续性审核一样，独立绑定当轮运行编号，结论不复用。

启用以前的旧请求没有对应的加密正文，不能追溯复用。审核、风险判断、在途、回执不明、非写稿请求及媒体派单不在复用范围。此能力不会跳过审核，也不能作为渲染或成片证明。回归见[叙事中断测试](../scripts/tools/provider-budget-narrative.test.ts)。

## 整片工作流用量

在已授权的整片工作流中，使用新任务号和新账本，并在上述命令追加 `--profile workflow`。必须明确指定 `--scope` 中的镜头秒数、画幅和分辨率。账本会保存策略和范围，恢复时必须选择同一策略。

每次文本请求仍使用完整原生窗口，不做任意 `max_tokens` 裁剪。账本逐次登记预占并结算供应商真实 usage，分别显示文本与媒体的已结算和预占估算。结果未知时保留原始预占并冻结新增提交。

对已单独授权、需要预留逐镜语义复核和渲染资格审核的正式 Studio 作业，在新任务号和新账本上显式使用 `--profile workflow-v2`。该策略启用 Responses 结构化审查能力，不额外设置文本请求次数上限。单请求仍使用同一完整原生窗口。默认 `case`、`workflow` 与 `workflow-v2` 均不设置调用次数、金额或任务时间窗上限；已有旧账本仍按其打开时的历史 header 只读恢复和对账。Film 的正式接续沿用 `workflow`。

正式 Studio 的 `workflow-v2` 支持受控的 `POST /responses`。冻结分段作业的场景使用 `workloom_scene_architect` JSON Schema。对采用该场景格式、明确冻结分段且无对白的作业，可以在本次 Studio 进程显式设置 `WORKLOOM_VIDEO_RISK_RESPONSE_FORMAT=json_schema`，使风险工位使用 `workloom_risk_assessor` 的固定 JSON Schema。启用方舟媒体时，网关仅在每镜 10 秒、9:16、1080p 的范围内接受该风险请求。纯文字模式允许以实际声明的前期范围核验同一固定结构。未设置时风险工位沿用原有 Chat 输出。已核验单人定妆照的 HappyWan 叙事项目也可在纯文字网关下显式启用同一风险配置，不要求冻结分段或切换场景格式。此时只接受与当次原生风险请求绑定的闭合结构，校正反馈放在原故事后面。配置值无效时在调用前中止。风险工位仍读取同一次已校验场景全文和客户原始材料。本地校验完整正文，后续 G3 独立判断内容是否可执行。仅完整且已计量的无效结果可以使用原有一次纠正机会。未知回执不会触发新的请求。

两种受控 Schema 请求均使用完整输入和 `deepseek-flash` 高档思考，按完整原生窗口核验 `max_output_tokens`。请求为非流式，不传工具、图片或跨轮状态。网关持久化预占后原样转发，按供应商返回的输入、输出和总 token 对账。同一账本同时计算 Chat Completions 和 Responses 调用。计量完整的失败或未完成响应仍结算真实用量。无法核实用量时保留预占并关闭新增提交。参见 [DeepSeek Responses API](https://api-docs.deepseek.com/api/create-response/)。

## 文字请求超时后按最高额永久预留

默认仍冻结所有新提交。先查供应商原始回执和账单。仅在**操作人另行明确授权该笔按最高额永久预留、继续同一作业的新内容**后，才可使用下述启动参数。原始总预算、模型、端口、任务号和范围保持不变。总额授权本身不包含这一决定。不得把同一请求改写后重投。

适用范围仅为纯文字、已明确设置金额上限的 `workflow-v2` 原账本。必须恰有一笔未结算的文字请求，冻结原因为 `BUDGET_UPSTREAM_TRANSPORT_UNKNOWN`，该作业此前没有使用过本措施。媒体、进程中断、其他冻结原因、实测用量超出预占、多笔未知或之后再次冻结时均不可使用。

1. 停止该任务的调用方与网关，确认原账本写入结束。保留原始账本和专项人工决定证据。记录完整账本原始字节的 SHA-256，包含末尾换行。
2. 将以下六个字段写入当前用户独有、权限为 `0600` 的普通文件，使用单行 `JSON.stringify` 格式，末尾可带一个 LF。禁止软链接、硬链接、重复键、额外字段及任何密钥。保留决定原件供独立核验。网关只校验本地声明及其与账本的绑定，无法替代人工核对决定来源。

| 字段 | 取值 |
| --- | --- |
| `schema` | `workloom.retain-unknown-llm-cost/v1` |
| `task` | 原账本的任务号 |
| `hash` | 本次冻结记录的 `hash`，与该笔预占记录相同 |
| `journalSha256` | 追加记录前完整账本原始字节的 SHA-256，小写十六进制 |
| `maxMicroCny` | 该笔 `reserve.claim.microCny` 原整数金额，网关按原窗口再次计算并核对 |
| `decisionSha256` | 专项人工决定证据原始字节的 SHA-256，小写十六进制 |

3. 使用原启动参数和原限额，明确提供 `--task`、`--scope`、`--profile workflow-v2`，仅本次启动追加 `--retain-unknown-cost <上述私有文件路径>`。网关验证原件并追加一条 `retain` 事件，保留原有 `freeze` 与 `reserve`。禁止修改此前任何字节。以后正常重启须去掉该参数。
4. 在任何新调用前回读 `GET /budget/status`。核对 `retained.hash` 和 `retained.maxMicroCny`，`usageVerified` 应为 `false`，该笔状态应为 `retained_unknown`。此时 `live=true`、`held=true`、`frozen=null`，原预占保留在 `reserved` 中，`remainingMicroCny` 与处理前一致。该笔用量仍未知，不能声称已结算、未扣费或提供了真实生成结果。账本拒绝对此笔追加结算、恢复可用额度或重发相同请求。新增请求仍需在剩余额度内完成预占，并遵循原有业务审批和审核。

本地回归见 [永久预留专项测试](../scripts/tools/provider-budget-retention.test.ts) 和 [网关原有测试](../scripts/tools/provider-budget-gateway.test.ts)。

## 另行批准后给原纯文字账本追加一次 2 元

本流程只适用于原限额 11 元、`workflow-v2`、纯文字、已永久预留一笔未知费用的原账本。其余请求都必须已结算，且当前无冻结。**只有用户另行明确同意给该任务增加 2 元、累计总额 13 元后，才能执行。** 原有的 11 元授权、未知费用留款授权或工具访问权限均不包含这项决定。缺少专项授权时保持原启动参数和金额。本流程不会解除后续冻结、重新发送未知请求、改变输出窗口或给媒体追加预算。

### 决定和证据

1. 停止调用方和原网关，等在途请求处理结束。核对任务号、原限额、未结算笔数及永久预留记录。保留原账本的每一个字节，不迁移至新账本。
2. 操作人独立核实用户、任务、用途、金额、授权范围及有效期，保存本次专项授权的**原始 UTF-8 文字证据**，不超过 65,536 字节。与下述决定文件同放在私有目录内。两份文件均须由当前用户持有、权限为 `0600`、普通文件且无软硬链接。不要放入请求正文、密钥或供应商凭据。
3. 决定文件只允许下表 10 个字段，使用 `JSON.stringify` 紧凑格式，不带末尾换行，最大 4,096 字节。所有摘要为小写十六进制 SHA-256。网关核验文件字节、摘要、当前操作系统用户与账本，不具备独立认证用户真实身份或理解授权原文的能力。操作人仍须亲自核验原件。

|字段|取值|
|---|---|
|`schema`|`workloom.increase-text-budget/v1`|
|`task`|原账本任务号|
|`hash`|原有 `retain.hash`|
|`journalSha256`|追加前完整账本原始字节摘要，含最后一个 LF|
|`operatorUid`|本机原账本操作者的数字 UID|
|`fromMicroCny`|`11000000`|
|`addMicroCny`|`2000000`|
|`toMicroCny`|`13000000`|
|`approvalSha256`|本次独立授权原件完整字节摘要，不能复用旧留款决定|
|`at`|形成决定时的 Unix 毫秒时间戳，不早于已有事件且不得在未来|

### 启动和恢复

仅在已核实授权并生成上述两份私有文件后使用。以下例子沿用本文同一任务、路径及端口，实际执行须保持原值。先用 `shasum -a 256 /private/task/increase.json` 核对决定文件字节摘要，将结果的 64 位小写十六进制值单独保存在受控的启动配置中，独立于账本。保持原有网关凭据和纯文字配置，在原网关进程中设置下列参数。已授权的周末价或串行参数仍按各自条件显式传入。

```bash
export WORKLOOM_BUDGET_APPROVED_MICRO_CNY=11000000
export WORKLOOM_BUDGET_INCREASE_SHA256="${APPROVED_DECISION_SHA256:?missing independently verified decision digest}"
node --import tsx scripts/tools/provider-budget-gateway.mts \
  --port 58797 --task EDIT-EXAMPLE-01 --journal /private/task/budget.jsonl \
  --scope /private/task/scope.json --profile workflow-v2 \
  --increase-text-budget /private/task/increase.json \
  --increase-approval /private/task/approval.txt
```

- 两个文件参数只允许同次提供一次，不能同时使用 `--retain-unknown-cost`。核验成功后，在原账本末尾追加且仅追加一条 `increase-text-budget` 事件，写盘后对后续请求生效。原有预占、结算、预留、摘要与文件头均不变。
- 发出任何新请求前用本地令牌查询 `GET /budget/status`。核对 `increase.fromMicroCny` 为 11,000,000、`increase.addMicroCny` 为 2,000,000、`approvedMicroCny` 和 `increase.toMicroCny` 为 13,000,000。若尚无新增提交，`remainingMicroCny` 恰比之前多 2,000,000。确认 `retained.hash` 和 `retained.maxMicroCny` 不变，`usageVerified=false`。不得将原预留当作可用余额。
- 后续正常恢复去掉两个文件参数，继续使用**原始 11 元环境值和独立固定的决定摘要**。不从账本反推或自动更新授权摘要。摘要缺失、账本前缀漂移、重复追加、操作者不匹配、授权证据不符、错误地把原环境值改成 13 元，均会被拒绝。旧账本无需任何新增参数，旧版网关不能重放新事件。
- 新增错误码为 `BUDGET_INCREASE_INVALID` 和 `BUDGET_INCREASE_MISMATCH`。遇错先停发，检查原始文件、范围和审批依据。写入结果不明时先按恢复方式核验，禁止重复提交决定、换账本或删除旧记录。详见[一次性追加专项测试](../scripts/tools/provider-budget-increase.test.ts)。

## 已追加的纯文字任务如何在同一笔授权内分配 30 元

此操作只适用于上一步已从 11 元追加至 13 元的原账本。操作人须独立核实**上一步保存的授权原件已明确批准同一任务总额 30 元**，且允许将文字上限设为 15 元、为视频留出 15 元。若原件只批准 2 元追加、金额或用途不清，或另有已占用额度使分配超出总额，请停止。网关无法判断原文含义，也无法核实其他账本的支出。

文字上限从 13 元调整到 15 元，已结算用量和永久预留都计入其中。视频预留只记入分配明细。视频服务仍须独立设限，保留原有更低的限制。本操作不会提交媒体任务、放开视频限额、充值或订阅。

1. 停止调用方和网关。确认原任务、范围、端口、纯文字模式、`workflow-v2`、原追加决定摘要、永久预留及已结算用量一致，除永久预留外没有待结算请求，也没有冻结。保持原账本每一个字节不变。
2. 在私有目录中新建分配决定文件，使用下表 11 个字段，采用与追加决定相同的紧凑格式、大小和文件保护要求。决定不得带末尾换行。原授权证据沿用原文件。两份文件均为当前用户持有、权限 `0600` 且无软硬链接的普通文件。
3. 在账本之外独立核对并保存**新分配决定文件**的原始字节 SHA-256，使用 64 位小写十六进制。保留原 `WORKLOOM_BUDGET_APPROVED_MICRO_CNY=11000000` 和原 `WORKLOOM_BUDGET_INCREASE_SHA256`，额外设置 `WORKLOOM_BUDGET_ALLOCATION_SHA256` 为新摘要。不得用账本内容自动生成启动配置。

| 字段 | 取值 |
| --- | --- |
| `schema` | `workloom.allocate-task-budget/v1` |
| `task` | 原任务号 |
| `hash` | 原 `retain.hash` |
| `journalSha256` | 分配前完整账本的原始字节 SHA-256，包含最后一个 LF |
| `operatorUid` | 原操作人的数字 UID |
| `fromMicroCny` | `13000000` |
| `totalMicroCny` | `30000000` |
| `textMicroCny` | `15000000` |
| `videoMicroCny` | `15000000` |
| `approvalSha256` | 同一份授权原件的原始字节 SHA-256，必须等于原追加事件的同名字段 |
| `at` | 形成分配决定时的 Unix 毫秒时间戳，不早于原账本任何事件且不晚于执行时间 |

在原网关的正常恢复命令上，**仅首次**加上 `--allocate-task-budget /private/task/allocation.json --allocation-approval /private/task/approval.txt`，路径按实际私有文件填写。必须显式指定原 `--task`、`--scope` 和 `--profile workflow-v2`。不要同时传预留或追加的文件参数。网关核验两个独立摘要、原授权证据和账本前缀，仅追加一行 `allocate-task-budget`，同步落盘后生效。

后续重启去掉分配的两个文件参数，保留 11 元原环境值和上述两个独立摘要。发出新请求前，回读 `GET /budget/status` 并核对以下各项。

- `approvedMicroCny` 为 15,000,000。未新增请求时，`remainingMicroCny` 较分配前恰多 2,000,000。
- `allocation` 中的 `fromMicroCny`、`totalMicroCny`、`textMicroCny`、`videoMicroCny` 和 `at` 与分配决定一致。
- `increase.toMicroCny` 仍为 13,000,000。`retained.hash`、`retained.maxMicroCny` 和 `usageVerified=false` 保持原值。新请求仍须逐笔足额预占。

`BUDGET_ALLOCATION_INVALID` 表示分配输入无效。`BUDGET_ALLOCATION_MISMATCH` 表示分配与原账本、摘要或运行状态不符。原追加或账本核验失败时仍返回对应的旧错误。出现异常应停止提交并核对原件。写入结果不明时先按恢复方式核验，禁止重复签收、删除事件、换账本或改写原限额。见[分配及重启测试](../scripts/tools/provider-budget-increase.test.ts)。

## 在已签收的总额内重新分配一次

这一步默认关闭。只适用于已按上文完成永久预留、追加和首次分配的纯文字 `workflow-v2` 原账本。原始授权须明确允许在同一任务总额内重新分配文字与视频额度。本次调整仅允许在原总额内从视频预留转给文字，不能增加总额或调高视频服务的独立硬限。若原件固定两项用途金额、授权过期、对应用户或任务不清、无法查清其他已结及在途支出，停止调整。网关核对本机 UID、原件字节、决定和账本，不能鉴别真实签字人、理解授权含义或读取其他服务的余额。

1. 停止调用方，确认队列空闲。核对当前用户、任务、端口、范围、原授权原件、原追加和分配的两个独立决定摘要。记录 `GET /budget/status` 中的文字上限、已结、预占和剩余，以及原 `allocation`。确认无冻结，只有一笔原始永久预留，`retained.usageVerified=false`，再正常关闭网关。保留原账本完整字节。
2. 另行核对视频服务的独立硬限仍为 9 元，既有视频支出和未结费用均在该硬限内；有其他支出时必须核清其归属。不得将未核实款项当作余额。新的视频预留必须**严格大于** 9 元并覆盖需保留的费用。超出视频硬限的预留不增加视频可用额度，也不构成自动转账授权。
3. 核实本次分配决定后，沿用原授权原件，不重写原分配文件。新建一份独立决定，沿用上文两份文件的安全要求。决定文件为不带换行的紧凑 `JSON.stringify`，最多 4,096 字节。原件为 1 至 65,536 字节的非空 UTF-8 文字。两者均为当前用户持有、权限 `0600`、无软硬链接的普通文件。决定仅有下表 14 个字段，金额使用整数微元，摘要使用小写十六进制 SHA-256。

| 字段 | 核验要求 |
| --- | --- |
| `schema` | `workloom.rebalance-task-budget/v1` |
| `task` | 原任务号 |
| `hash` | 原永久预留的请求摘要 |
| `journalSha256` | 关闭后、追加前完整账本原始字节摘要，含最后一个 LF |
| `operatorUid` | 原分配操作者的本机数字 UID |
| `fromMicroCny` | 原 `allocation.textMicroCny` |
| `remainingMicroCny` | 调整前的文字余额，等于原文字上限减已结和永久预留，允许为零 |
| `totalMicroCny` | 与原 `allocation.totalMicroCny` 完全相同 |
| `textMicroCny` | 本次获准的新文字上限，须高于原上限 |
| `videoMicroCny` | 总额减新文字上限，须严格高于视频硬限 |
| `videoCapMicroCny` | 固定为 `9000000`，表示已另行核对的视频硬限 |
| `allocationSha256` | 原分配决定文件的独立摘要，须与 `WORKLOOM_BUDGET_ALLOCATION_SHA256` 一致 |
| `approvalSha256` | 与原分配及追加决定相同的授权原件摘要 |
| `at` | 决定形成时的 Unix 毫秒时间戳，不早于账本任何已有事件且不晚于当前时间 |

首次及恢复均须保持 `WORKLOOM_BUDGET_APPROVED_MICRO_CNY=11000000`、原追加和原分配两个独立摘要。再将新决定的原始字节摘要独立固定为 `WORKLOOM_BUDGET_REBALANCE_SHA256`。不要从账本反推这些摘要。保持原端口、账本、`--task`、`--scope` 和 `--profile workflow-v2`，仅首次在恢复参数中增加 `--rebalance-task-budget <新决定路径> --rebalance-approval <原授权原件路径>`。不能合并其他决定的文件参数。成功时在账本中仅追加一条 `rebalance-task-budget` 并同步落盘。后续重启去掉这两个文件参数，保留三个独立摘要。

发出新请求前回读 `GET /budget/status`。原 `increase`、`allocation`、已结费用及永久预留不变，`rebalance` 展示调整前的上限和余额、新的总额内分配、视频硬限和时间。顶层 `approvedMicroCny` 等于新文字上限，顶层 `remainingMicroCny` 是当前文字余额。没有后续请求时，余额增量应恰好等于视频预留减少的金额。网关不提交视频、不改变其他服务、不结清未知请求，后续任何冻结继续有效。

`BUDGET_REBALANCE_INVALID` 表示输入、文件或格式不符，`BUDGET_REBALANCE_MISMATCH` 表示绑定、时间、账本状态或回放核验未通过。旧参数及旧事件错误仍沿用原错误码。写入结果不明时，先按三摘要方式恢复对账，禁止重签、删除历史、换账本或降低预占。尚未调整的旧账本沿用原操作；旧程序不能重放新事件。见[重分配专项回归](../scripts/tools/provider-budget-rebalance.test.ts)。

## 完成最后一笔文字审核

仅适用于已按上一节完成分配、授权允许在任务总额内调剂、只剩一次文字请求且差额能由闲置预留覆盖的作业。默认关闭。原文字余额必须不足一个完整窗口。核实总额、用途和独立媒体硬限，停发新调用，查清在途与永久留款。签收只会补足一笔原生预占的差额。保留的媒体份额必须严格高于独立硬限。若用途分项固定、媒体还有其他支出、用量未知且没有相应留款或决定来源无法核对，不能采用此流程。

1. 正常关闭网关，核对原件并独立固定新决定。沿用上一节决定的文件权限、编码与 14 个字段，改用 `schema=workloom.final-text-window/v1`，再增加 `rebalanceSha256` 绑定上一节的决定摘要。更新账本前缀摘要、时间、当下文字限额与余额。文字新上限精确等于已结算加永久留款加本次核价日单笔完整窗口预占。视频预留为原总额减新上限。不能多领或少领一个微元。
2. 保持原任务、范围、端口、纯文字策略、原始 11 元环境值和三个已有决定摘要。另在网关环境固定 `WORKLOOM_BUDGET_FINAL_WINDOW_SHA256` 为经核实的新决定文件摘要。仅首次加上 `--final-text-window <新决定文件> --final-window-approval <原授权证据>`，只在已核价周末窗口内生效。核验通过后仅追加一条 `final-text-window` 记录。重启不再带两个文件参数，保留四个外部摘要。不得从账本反推摘要。
3. 发出前回读 `GET /budget/status`，核对原账本、保留款、独立限额、总额、文字新限额、视频新预留和 `finalWindow.used=false`。只有下一笔完整原生窗口可用。预占后 `used=true`，无论实际结算金额、剩余额度或重启，后续新请求都被拒绝。若新请求中断，保留该笔完整预占并冻结。此操作不签发视频审批，不放宽任何视频限额。原网关不认识此记录时不可回滚重开。错误码见[末笔与分配测试](../scripts/tools/provider-budget-rebalance.test.ts)。

该决定限制的是单次原生文字预占，没有提前绑定请求正文和 Chat 或 Responses 端点。操作人必须隔离唯一合法调用方，在队列空闲时启用。签收后仅允许目标作业发出末笔请求，按原账本回读实际请求摘要。

## 人工指令到达时部分镜头已过期

已用的末笔窗口保持关闭。仅当其后收到同一任务的明确人工出片指令，部分镜头在指令到达前已失效，且原授权允许在总额内承担必要的重新监制费用时，才可为过期镜头单独核定一次文字复审。不能用来重投媒体、改片单、续用过期资格或重发未决请求。未失效或已有提交的镜头不得列入。新旧载荷不一致或报价变化时不能沿用原指令。

操作人须从原服务回读租户、工作区、未派单状态、原始审批编号、到期时间、原始请求正文、资格和报价。核实人工指令及未结支出。网关只校验本机文件、签收摘要和提交范围，不能鉴定用户身份、判定新指令含义或独立查询审批库。沿用原网关和唯一合法调用方，队列空闲时停止网关，保留原账本、原始环境限额和四份独立摘要。

采用上一节的字段和文件保护，更新账本前缀、时间、原文字限额、剩余和总额内分配，使用 `workloom.expired-prompt-review/v1`。另加末笔决定原件摘要 `finalSha256`、新人工指令原件摘要 `consentSha256`、`projectId`、`sourceStageRunId`、`sourceOutputSha256` 及按执行顺序排列的 `shots`。每镜只有 `shotId`、`payloadHash`、`bodyJsonSha256`、`approvalId` 和毫秒时刻 `expiredAt`。上限十镜，仍受决定文件 4096 字节上限约束。原总额、独立视频硬限、留款及计价不变。不得通过变更原决定解决余额不足。

固定第五个独立摘要 `WORKLOOM_BUDGET_REVIEW_SHA256`，仅首次加 `--expired-prompt-review <复审决定> --review-original-approval <原授权证据> --review-human-consent <新人工指令>`。重启保留摘要，去掉三个文件参数。先核对 `finalWindow.used=true`、`expiredReview.admitted=0`、剩余额度与镜头总数。只在前述已核价时段内接受按序、逐镜、完整文字监制请求。首笔预占即占用该镜次数，回执异常冻结，不支持重发。确认最终服务请求正文、来源、时长、报价和人工许可与原指令逐一匹配后，按新有效凭据走正式 G8 流程。此记录不授予媒体派单权限。

### 因机位参数解释错误而补正审核证据

HappyWan 纯文生视频由提示词描述固定机位或运动。内部 `cameraFixed=false` 表示没有启用模型的专用参数，不表示必须移动。原生生产服务在 `reviewView.cameraControl` 中写明这一点。一致性判定仍须按完整镜头卡与供应商正文进行。实际到达画面的运动须另行观片。

仅在上一节已完成、仍有一个完整文字窗口的余额、旧监制因上述字段明确拒绝、已有授权允许承担该次新证据审核时适用。默认关闭。它不增加金额、不重发原审核、不开放新的写稿动作。预算网关只接受一次已绑定的机位解释补正，不能自动判定权限或查数据库。操作者需先核对原批准、原服务的拒绝结果及档案，确认原镜从未取得派单、在途或未知结果，并核实资格、脚本正文、报价、载荷与原授权的对应关系。原失败记录需保留。仅在新证据通过监制、服务签发新票、原始供应商正文逐字相同且仍在授权范围内时，方可按正式流程单独登记这张票。

停止写入，记录剩余、保留款及当前账本摘要。沿用上述私有文件保护和旧摘要。新决定使用 `schema=workloom.camera-review-evidence/v1`，字段为 `task, operatorUid, at, journalSha256, reviewSha256, approvalSha256, failureSha256, promptSha256, verificationSha256, shotId, projectId, payloadHash, sourceStageRunId, qualificationId, hash`。`reviewSha256` 为上一节决定的摘要，`approvalSha256` 为该决定中人工指令的摘要。`failureSha256` 对应无派单的单镜失败 CLI 汇总，`qualificationId` 对应失败资格，`hash` 对应同镜已结算文字审核的预占哈希。`verificationSha256` 为新评审视图中 `cameraControl.verification` 的 UTF-8 字节摘要。

独立固定 `WORKLOOM_BUDGET_CAMERA_SHA256` 为新决定的 SHA-256，首次启动加 `--camera-evidence <决定> --camera-consent <原人工指令> --camera-failure <失败汇总>`。重启只保留摘要。查询 `cameraEvidence.shotId` 和 `cameraEvidence.used`，对比限额、原已用次数和保留款。补正请求只调整评审证据，原内容、镜号、实际供应商载荷及有效票据的要求不变。预占后本次机会用尽，中断保留原预占并冻结。
