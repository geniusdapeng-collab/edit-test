# 精控镜头的审核、接续和验片

本页给负责试制和验片的同事。先在[逐镜精控工作台](edit-test-workbench.md)保存计划版本。只有新预生产明确选择该版，才会写入这次制作的原件。保存新版本不会改写运行中的任务，也不会改变已有的提交或授权。

## 先分清四个结果

| 看到的结果 | 可以据此判断 | 仍需核对 |
| --- | --- | --- |
| G4 精控附件已读 | 本次审核读过创作要求和原稿 | 镜头实际编译的文字、素材和顺序 |
| G6、G7 的精控摘要一致 | 本轮合同、字段位置、请求和已支持的适配器预览通过核对 | 发单资格、实际供应商请求、计费与 G8 |
| Film 技术检查通过 | 本次原片、成片、合成记录和时码可关联 | 画面中的对象、动作、台词、声音是否满足要求 |
| 观察记录齐备 | 每个窗口均有同一媒体、有效时间范围的自填记录 | 独立复核。记录不能签发批准、触发重投或授权发布 |

## 从创作要求追到交付

1. G4 的完整审核证据含同次审核目录的 `G4_CONTROL.md`。附件是 JSON，绑定规范化的计划摘要。营销同轮接续会回读 G1 里的原始输入，逐项比对附件和原有通过决定。附件丢失、路径越界、重复、被替换或摘要不符即停止。
2. G6 在派发语义审核前检查镜号。有效镜号为 1 至 128 位英数字、点、短横线或下划线，以英数字开头，禁止连续两点，忽略大小写判重。未通过的中间镜仍占据原位置，重审时标为不可用。其他镜头不会因此变成相邻镜。回执不明进入对账，不能自动重发。精控值不得在自动修复中被另一个值覆盖。
3. 新合同使用完整镜号，按精确文件名读取。旧档案仅在没有新序列证明且路径、原始字节、镜号唯一对应时兼容 120 位截断名。G6 保留旧版按镜号排序的合同摘要，另存有序的 `orderedShotIds` 及 `sha256.order`。旧单可依据原有带摘要的合同引用列表恢复镜序。多镜只有排序结果时无法判断真实顺序，停止复用。
4. G7 重编、核对镜序、已赋值的提示词和合同摘要。服务端签发资格前，精控版还要回读原始合同文件、重新计算精控投影，核对 G4、G6、G7、输出及 `*.prompts.json` 中的计划与回执，并从同轮 `*.shotlist.json` 核对逐镜时长、原句、保护区间、字段和提示词。即便没有选中片型也要核对。关闭严格合同校验时停止精控资格签发。未选精控的旧任务继续原有流程。
5. 真实后期入口 `continueNativeFilm` 对精控任务使用硬切，保留切点复核证据。原生审核和预算条件仍生效。成片回读要求原片、合成处理记录、交付清单和母版对应，核对素材顺序、转码来源、帧数、帧率、重叠、音轨和切点。只支持原始素材或单一来源的分辨率增强。缺少可验证时间映射、多源替代、变速或被转场遮挡的事件均不能通过。程序不会自动识别动作或判定对白质量。

主要实现见 [G6](../apps/server/src/video/prompt-quality-gate.ts)、[合同顺序](../apps/server/src/video/g6-contract-order.ts)、[营销接续](../apps/server/src/video/g3-resume-runner.ts)、[资格核对](../apps/server/src/video/production-authority.ts)、[后期入口](../scripts/tools/lib/codex-video-film.mjs)和[媒体回读](../scripts/tools/lib/control-review.mjs)。

## 营销镜头草稿在升级后续做

同轮中断后，[营销融合断点](../packages/video-studio/src/marketing-fusion-checkpoint.ts)会在进入逐镜融合、补写和重试之前检查已计量的历史稿。新版按租户、工作区、项目、运行和轮次核对策略摘要，涵盖设计版本、精控摘要、技能库、制作配置和精炼设置。旧版把策略放进整批摘要，无法单独判断策略变化，因此整批摘要变化也会触发保护。当前模型路由不可核验时，这项检查仍生效。

例如第一镜留空、第二镜已有旧版回执，升级后第二镜的摘要发生变化，程序会在第一镜发起融合请求前报 `MARKETING_FUSION_POLICY_CHANGED`。保留档案与账本，先核对原有回执、未结算费用及同一任务剩余预算，再决定需要重编的范围。不要删除旧稿来绕开冲突，也不要以重启重置预算。这项保护针对逐镜融合，不能据此推断更早的场景设计或技能选择没有产生费用。

历史链中同镜已有与本次输入严格匹配的替代稿时，可以沿用该稿。所有历史原件仍须通过校验，旧档损坏优先报证据错误。策略相同时，单镜文本或有效邻镜变化继续按原规则定位受影响的镜头。已完成制作的恢复凭据和 G6、G7 的审核决定各自独立核对。

