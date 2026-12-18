# 已有视频任务的一次性余额分配

本页供持有原任务授权和本机预算网关操作权限的制作人员使用。仅当原授权允许在同一任务的总额内调整各环节分配，且没有更低的总限额、文字硬限或收费禁令时，才可签收。启动前需逐项核对原指令、任务记录和独立视频服务的限额回执。摘要用于发现原件变化，无法代替对原件来源和授权范围的核实。

## 准入范围

| 项目 | 必须满足的条件 |
| --- | --- |
| 初始预算 | 整任务 30 元，文字初始分配 20 元，视频独立限额 9 元，其他已用、预占和未知费用为零。仅余 1 元可一次转入文字。 |
| 任务 | 原任务、原端口、原账本、原租户与项目。仅适用 HappyWan、30 秒、9:16、480p 的既有叙事任务。 |
| 网关 | 已有的 `workflow-v2` 串行纯文字监听器，原叙事密钥及缓存绑定有效，已开启受核验的周末价格窗口。不得同时使用旧调额、冻结保留、续审或修正入口。 |
| 账本 | 至少一笔已结文字调用，最后一条为 `settle-weekend`，没有未决、冻结或保留。原始账本必须有空间写入划拨记录并至少留出 2048 字节。 |
| 独立视频服务 | 原项目正式估价为 30 秒 9 元，日限、月限均为 9 元，两个周期已用均为零，未发视频订单。操作者需核实回执确来自同一项目。 |

文字有效上限变为 21 元。账头仍为 20 元，视频上限仍为 9 元。已有费用不重算，模型上下文、输出上限、周末窗口、逐次完整预占、独立审核、重复请求拦截和视频授权流程保持原样。可以在进入下一轮审核前划拨，无需等到原额度不足。余额不足完整预占时网关仍会拒绝新调用。

## 四份独立材料

保留四个不同的 UTF-8 原件，限操作人本人持有的 0600 单链接普通文件。拒绝末端符号链接。每个文件的 SHA-256 均按实际字节计算，使用小写十六进制。授权原文、费用明细、路径及密钥均不得入库。

| 启动参数 | 环境变量 | 文件 |
| --- | --- | --- |
| `--unallocated-approval` | `WORKLOOM_BUDGET_UNALLOCATED_APPROVAL_SHA256` | 单独保存已核验的原授权句，至多一个末尾换行符 LF，上限 4096 字节。网关另行核对内置原句摘要。 |
| `--unallocated-task` | `WORKLOOM_BUDGET_UNALLOCATED_TASK_SHA256` | 制作前的任务记录，最多 256 KiB。 |
| `--unallocated-video` | `WORKLOOM_BUDGET_UNALLOCATED_VIDEO_SHA256` | 独立视频服务的估价与额度回执，最多 16 KiB。 |
| `--assign-unallocated` | `WORKLOOM_BUDGET_UNALLOCATED_DECISION_SHA256` | 操作人签收的决定书，最多 4096 字节。 |

任务记录须保留 `rawIntent, brief, target, task, taskLimitCny, textCeilingCny, renderCeilingCny, openingCostCny, priorVideoOrders, externalPublish, repo, source, projectId, setup, timestamp` 这组字段。`target` 和 `brief.duration` 为 30，`brief.videoModelId` 为 `happywan`，`brief.aspectRatio` 为 `9:16`，`brief.productionRequirements.resolution` 为 `480p`。开立时费用以元为单位，精确至微元，不得超过划拨时已结金额。原记录必须为零视频订单且未授权对外发布。

视频回执保留原始 `estimate, spend, allowed, reason`。其中 `estimate` 包含 `modelId, provider, unit, units, usd, cny, pricingAsOf, note`，按秒计价，币种为人民币。`spend` 包含 `dayCny, monthCny, caps`，`caps` 包含 `dailyCapCny, monthlyCapCny`。仅接受 `allowed=true` 且 `reason=null`。两份 JSON 允许空白，拒绝重复键。

## 签收与启动

先排空队列，查明没有在途或未知结果，再有序关闭原网关。保留账本和叙事缓存原路径。以关闭后的原账本制作决定书，使用无尾部换行的紧凑 `JSON.stringify` 对象，金额一律使用整数微元。

| 决定书字段 | 取值 |
| --- | --- |
| `schema` | `workloom.assign-unallocated/v1` |
| `task, projectId, scopeSha256` | 原任务和项目编号、原 `租户/工作区/项目` 字符串按 UTF-8 计算的 SHA-256 |
| `journalSha256, journalBytes, hash, settledMicroCny` | 原账本完整字节的 SHA-256、字节数、最后一条周末结算的请求 hash、全部已结微元 |
| `operatorUid, at` | 当次操作者 UID、签收时 Unix 毫秒时间，不得早于在册最后时间或晚于本机当前时间 |
| `approvalSha256, taskSha256, videoSha256` | 前三份原件分别固定的摘要 |
| `totalMicroCny, fromMicroCny, videoMicroCny, otherMicroCny, addMicroCny, toMicroCny` | 依次为 `30000000, 20000000, 9000000, 0, 1000000, 21000000` |
| `initialAllocationVerified, noStricterLimitVerified` | 两项都须经操作人核实并填为 `true`，分别表示原文字额度属于初始分配、未发现更严格的任务限制 |

1. 原启动配置保留 `WORKLOOM_BUDGET_APPROVED_MICRO_CNY=20000000` 和原有任务、端口、作用域、计价、串行与叙事绑定。首次加上四份文件参数、四项独立摘要及 `--apply-unallocated 1`。网关核实证据后向原账本追加一行 `assign-unallocated`，同步落盘。不会创建新账本或重建丢失的缓存。
2. 通过原有鉴权读取 `GET /budget/status`。核对 `unallocated.decisionSha256`、原分配额、划拨额、独立视频额、`approvedMicroCny=21000000`、已结金额和零预占。状态读回本身不产生制作请求。
3. 后续重启仅去掉 `--apply-unallocated 1`，继续传入原四份文件和摘要。网关在划拨行所在位置重验原账本前缀，并按原有规则回放之后的消费。重复划拨、缺证、跨任务、错误缓存密钥、旧版本或证据变化均不能打开该授权。

出现启动中断时先核实原账本是否已有划拨行。已有该行时只走恢复入口。若有未决请求、磁盘写入异常、时间窗口失效或证据不一致，停止新增收费并核查原回执。不可删行、重建账本或更改初始上限。