## 离线复核已有交付

请在仓库根目录运行，下方路径均需对应同一任务的现有原件。命令读取本地 JSON、原片和成片，输出 JSON 到标准输出。不要将输出覆盖到原件上。

```sh
node --import tsx scripts/tools/control-review.mjs \
  --shotlist "$JOB/system-shotlist.json" \
  --manifest "$MANIFEST"
```

将第一步的 JSON 保存为新文件，导入工作台的验片记录。原片时间以本镜开头为零点。成片时间以整片开头为零点，包括前置封面。窗口按左闭右开计算。保护结束时刻向上取到下一可切帧。请查验每镜和镜内每个事件，各自填写原片与成片两条记录。有声音要求时必须明确评价声音。看不清或听不清应标为无法判断。

```sh
node --import tsx scripts/tools/control-review.mjs \
  --shotlist "$JOB/system-shotlist.json" \
  --manifest "$MANIFEST" \
  --observations "$NOTES" \
  --service-receipt "$JOB/service-sources.json"
```

第二步的服务收据参数可省略。带上时需要原工作目录中的素材和独立可信来源提供的公钥，公钥从 `WORKLOOM_RENDER_RECEIPT_PUBLIC_KEY` 读取。回执仅表示和所给公钥匹配。未提供收据时 `serviceReceipt` 为 `unverified`。媒体摘要、处理器输出、镜号和时窗仍须匹配。只读文件禁止符号链接和多重硬链接。

观察文件使用 `version: 1` 和 `observations` 数组，每行包含 `stage`（raw 或 final）、`shotId`、按事件填写的 `eventId`、`mediaSha256`、`start`、`end`、`visual`、`audio`、`note`、`reviewer`。画面及声音使用 pass、fail 或 unclear，无声音要求时声音允许 na。观察人最长 120 字，说明最长 1000 字，均须非空且单行。重复记录、未知事件、媒体替换、超出时窗或无音轨却填写声音通过会报错。

| 退出码 | 含义 |
| --- | --- |
| 0 | 未给观察文件时成功生成待验窗口。带观察文件时记录齐备，进入独立复核 |
| 1 | 参数、证据、时钟或观察文件无效，先检查错误码 |
| 2 | 带观察文件，有漏验、无法判断或不符。按 nextAction 定位问题 |

原片优先处理。inspect-source 提示补看原片，review-source 提示查原片偏差。原片记录齐备后，inspect-master 提示补看成片，review-edit 提示查后期偏差。independent-review 仅表示可以独立复核。所有结果的 `automaticApproval` 都为 false。

## 列表读取和回退

单次列表查询共享同一工作区、项目和轮次的已核验原件。返回前再次读取阶段记录和实际文件计算摘要。超过 8,000,000 字节的合同缓存预算后，按需逐件回读并核验。跨请求不共享证明。G8 仍逐镜查询，资格签发与实际提交各自读取当前原件和授权。

新服务在列表返回 `sourceRevision`。客户端在每次提交前用登录态调用 `video.production.sourceRevision`，参数只有 `projectId`，比对项目、阶段、轮次、提示词摘要和版本摘要。版本包含租户、工作区、项目、运行、阶段、轮次、输出、提示词、镜序、片型决定和合同模式。响应缺失或变化时停止，不自动切换到旧协议。旧服务未声明版本时仍比对完整列表。服务侧设置 `EDIT_TEST_SHARED_READS=0` 可退到每镜独立读取，保留相同的审核和预算检查。

## 离线验证

```sh
pnpm -C apps/server exec vitest run src/video/edit-test-downstream.test.ts src/video/production-authority.test.ts src/video/prompt-quality-gate.test.ts src/video/g3-resume-runner.test.ts src/video/g6-resume-runner.test.ts src/video/g6-resume-review.test.ts src/video/recover-current-cards.test.ts
pnpm -C packages/video-studio exec vitest run src/production-client.test.ts src/production-revision.test.ts src/control-observations.test.ts src/marketing-g3-resume.test.ts src/marketing-fusion-checkpoint.test.ts src/vendor-compat.test.ts
node --import tsx --test scripts/tools/control-review.test.mjs scripts/tools/lib/codex-video-film.test.mjs scripts/tools/lib/service-film-workflow.test.mjs
```

服务测试使用临时档案、模拟数据库或服务响应。客户端以 1、5、20、100 镜检查请求次数。时间窗测试覆盖 200 镜上限、前置封面、切点两侧遮挡、媒体替换和记录异常。后期测试使用临时签名及两段本地测试图与音调，在实际后期流程中核对 24 帧每秒、共 144 帧的母版和离线复核命令。上述测试不接付费模型，无法代表供应商生成质量。
