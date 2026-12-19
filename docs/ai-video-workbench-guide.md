# WorkLoom Video Edit 视频调用指南：AI 工作台先读，再执行

> guideVersion: 2026-12-18.1
> 适用仓库：`workloom-ai/WorkLoom-video-edit`。本版为场景档案增加公网搜图、复用和虚构空景生成与编辑。需指定实景、固定空间或跨镜复用机位时，在启动前阅读 §5.0.1。实际源码 SHA 以本次运行记录为准。
> 读者：Codex、Qoder、DeepSeek Harness 及能调用本仓 CLI / stdio MCP 的 AI 工作台。

本指南把已成功视频作业的经验固化为调用纪律，帮助工作台从用户原话走到系统前期、渲染、后期和交付核验。先读取本仓能力，冻结人、商品、平台、时长、账号调性、声音与特殊要求，再走现有官方流程。不能把另一个仓库的功能、成片或测试结果算成本仓能力。

新工作台先按 [Agent 接入指南](AGENT-CLIENTS.md#1-克隆安装与连接本机服务) 从 GitHub 克隆 Edit、安装锁定依赖并连接隔离本机服务。源代码工作树的身份应为 `workloom-ai/WorkLoom-video-edit`，产品 ID 为 `workloom-ai-video-edit`。`growth.*` 是本仓沿用的能力命名。从已安装桌面端读到本文时，可直接打开具备仓库权限的 [GitHub 接入指南](https://github.com/geniusdapeng-collab/WorkLoom-video-edit/blob/main/docs/AGENT-CLIENTS.md)。

## 1. 工作台的第一步：读取本指南全文

从当前仓库根执行：

```bash
node scripts/edit-agent.mjs list
node scripts/edit-agent.mjs describe growth.video.workbench.guide
node scripts/edit-agent.mjs invoke growth.video.workbench.guide
```

第三条返回 JSON，`result.markdown` 是本文件完整正文，同时返回仓库/产品身份、版本、路径、SHA-256 和能力限制。此能力只读本仓固定文档，不需服务端、供应商密钥或模型调用，不生成、不渲染、不花钱。MCP 客户端先 `tools/list`，再调用 `workloom_growth_video_workbench_guide`，参数 `{}`，收到的也是同一份正文。

命令、目录或文档读取失败时，保留错误并停止依赖它的动作，不能拿别仓路径、记忆中的参数或临时脚本顶替。新入口使用操作者环境中的 `WORKLOOM_PRODUCT_ROOT`；旧通用 CLI 的 `--root` 仍按其原契约使用。两者都应指向实际目标仓；阅读返回的 repository 和 productId，避免把三个同源仓混用。工作台接入方式见 [AGENT-CLIENTS.md](AGENT-CLIENTS.md)，标准出片 runbook 见 [ai-video/README.md](../bundles/ai-video/README.md)。

## 2. 从用户原话冻结作业合同

**按每条短片重新规划，不把成功样片变成固定模板。**总时长遵循用户明确要求；用户未指定时，由视频管线结合目标平台、内容和预算提出方案，并标明这是系统规划。镜头数、逐镜时长和镜头编排由正式视频管线按叙事、商品展示、台词、节奏、可用素材及当前生成能力自主拆分；只有用户明确指定的项才作为作业固定项。工作台不得沿用上次的「6 镜」「每镜 5 秒」或镜头顺序替管线做决定。版本数按本次需求和所选正式交付入口核对。

把用户原话保留为 `rawIntent`，在本地作业资料中逐项写清下表。已有明确答案直接采用；只有确实缺少不可自行取得的必需信息，才要求补充。后续提示词、镜头卡、渲染参数、配音和后期必须能追溯到这份合同。

| 冻结项 | 必须记录 | 缺失或冲突时怎么处理 |
|---|---|---|
| 指定人 | 角色档案 ID、平台授权素材、人物属性、授权范围/有效期；哪些镜头出镜 | 指定真人缺档案/授权则停。不能默认为陈卓、改换 AI 人物或猜性别 |
| 商品 | 用户明确商品名、品牌、档案、真实图/使用范围、不能改写的事实与卖点 | 营销片没有商品锚点则停，不能编商品或参数 |
| 场景 | 地点、实景或虚构、时段、机位、需保留的地标和留白、逐镜用图要求及许可 | 需要实景时核实地点与原件。缺必需图或许可时补齐后再锁版，禁止用首镜或其他地点的图代替 |
| 平台 | 抖音/小红书等具体目标、画幅、字幕方式、交付分辨率 | 不用默认平台覆盖用户指定平台 |
| 时长 | 目标秒数、允许误差、分镜时长之和、口播长度 | 不以文件名里的“30s”代替实测，不擅自加速声音凑时长 |
| 账号调性 | 账号 ID/已批准档案、受众、语气、视觉、开场和 CTA | 不把通用“爆款”风格套到指定账号上 |
| 声音 | 原生音频、指定声音/音色、对白原文、允许的旁白/BGM、音频保留边界 | 禁止用另一音色、TTS 或换词代替用户指定声音 |
| 封面 | 是否在开头展示、独立图片、标题与画面限制、允许的展示时长、是否必须保持总时长 | 缺省按正式封面流程执行，不凭一张独立图宣称已经入片 |
| 特殊要求 | 必须保留/禁止出现的内容、镜头顺序、商品露出、参考用途、验收条件 | 执行器不支持时记为阻塞，不能悄悄删要求 |
| 费用与恢复 | 允许的生成范围、已有 project/run/job、供应商任务与已生成素材 | 先查回执和现有产物，不能为“试一下”重复付费 |

工作台负责逐项核对合同。原生 Film 接续单独验证封面交付凭据。新生成的需求、角色/商品绑定、字段、授权、资金和素材用途检查继续按实际代码执行。已成功原片只核对真实任务、作用域、来源及当前文件字节，不重新打开旧卡、定妆照或品质意见。

## 3. 按系统官方流程推进

1. **先核对已有源片，再查能力和环境。**已有供应商成功回执和实际文件时先核对任务/项目/镜号、来源 SHA-256 和授权；历史品质拒绝记录保留，追加独立接受回执。旧成功素材不因组件变化或 `--no-resume` 重新付费。先读指南，调用 `growth.repo.readiness` 与 `growth.video.gen.catalog`（后者需要服务端就绪）；执行 `pnpm video:doctor` 检查媒体工位。缺依赖、额度不足或目标能力未接通时保留失败事实。
2. **仅新生成先分流。**已有成功原片只走请求的正式后期，不要求新的分流记录、provider key、角色属性或旧提示词格式。新生成用户需求进入系统视频工位/标准派活入口，由 `video.studio.start` 走营销、叙事、口播解释片或澄清分流。CLI 场景可运行 `route-video.mts`，保存分流记录；判 `clarify` 时先解决缺项，不能替用户进入付费渲染。
3. **系统生产前期和提示词。**由本仓预生产管线产出剧本、镜头与提示词，绑定冻结的人/商品/场景和原话。不要为了绕过缺入口手写“看起来能跑”的镜头卡、改剧情或跳过规范步骤。定妆照需要时复用已批准档案；没有新的用户否决，不重复出图或让机器相似度触发付费重做。
4. **读取并核对正式前期产物。**用 `growth.video.production.shots` 读取服务端项目镜头和资格，核对合同中的每个固定项；`growth.video.production.shots` 本身只读；新原生 `start` 与 `repair` 工具才会按明确授权提交对应前期。系统正式产物尚未就绪时停止，不能拿本地草案冒充。
5. **使用同回执接续，或核对人工执行计划。**自动接续按 §3.3 核验本轮资格、正式片单和预算。人工接续时，`growth.video.production.plan` 返回预览命令与前置清单；它本身不启动任何任务。将其参数与正式镜头文件、分流记录、brief、账号和声音合同逐项核对，再使用现有 CLI 执行本仓官方出片链。按 `execution.command/args` 逐参数调用，避免拼接未经转义的用户原话。
6. **先恢复，再考虑补跑。**固定 project、work/out 目录和输入；成功原片在普通 resume 与 `--no-resume` 都按真实来源接受，不能靠开关将它重新付费。平台任务已提交却状态未知时查原任务；账户欠费/额度错误先解决账户状态。只有已有记录证明哪个镜头需要更改、且变更被授权，才走逐镜返修；同提示词不盲重试。
7. **完整后期并核验。**保留官方 compose、color、subtitle、BGM、cover、mux、master 的实际记录；显式请求多版本时再保留 deliver。不得在系统外用临时 ffmpeg、临时封面或手工音轨替换伪装交付。`growth.video.production.status` 用来读阶段结果，`growth.video.delivery.inspect` 用来核对清单和实际文件 SHA-256。缺少实际请求阶段、真实工具失败、清单缺件、来源/授权不符或当前摘要变化不能宣称完成。原片身份、服装、动作、画质、名义时长、嘴型、台词和声音品质不做默认评审；未测项为 null，`qualityReviewed=false`，不得当作品质已通过。

预生产归档的 `attempt-*.shotlist.json` 可能明确带 `draft:true`，还必须补齐片型必备标签和证据并经过本次待新生成镜头的渲染前检查；已成功原片不因历史草稿格式或新字段规则被重新渲染。文档不能把未提交的草稿提升为真实供应商成功。

本仓预生产的实际入口在 `apps/server/src/video/router.ts#studioRouter.start`，再进入 `studio-worker#startVideoProjectRun`。方舟制片和本地后期使用 `scripts/tools/full-chain-film.mts`。北京 HappyWan 及场景档案项目按 §5.0 通过 `scripts/tools/render-project.mts` 的服务入口渲染。不得用 §3.3、§3.5 的方舟流程代发。正式生产资格以服务回执为准。

当前 Studio 的 `intent` 最多 2000 字符，可带 `metadata`；完整 brief 仍需留在项目资料，并可放入 `metadata.brief` 传入服务，不能只留一个短标题。新建与指定 `projectId` 补跑均读取 `metadata.brief.duration`，与 PRD 共用既有时长校验：接受 5–180 秒内的有限数值或纯十进制数字字符串，缺省时才使用 30 秒；明确提供的非法值在分流、立项或启动前返回 `BAD_REQUEST`，不会静默改成默认值。这个修复只统一需求头的目标秒数，画幅与平台仍按原有分流规则处理，实际镜头总和和最终媒体仍须另验；不能因入口接受了目标秒数就声称下游已兑现。发现固定项被改写时停止进入付费渲染，保留当前原件与具体差异。

片型自动选择对每个原始需求文本字段使用局部确定性文本规则，选择理由与命中证据使用同一份处理结果：排除明确负面块，识别完整否定短语及已支持的否定动作谓词，转折后恢复正向内容。例如“不持手机或相机”不能单凭其中的物品名选成科技测评；“无人机开箱”“不锈钢智能手表开箱”等普通肯定名词不会仅因包含“无”或“不”而被删掉。原始用户文本和 Brief 保持完整，显式 `scenePolicy.id`、未知条目拒绝、多条目判优与同优先级冲突、已选规范及后续审核保持原流程。这些规则只用于自动选型，不改变现有分镜审计，也不保证理解任意自然语言或未支持的否定表达；仍需核对实际选型回执和本轮注入的规范。

### 3.0 AI 办公 Agent 使用同一条原生流程

Codex、Qoder 和其他本机 Agent 接入后，优先使用 `scripts/edit-agent.mjs` 或 `scripts/edit-agent-mcp.mjs`。先按 [接入指南](AGENT-CLIENTS.md) 生成并核对配置。MCP 的 `initialize.instructions` 会给出同一流程；连接成功不代表服务认证、前期资格、媒体预算或付费授权成功。

| 顺序 | CLI 能力 ID（MCP 加 `workloom_` 并将点改为下划线） | 工作台必须核对 |
|---|---|---|
| 1 | `growth.video.workbench.guide` | 本文完整正文、Edit 产品身份和 SHA-256 |
| 2 | `edit.agent.doctor` | 运行时、私有目录、同机 Edit 服务、实际成员认证分别就绪；生产授权仍单独检查 |
| 3 | `edit.video.workflow.plan` | 输入 `{intent, brief?}`；`intent` 是完整用户原话，完整 Brief 原样保留。仅取用户明确总时长，禁止附加「3 镜 × 10 秒」、其他镜数、逐镜秒数或镜头顺序 |
| 4 | `edit.video.workflow.start` | 已有本次文字前期授权时，发送同一原话/Brief、稳定 `idempotencyKey`、`authorization:{textGeneration:true}`，保留返回的 `jobId` |
| 5 | `edit.video.workflow.status` | 输入 `{jobId}`；持续读取同一作业，处理正式审批与原始失败，不因客户端超时、取消等待或重启换键重提 |
| 6 | `edit.video.workflow.continue` | 当前前期来源、G7、需求合同和媒体预算授权齐备后，发送同一 `jobId` 与 `authorization:{mediaGeneration:true}`；进入本仓已有 Film、后期、技术质检 |
| 7 | `edit.video.workflow.status` | 回读当前产物、技术质检和封面。遇到 `DELIVERY_COVER_DRAFT` 时按 §3.3.1 补交设计稿，在同一作业内执行本地后期。只有实际 `delivered:true`、`delivery.coverVerified:true`、当前文件及必需回执齐备，才对用户报告交付 |

实际 JSON Schema 用 `describe` 或 MCP `tools/list` 读取。CLI 只接受 JSON 文件或标准输入，不拼接 shell 命令执行用户原话。以下计划读取只产生本地计划，不发送付费生成请求：

```bash
node scripts/edit-agent.mjs invoke edit.agent.doctor
node scripts/edit-agent.mjs describe edit.video.workflow.start
# request.json 内容：{"intent":"完整用户原话","brief":完整已确认的Brief对象}
# 不要把示例占位文字当作真实用户需求提交。
node scripts/edit-agent.mjs invoke edit.video.workflow.plan \
  --input-file "$EDIT_RUN_ROOT/request.json"
```

用户已经给出本次文字生成授权时，Agent 自主按实际工具契约启动，不需要重复询问。`authorization` 只是记录已有授权，不能凭工具连接状态或菜单上的执行权限推定付费范围。启动请求使用稳定幂等键；适配器把请求和原生回执写入 `WORKLOOM_EDIT_JOBS_ROOT`，后续只使用同一 `jobId`。相同键但输入或实例绑定变化会拒绝。作业根和服务地址由操作者环境固定，工具输入不能自带 API、目录、密钥或任意命令。

`pending`、`start_unknown`、`status_unavailable`、`preproduction_running`、`awaiting_approval`、`preproduction_archived` 都没有完成成片交付。结果未知时回读原 `jobId` 和原正式任务；适配器不会再提交第二个执行 worker。客户端取消等待不撤销已提交的作业。仅前期失败且正式 `repair_plan` 判为可承接时，才按 §3.2.1 走 `edit.video.workflow.repair_plan` / `edit.video.workflow.repair`；不得以完整重跑替代原失败恢复。

该接入层复用原生模型路由、预算和重试政策，没有新增限额或取消原闸。当前媒体接续的原生预算仍要求统一逐镜时长并遵守既有任务上限；如果正式管线输出不兼容，保留实际阻塞，不改镜数、逐镜时长或原话来迁就执行器。前期文本也可能产生模型与检索费用；doctor 的零付费检查与 plan 的本地计划不代表后续预算已批准。图像、视频生成和对外发布分别按实际授权执行。

### 3.1 核对环境、授权和路由

在仓库根运行 `node scripts/tools/codex-video-preflight.mjs --api "$EDIT_API"`，核对当前 Git SHA、实际服务和所选模型目录。其可用性结果只证明检查到的配置、依赖和接口。开始付费前期前，应有本次租户、项目、可发送的素材范围、授权模型、预算上限、预期调用与重试范围，以及额度和审批记录。前期也可能产生 LLM、检索或出图费用。遇到有硬金额上限的任务，只有具备能覆盖此次调用的预算闸才启动，不能把静态报价或终端计时当作实时限额。

营销片需要能核验商品来源原文的 A1–G1。仓内商品档案可以定位型号、图片用途和原始出处，不能代替当前运行取得的正文、来源摘要和真实审核回执。如果运行显示没有来源候选或 `MARKETING_A1_UNVERIFIED`，先核对本次检索和公开来源访问；不要把失败的原始档案改成通过。正式 RDAS 的产品派单若报告无法证明逐请求预算预占与结算，保持 `blocked`；先补可验证的预算控制，再进行真实模型实测。

在私有作业目录准备用户原话和 `brief.json`。把已明确的商品、平台、时长、账号、声音与制作要求放入实际 brief，保留素材授权和使用范围。下面从同一个 brief 生成 Studio 请求。作业目录使用接入步骤中的 `EDIT_RUN_ROOT`，源码、密钥和其他作业均留在该目录以外。

```bash
: "${EDIT_RUN_ROOT:?指定本次专用的仓外私有作业目录}"
: "${EDIT_RAW_INTENT:?提供本次用户原话}"
: "${EDIT_BRIEF_JSON:?指定完整 brief.json}"
umask 077
export WORKLOOM_VIDEO_ARTIFACT_ROOT="$EDIT_RUN_ROOT"
node --import tsx scripts/tools/route-video.mts \
  --title "$EDIT_RAW_INTENT" --brief "$EDIT_BRIEF_JSON" \
  --out "$EDIT_RUN_ROOT/route.json"
printf '%s' '{"path":"route.json"}' | \
  node scripts/workloom-agent.mjs invoke growth.video.route.record --input-file -
```

这一步按本地规则分流。只有单独授权模型仲裁时才使用 `--llm`。返回 `clarify` 时按缺项完善资料，`explainer` 则走口播解说入口。营销、叙事继续下文。保存真实分流记录。若调用方依据用户明确选择传入 `route: "marketing"` 或 `"narrative"`，应与本次记录一致。

### 3.2 通过 Studio 启动并读取状态

Codex 终端使用本仓原话入口。默认输出只读计划，保留原话并将唯一明确时长写入 `metadata.brief.duration`。支持数字秒数、常用中文整数秒数和明确的分钟数。多种时长、范围或原话与 Brief 冲突时停止。缺少时长时先补齐。可通过 `--brief` 提供本仓接受的标题、商品、品牌名、受众、平台、画幅、描述、人物、账号、声音、完整 `requirements`、`constraints` 和 `productionRequirements` 等结构化字段；未知字段按实际契约拒绝，不静默裁掉需求。

```bash
node --import tsx scripts/tools/codex-video-workflow.mjs --intent "$EDIT_RAW_INTENT" --brief "$EDIT_BRIEF_JSON"
# 仅在已有正式 B 端成员令牌、本轮前期授权、预算和素材范围时执行。
node --import tsx scripts/tools/codex-video-workflow.mjs --intent "$EDIT_RAW_INTENT" \
  --brief "$EDIT_BRIEF_JSON" --execute --api "$EDIT_API" \
  --receipt "$EDIT_RUN_ROOT/studio-start.json"
node --import tsx scripts/tools/codex-video-workflow.mjs --status \
  --receipt "$EDIT_RUN_ROOT/studio-start.json"
```

`--brief` 可省略；如已确认 Brief，应在计划与执行使用同一份。令牌仅在受控进程环境传入。客户端先在本机连接上通过 `GET /health/product` 核对服务制品的 Edit 身份，再沿用同一连接发送令牌。收到 `STUDIO_PRODUCT_MISMATCH` 或 `STUDIO_PRODUCT_UNVERIFIED` 时，先核对端口和实际运行版本。`EDIT_RUN_ROOT` 须为当前用户拥有的私有目录。启动一次后保留原回执，不因超时另换路径提交。返回 `awaiting_approval` 时到 Studio 核对正式审批，`preproduction_archived` 表示读到同轮前期记录及摘要，按 §3.3 接续 Film 或 §3.4 核验实际片单与资格。口播、待澄清和未知启动各有独立下一步。仅有 Studio 启动、前期状态或前期档案时，作业还没有经过成片交付质检。

已有 Studio 作业或兼容客户端可使用以下直接 tRPC 示例读原回执、状态及档案。也可以在已登录的本机产品界面发起正式项目。以上三种方式选择一个启动入口，同一作业不可重复提交。确认 `WORKLOOM_ACCESS_TOKEN` 对应实际 B 端成员工作区和权限。服务响应仅存本次私有目录。

```bash
studio_api() {
  node --input-type=module - "$@" <<'NODE'
import { closeSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { withVerifiedEditService } from "./scripts/tools/lib/edit-service-session.mjs";

const [action, inputFile, outputFile] = process.argv.slice(2);
const token = process.env.WORKLOOM_ACCESS_TOKEN;
if (!token || !["start", "status", "archive"].includes(action) || !inputFile || !outputFile) {
  throw new Error("指定操作、文件和当前工作区 B 端令牌");
}
const isStart = action === "start";
const input = JSON.parse(readFileSync(inputFile, "utf8"));
const key = action === "status" ? "runId" : "projectId";
if (!isStart && !input[key]) throw new Error("启动回执缺少 " + key);
await withVerifiedEditService(process.env.EDIT_API, token, async call => {
  // 占用启动回执路径后才提交，避免在同一目录重复启动。
  const receipt = isStart ? openSync(outputFile, "wx", 0o600) : null;
  try {
    const data = await call("video.studio." + action, isStart ? input : { [key]: input[key] });
    writeFileSync(receipt ?? outputFile, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
  } finally {
    if (receipt !== null) closeSync(receipt);
  }
});
NODE
}

# 新项目使用前面分流时的原话和 brief。
node --input-type=module - "$EDIT_RAW_INTENT" "$EDIT_BRIEF_JSON" "$EDIT_RUN_ROOT/studio-input.json" <<'NODE'
import { readFileSync, writeFileSync } from "node:fs";
const [intent, briefFile, outputFile] = process.argv.slice(2);
const brief = JSON.parse(readFileSync(briefFile, "utf8"));
if (!intent.trim() || intent.length > 2000 || !brief || typeof brief !== "object" || Array.isArray(brief)) {
  throw new Error("需要 1–2000 字符的 Studio intent 和完整 brief 对象");
}
writeFileSync(outputFile, JSON.stringify({ intent, route: "auto", metadata: { brief } }, null, 2) + "\n",
  { mode: 0o600, flag: "wx" });
NODE

# 仅在未使用 Codex 入口或产品界面启动时，按本次前期授权与预算通过此兼容入口提交一次。
# studio_api start "$EDIT_RUN_ROOT/studio-input.json" "$EDIT_RUN_ROOT/studio-start.json"
# 两种终端入口都可复用原启动回执。存在 runId 后读取 §3.4 需要的正式状态。
studio_api status "$EDIT_RUN_ROOT/studio-start.json" "$EDIT_RUN_ROOT/studio-status.json"
```

启动成功只表示已建项目或已登记运行。查看 `projectId`、`runId`、`pipeline`、`status`、`currentGate`、`error` 与 `pendingApprovalId`。产品界面启动时，可从实际项目和本轮状态获取相同的 `projectId` 与 `runId`。以真实 `finished` 及同轮归档证据进入下一步。若有审批，从产品的对应操作核实并完成它。失败保留原始原因。启动请求超时、掉线或回执为空时，从本次工作区的项目及档案核对是否已登记运行，再决定恢复。

### 3.2.1 前期提示词失败后，从失败处接着修

已有营销前期通过 G1–G4，并留下可回读并逐项核验的提示词字段合同和 G6 诊断时，可使用独立的提示词修复入口。先保留已审需求、策划和人物图片，只为有明确缺失或冲突的字段新写内容，再实际执行当前 G5、G6、G7、最终营销事实审核及正式前期归档。普通 `studio.resume` 仍是原有恢复入口，不会自动采用这条材料承接路径。

**narrative 的 G6 checkpoint 接续（同一组 tRPC 入口）**：最新 narrative preproduction attempt 失败、已经过 G2/G3/G4 且留下 `G6_PROMPT` 退修、`promptCheckpoint` 和 4 门证据时，`video.studio.promptRepairPlan` 返回 `kind:"ready"`、`pipelineKind:"narrative"`、`mode:"narrative-g6-continue"`；`retainedGates` 为 `G2/G3/G4/G6_PROMPT`，`sourceOutputSha256` 绑定退修输出。此时 `video.studio.repairPrompts` 调用既有同轮 `continuePromptCheckpoint`：**同一 run / attempt**，先重审 G6，通过后继续 G7，随后沿用既有 G8。它不重写字段（本入口 `authoringFields` 为空，不接受调用方提交字段正文），也不产生新项目或新 attempt。没有 G6 退修 checkpoint 的早期失败返回 `NARRATIVE_G6_CHECKPOINT_REQUIRED`，不得伪造断点。

**G8 不重做前期**：缺审批时 `video.render.submit` 返回 `G8_HUMAN_APPROVAL_REQUIRED`，审批完成后用同一资格与 `g8ApprovalId` 重试；服务用 `recoverG8Qualification` 恢复原资格，审批只核销一次。已过期的原审批不自动续用，只有默认关闭、证据逐字节核验的 `production-review-reuse` 窄路径可复用内容决定。若需状态，读 `video.production.g8Status`；不重做 G6/G7、不换审批/资格。

产品生成工作室在当前项目没有正式服务镜头时显示「从失败处接着修」。先点「检查能否接着修」：这一步只读取材料，显示可以保留的镜头、问题字段、原始资料有效期或无法沿用的具体原因。只有再点「修复提示词并重新审核」才调用已配置的 AI。运行中刷新的是同一修复；启动回执丢失时，「接回同一修复请求」继续使用原计划摘要与尝试编号，不创建第二轮。修复完成而镜头列表读取失败时，只刷新该轮列表，不重新调用模型。

Codex、Qoder 和其他已接入的新 Agent 优先调用 `edit.video.workflow.repair_plan`，输入 `{projectId}`，从返回的 `plan` 中读取实际 `kind`、`expectedLatestAttempt` 和 `planDigest`。只有 `kind:"ready"` 且本次文字修复已授权时，才用 `edit.video.workflow.repair` 提交 `{projectId, expectedLatestAttempt, planDigest, idempotencyKey, authorization:{textGeneration:true}}`。保留该修复返回的 `jobId`，后续用同一 `edit.video.workflow.status` 回读，不另建新任务。服务完成修复后，适配器核验当前归档和正式镜头，保存同 job 的原生交接；当前资格、媒体预算和本次媒体授权齐备时，可用同一 `edit.video.workflow.continue` 与 `authorization:{mediaGeneration:true}` 正式接续 Film。修复 job 与普通 start job 使用同一状态/接续入口，不要求工作台手造片单或转换回执。

上述新 Agent 工具内部调用同一已验证 Edit 服务的两个正式 tRPC 入口；下面的直接请求示例保留给兼容客户端：

- `video.studio.promptRepairPlan`，只读，输入 `{projectId}`。返回 `kind:"ready"` 时包含 `planDigest`、`expectedLatestAttempt`、`sourceRunId`、`sourceCollectedAt`、`sourceExpiresAt`、`retainedGates`、`retainedShotCount`、`authoringFields` 和 `warnings`；`kind:"unavailable"` 给出 `code` 与 `message`。
- `video.studio.repairPrompts`，工作区写操作，只接受 `{projectId, expectedLatestAttempt, planDigest}`。服务重新读取原件、核对当前项目和租约，再原子认领新尝试。`kind:"started"` 返回 `runId` 与 `sourceAttempt`；同一计划的重复请求返回同一真实运行。`busy` 或 `stale` 时保留具体原因，不自动切换为完整重跑。

先读取计划，保存当前服务返回的原件索引和摘要：

```bash
node --input-type=module - "$EDIT_PROJECT_ID" "$EDIT_RUN_ROOT/repair-plan.json" <<'NODE'
import { writeFileSync } from "node:fs";
import { withVerifiedEditService } from "./scripts/tools/lib/edit-service-session.mjs";
const [projectId, output] = process.argv.slice(2);
if (!projectId || !output || !process.env.WORKLOOM_ACCESS_TOKEN) throw new Error("需要项目、私有计划路径和当前成员会话");
await withVerifiedEditService(process.env.EDIT_API, process.env.WORKLOOM_ACCESS_TOKEN, async call => {
  const plan = await call("video.studio.promptRepairPlan", { projectId });
  writeFileSync(output, JSON.stringify(plan, null, 2) + "\n", { mode: 0o600 });
});
NODE
```

只有本次文本修复已经获得授权、模型与运行预算就绪时，才执行下面一步。客户端不提交提示词正文、图片路径或自称已通过的门记录；服务只接受来源计划标识并重新核验。请求文件先于发送保存，重送保持相同内容：

```bash
node --input-type=module - "$EDIT_RUN_ROOT/repair-plan.json" "$EDIT_RUN_ROOT/repair-start.json" <<'NODE'
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { withVerifiedEditService } from "./scripts/tools/lib/edit-service-session.mjs";
const [planFile, receiptFile] = process.argv.slice(2);
if (!planFile || !receiptFile || !process.env.WORKLOOM_ACCESS_TOKEN) throw new Error("需要计划、私有回执路径和当前成员会话");
const plan = JSON.parse(readFileSync(planFile, "utf8"));
if (plan.kind !== "ready" || !plan.projectId || !plan.planDigest || !Number.isInteger(plan.expectedLatestAttempt)) {
  throw new Error("当前材料尚不能接续，请先核对计划中的原因");
}
const input = { projectId: plan.projectId, expectedLatestAttempt: plan.expectedLatestAttempt, planDigest: plan.planDigest };
const requestFile = receiptFile + ".request.json";
try { writeFileSync(requestFile, JSON.stringify(input) + "\n", { mode: 0o600, flag: "wx" }); }
catch (error) {
  if (error.code !== "EEXIST") throw error;
  assert.deepEqual(JSON.parse(readFileSync(requestFile, "utf8")), input, "已有请求属于另一份计划，请保留原回执并先对账");
}
await withVerifiedEditService(process.env.EDIT_API, process.env.WORKLOOM_ACCESS_TOKEN, async call => {
  const started = await call("video.studio.repairPrompts", input);
  writeFileSync(receiptFile, JSON.stringify({ projectId: input.projectId, pipeline: "marketing", ...started }, null, 2) + "\n", { mode: 0o600 });
  if (started.kind !== "started") throw new Error(started.message ?? "当前未启动，保留回执后核对原因");
});
NODE
```

仅使用上面的兼容 raw tRPC 示例时，执行 `EDIT_STUDIO_RECEIPT="$EDIT_RUN_ROOT/repair-start.json"`，用该直接响应回执中的 `runId` 读取原有 `video.studio.status`；完成后仍按 §3.4 比对本轮正式 `production.shots`、完整片单和前期输出。这个 raw tRPC 修复回执不是 `codex-video-workflow` 启动回执，不能拿旧运行的 `--continue` 或把该 JSON 文件直接当作原生回执代替本次修复交接；兼容路径核验当前原件后，按 §3.5 的正式 Film 入口执行。使用上文新 Agent `repair` 得到的修复 job 则由适配器保存原生交接，继续用同 job 的 `status` / `continue`。两种路径都不能把启动回执、历史批准或修复草稿当成已生成视频，后续资格和付费渲染继续走正式入口及真实 G8。

当前接续范围为无对白、具有已保存 G4 冻结视觉合同及已审选角、明确平台、受控人物原图选择、完整 G1–G4 原件和可核验 G6 字段证据的营销前期。能够逐项恢复的现存值保持原摘要；缺失字段只在原合同和真实诊断可证明缺失时标为新创作，不补造历史原文或原值摘要。模型、时长、参考图或其他不可变请求规格缺件时，不能由作者猜值补齐。过早失败、缺少结构化 G4 附件、无法逆向还原的旧合同或未配置受控原图时，入口明确返回不可接续原因。

修复仍失败时，保留新字段合同、原始拒绝与新创作回执。下次明确修复读取最新失败草稿，并继续引用最初已审来源；不把中间失败尝试改成通过，也不通过复制原件刷新原事实的有效期。原件、项目身份、人物版本/授权/字节或资料有效期变化时停止。新入口沿用现有模型调度与外层运行预算，不新增默认的调用次数或费用额度，不缩减单次合法窗口；需要总次数或金额硬闸的运行，仍须先配置相应预算执行面。

### 3.3 使用原回执接续正式 Film

准备整链作业时，在私有 `EDIT_RUN_ROOT` 下创建 `studio` 目录，并从与 CLI 相同的干净 Git 提交启动本机 Edit 服务。
服务使用 `HR_WORK_DIR="$EDIT_RUN_ROOT/studio"` 和 `HR_DEFER_RENDER=1`，让 Film 接手渲染。
在已获得本轮渲染、供应商用量和素材外发授权后，按 [单作业供应商用量账本](edit-task-provider-budget.md)
启动本轮 `--profile workflow` 用量网关。通过进程环境提供本轮的 `WORKLOOM_BUDGET_GATEWAY_TOKEN`、
与网关 `--task` 一致的 `WORKLOOM_BUDGET_TASK_ID`，以及同一回环网关的 `LLM_BASE_URL` 与 `ARK_BASE_URL`。
两者分别以网关根地址和 `/api/v3` 结尾。默认不设置产品自有金额上限；若上层另有明确消费合同，才提供
`WORKLOOM_BUDGET_APPROVED_MICRO_CNY`。网关规格、实际镜头秒数、当前范围及（存在时的）显式额度均须匹配，才可用原回执运行：

```bash
node --import tsx scripts/tools/codex-video-workflow.mjs --continue \
  --receipt "$EDIT_RUN_ROOT/studio-start.json"
node --import tsx scripts/tools/codex-video-workflow.mjs --status \
  --receipt "$EDIT_RUN_ROOT/studio-start.json"
```

命令回读当前 Studio 运行和正式 `video.production.shots`，比较项目、尝试、提示词与原件摘要，随后将同轮原件交给本仓 Film。
角色、分辨率、画幅、帧率、字幕和明确制作要求由当前片单的原生契约传入。Film 保留普通镜 G8、素材镜 G-MAT1 和肖像用途授权检查。
`--continue` 会消费授权范围内的资源。Film 子进程只使用经核验的本轮用量网关。
用量网关按本轮任务和范围逐请求记录预占并结算真实 usage，价格口径为估算，真实费用以账单为准。若本轮已有前期费用，
还需核对前期的原用量台账。等待审批、来源变更、冻结账本或服务目录不符时不会派发 Film。Film 启动回执先于执行落盘，退出或 ACK 丢失后使用原回执对账。
`finished` 表示当前交付文件经过技术质检，清单绑定本轮镜头摘要，实测时长和封面凭据符合原合同。

### 3.3.1 设计封面并在原作业完成后期

普通生成任务默认交付独立封面 PNG，并将封面放进视频开头。封面设计师先看本轮已授权镜头与干净母版，依据真实内容写至少五条标题候选，逐条核对事实、评分和禁用词，再选定标题、镜号、取帧时间、字体、颜色与版式。按实际画幅检查安全区、主体遮挡和首帧可读性。封面设计稿用 UTF-8 JSON 保存，保留候选、自检和选择理由。不得把临时截帧、文件名、自动占位标题或前期标题卡当作设计稿。

在本仓 `CoverPlan` 的根对象中填写 `copyCandidates`。每条包含 `text`、`hookFormula`、`fact`、`reason` 与至少 6 分的 `total`。去掉空白后须有至少五条不同的文案，`headline` 必须选自其中一条。实际完成自检且禁用词零命中后，记录 `copySelfCheck.passed=true` 和 `copySelfCheck.forbiddenExamplesHit=[]`。填入 `background.shotId`、`background.atSec`、`typography`、`layout`、`person` 和 `rationale`。保留平台封面知识库的匹配记录，不得禁用或伪造。

| 原合同 | 交付与时长核对 |
|---|---|
| 未指定封面方式，或 `openWithCover:true` | 默认前插静音封面（`prepend`），总长为正片实测长度加实际插入时长。若总长必须保持不变，使用同画布透明标题层叠在首镜（`overlay`），保留原声与正片长度 |
| `openWithCover:false`，未明确免封面 | 保留无封面片头的母版，另交与本轮视频绑定的独立 PNG（`standalone`） |
| `openWithCover:false` 且 `coverDelivery:"none"` | 按明确授权交付无封面母版（`none`），不得为省步骤改写原任务 |

原生接续从冻结的 `productionRequirements.coverIntroSeconds` 取得片头显示秒数，直接调用 Film 时对应 `--cover-intro-seconds`。默认 0.6 秒。使用透明标题层时在设计稿根对象中写入 PNG 的实际 `titleLayerSha256`，两件同时提交。透明层只在需要片头的作业中使用。设计稿与 PNG 均须为原回执同目录的普通文件，不能使用链接或借用其他作业路径。

**终端接续**可在首轮资料齐备时传入稿件，也可在取得镜头后补交。使用原回执，设计稿路径须为真实绝对路径。使用透明层时在同一命令追加 `--cover-title-layer "$EDIT_RUN_ROOT/cover-title-layer.png"`。

```bash
node --import tsx scripts/tools/codex-video-workflow.mjs --continue \
  --receipt "$EDIT_RUN_ROOT/studio-start.json" \
  --cover-plan "$EDIT_RUN_ROOT/cover-plan.json"
node --import tsx scripts/tools/codex-video-workflow.mjs --status \
  --receipt "$EDIT_RUN_ROOT/studio-start.json"
```

**CLI 或 MCP 的 `edit.video.workflow.continue`** 只在 `WORKLOOM_EDIT_JOBS_ROOT/<jobId>/` 读取固定文件 `cover-plan.json` 和可选 `cover-title-layer.png`，工具输入不接受路径。需要先取得镜头时，保留首次生成后技术合格的母版草稿。只在 `delivery_unverified` 且错误码为 `DELIVERY_COVER_DRAFT` 时，完成设计后用同一 `jobId` 和原有媒体授权再次调用 `continue`。工作台重新核对服务、当前审批、源码、片单和原始 Brief。补稿只使用原任务的 Film 工作目录与原有来源回执做本地后期，无需另领生成预算，不重新生成或自动替声。并发调用只登记一个补稿 worker。中断、来源变化、历史缺证和未知结果须保留原件并查明原因，禁止重投。

**交付前**打开 `current.json` 所指的发布清单，核对 `coverProof.mode`、`publish.completeVideo` 和 `publish.recommended`，再对照 `delivery.coverMode`、当前成片的摘要、实际首帧、封面结束位置、总长和原声音轨。若 `coverProof.mode="draft"`、`publish.completeVideo=false`、缺证或质检未通过，只能说明目前有工作稿。独立 PNG、可播放的干净母版、技术检查通过或进程退出成功，均不足以证明封面已经入片。

### 3.4 读取并核验同一轮正式片单

```bash
studio_api status "${EDIT_STUDIO_RECEIPT:-$EDIT_RUN_ROOT/studio-start.json}" "$EDIT_RUN_ROOT/studio-status.json"
studio_api archive "${EDIT_STUDIO_RECEIPT:-$EDIT_RUN_ROOT/studio-start.json}" "$EDIT_RUN_ROOT/studio-archive.json"
node --input-type=module - "$EDIT_RUN_ROOT" "${EDIT_STUDIO_RECEIPT:-$EDIT_RUN_ROOT/studio-start.json}" <<'NODE'
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const root = process.argv[2];
const read = (name) => JSON.parse(readFileSync(join(root, name), "utf8"));
const start = JSON.parse(readFileSync(process.argv[3], "utf8"));
const status = read("studio-status.json");
if (!start.projectId || !start.runId || status?.projectId !== start.projectId
  || status.runId !== start.runId || !["finished", "done", "completed"].includes(status.status) || status.pendingApprovalId) {
  throw new Error("当前项目和运行必须已完成且没有待审事项");
}
writeFileSync(join(root, "project.json"), JSON.stringify({ projectId: start.projectId }) + "\n",
  { mode: 0o600 });
NODE
node scripts/workloom-agent.mjs invoke growth.video.production.shots \
  --input-file "$EDIT_RUN_ROOT/project.json" \
  > "$EDIT_RUN_ROOT/production-shots.json"
```

`production.shots` 返回当前来源和逐镜提示词。完整片单在同轮 `video.studio.archive` 的项目档案内。下面从真实归档比对运行、尝试、提示词及原始字节，打印片单绝对路径。核验器同时支持普通 `system-preproduction` 与明确的 `approved-source-prompt-repair` 原件；修复必须有当前服务给出的 `approvedSourceRepair`，并与输出、片单和原始承接清单的摘要、项目及运行身份一致。只在比对成功时把该路径用于 Film。渲染前重查一次当前项目和摘要。

```bash
node --import tsx --input-type=module - "$EDIT_RUN_ROOT" "${EDIT_STUDIO_RECEIPT:-$EDIT_RUN_ROOT/studio-start.json}" <<'NODE'
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { verifyStudioHandoff } from "./scripts/tools/lib/codex-video-film.mjs";
const root = process.argv[2];
const read = (name) => JSON.parse(readFileSync(join(root, name), "utf8"));
const start = JSON.parse(readFileSync(process.argv[3], "utf8"));
const archive = read("studio-archive.json");
const { result: production } = read("production-shots.json");
const stage = archive.stages?.filter(row => row.stageId === "preproduction")
  .sort((a, b) => b.attempt - a.attempt)[0];
if (!stage) throw new Error("缺少当前前期归档");
const handoff = verifyStudioHandoff({ archive, production, studio: start,
  studioRoot: join(root, "studio"), requestedDuration: start.durationSeconds,
  archiveReceipt: { attempt: stage.attempt, outputRef: stage.outputRef, outputSha256: stage.outputSha256 } });
console.log(join(archive.archiveRoot, "stages/preproduction/attempt-" + handoff.source.attempt + ".shotlist.json"));
NODE
```

将通过的绝对路径记作 `EDIT_SHOTLIST`。同时逐项检查角色与版本、商品、镜头时长之和、语言、平台、画幅、声音及禁止项。若 G1–G7 真实审批、镜头当前性、授权或正式原件无法对账，保留具体阻断。已有 `draft:true` 的同轮原始片单仍需正式 CLI 的片型与提交前门禁。保持原片单完整字节，修正业务输入时返回相应正式步骤。

### 3.5 通过正式 Film CLI 渲染并核验交付

按已审镜头与用户合同确定执行阶段、媒体参数和本次费用。渲染前核对当前模型目录、可消费预算、围栏、人审要求以及素材授权。使用产品固定工位时，在正式项目中取得同一轮当前资格、作业和预算回执。该工位无法证明审核过的参考图会进入同一供应商请求时返回 `VIDEO_REFERENCE_PLAN_UNSUPPORTED`。独立 Film CLI 可承接经过本路径授权和预算控制的参考图作业，真人肖像沿用平台授权素材入口。需要跨前期、素材和视频调用的总额硬闸时，按 §3.1 核验实际预算执行面再启用。

下列示例参数变量来自实际回执及冻结合同。素材镜使用 `material-gen`，需要新生成的普通镜按原生流程选择 `plates`、`videos`；声音、字幕、配乐、封面、合成和母版按实际交付启用。只在明确请求多版本时启用 `deliver`。对可复用源片优先走原任务恢复或正式后期路径。可先运行只读 `growth.video.production.plan`，输入真实 `projectId`、`platform` 和位于作业根内的相对 `shotlistPath`、`routePath`、`outDir`。未就绪时预览省略命令，按回执回到正式工位核对。实际执行参数来自本次合同。

```bash
EDIT_PROJECT_ID="$(node -p 'JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).projectId' "$EDIT_RUN_ROOT/project.json")"
: "${EDIT_SHOTLIST:?填写核验通过的同轮原始片单绝对路径}"
: "${EDIT_FILM_STAGES:?填写与本次镜头及交付合同一致的阶段列表}"
: "${EDIT_PLATFORM:?填写本次平台}"
: "${EDIT_ASPECT:?填写已审画幅}"
: "${EDIT_RESOLUTION:?填写已审分辨率}"
: "${EDIT_FPS:?填写已审帧率}"
: "${EDIT_KEYS_FILE:?指向已授权的仓外私有模型配置}"
node --import tsx scripts/tools/full-chain-film.mts \
  --shots "$EDIT_SHOTLIST" --project "$EDIT_PROJECT_ID" \
  --work-dir "$EDIT_RUN_ROOT/film-work" --out "$EDIT_RUN_ROOT/delivery" \
  --brief "$EDIT_BRIEF_JSON" --route "$EDIT_RUN_ROOT/route.json" \
  --keys-file "$EDIT_KEYS_FILE" --stages "$EDIT_FILM_STAGES" \
  --platform "$EDIT_PLATFORM" --aspect "$EDIT_ASPECT" \
  --resolution "$EDIT_RESOLUTION" --fps "$EDIT_FPS"
```

如用户要求烧录与侧车字幕同时交付，使用 `--subtitle-mode both`；指定持续文字时核对 `--subtitle-persistent-text`、`--no-title-card` 和字幕阶段。封面是否进片及实际片头秒数按本次交付合同选择阶段和 `--cover-intro-seconds`。封面设计师实际产出的结构化设计稿可通过 `--cover-plan <file>` 交给 `cover` 阶段；管线会校验五条候选、所选镜头和安全区，并从**未烧字幕的干净母版**取封面底图。人物档案使用实际已授权库和片单绑定，配乐使用获准素材。各阶段参数见 [AI 视频 runbook](../bundles/ai-video/README.md) 及下文。输出目录保持独立，渲染收据和原片保存在同一作业上下文。无 ACK 的已提交请求保持未知，已取得任务号时查原任务；欠费、额度和授权阻断据实处理。生成过程与发布分开，交付核验不会自动把内容发到社交平台。

用同一个 `WORKLOOM_VIDEO_ARTIFACT_ROOT="$EDIT_RUN_ROOT"` 和本次真实项目回读。下例为 HD 新生成，UHD 改用实际归档相对目录，正式后期复用作业按实际路径和 `kind:"post"` 回读。

```bash
node -p 'JSON.stringify({projectId:process.argv[1],workDir:"film-work"})' "$EDIT_PROJECT_ID" | \
  node scripts/workloom-agent.mjs invoke growth.video.production.status --input-file -
node -p 'JSON.stringify({projectId:process.argv[1],outDir:"delivery"})' "$EDIT_PROJECT_ID" | \
  node scripts/workloom-agent.mjs invoke growth.video.delivery.inspect --input-file -
node -p 'JSON.stringify({projectId:process.argv[1],outDir:"delivery",kind:"generation"})' "$EDIT_PROJECT_ID" | \
  node scripts/workloom-agent.mjs invoke growth.video.post.quality --input-file -
```

以实际阶段账本、供应商成功任务及原片字节、交付清单中的成片和当前技术质检回执为准。只有计划或模型目录、只到前期、无任务回执、技术检查未完成，均按实际阶段记录。人工检查播放、画幅、时长、首中尾画面、声音、字幕、封面和必需镜头。最终说明已核实的项、真实调用及复用数、授权使用范围和仍待复核的项。

## 4. 安全调用例子与三个场景

只读发现与计划：

```bash
node scripts/workloom-agent.mjs invoke growth.repo.readiness
node scripts/workloom-agent.mjs describe growth.video.production.plan
node scripts/workloom-agent.mjs invoke growth.video.production.plan --input-file work/film/plan-input.json
node scripts/workloom-agent.mjs invoke growth.video.production.status --input-file work/film/status-input.json
node scripts/workloom-agent.mjs invoke growth.video.delivery.inspect --input-file work/film/delivery-input.json
```

`plan-input.json` 只使用当前 schema 支持的字段：`title`、`projectId`、`platform`、`shotlistPath`、`routePath`、`outDir`。例如：

```json
{
  "title": "已冻结的用户需求原话",
  "projectId": "VID-CUSTOMER-01",
  "platform": "抖音",
  "shotlistPath": "work/film/shotlist.json",
  "routePath": "work/film/route.json",
  "outDir": "work/out-VID-CUSTOMER-01"
}
```

该输入不承载完整声音/商品/账号合同，不能用它覆盖生产资料。`status-input.json` 用 `{ "projectId": "VID-CUSTOMER-01", "workDir": "work/vm-VID-CUSTOMER-01" }`；`delivery-input.json` 用 `{ "projectId": "VID-CUSTOMER-01", "outDir": "work/out-VID-CUSTOMER-01" }`。使用项目实际目录，避免读错默认示例。

| 用户场景 | 正确动作 | 用户不用这条纪律会发生什么 |
|---|---|---|
| 指定 CEO 为某商品拍抖音片 | 冻结真人/商品/平台/时长/声音，先走系统营销前期，复用已批准人物和商品档案 | 会用错人、商品没有绑定或消耗额度后才发现身份不符 |
| 已有合格镜头，只改字幕或封面 | 先读原项目状态和交付清单，再走正式返修影响分析；复用原镜头 | 整片重渲花钱，或外部手工修改导致清单失效 |
| 指定原生声音、剧情顺序和精确时长 | 核对本仓是否支持所需音频路径，不能满足就保留阻塞，不替声、不重排、不拉速 | 看似产出成片，实际声音/剧情/时长已违背原始需求 |

## 5. Edit 当前能力边界

Edit 提供分流、正式前期、全链 CLI、阶段账本和交付核验入口。机器、账号与依赖状态按本次预检和实际回执判定。

- **没有 Growthtest 的标准后期新入口。**此基线没有 `scripts/tools/film-standard-post.mts`、`packages/video-studio/src/standard-post-contract.ts`，CLI 不含 `--standard-post`。不要复制别仓命令或声称本仓已支持。
- **没有 Growthtest 的 nativeaudio 专用契约。**本仓没有该专用合同文件，但普通全链默认保留原片完整节目声音，voice 阶段不隐式做 ASR 或补 TTS；只有明确配音、旁白、换声请求才进入新声音操作。不得静默替代原生声音或指定声线，也不得因声音品质失败自动重配。
- **Edit MCP 提供原有读取/预览和原生视频执行接入。**六个 `edit.video.workflow.*` 工具负责计划、文字前期启动、同 job 状态回读、媒体接续及提示词修复，`edit.agent.doctor` 分开检查接入与认证。执行复用正式 Studio、修复、Film 和后期入口，仍需本次文字/媒体授权、当前来源和预算；连接工具或读到指南不代表已启动或已交付。
- **后期使用本仓正式执行器。**普通 AI 视频后期执行 compose/color/subtitle/BGM/cover/master，接续入口需要软字幕时才执行 mux，交付一支保留原色、烧封面、烧台词、含 BGM 的母版；完整保留原片和真实回执。`deliver` 多风格包只在显式请求时执行。没有模型品质评价、试渲候选、画面差异/声音余量否决或自动重做；默认 UHD 只进行实际本地目标画布加工。真实加工、权限、来源与缺件失败仍明确。
- **不自动发布到社交平台。**交付清单核验完成只代表本地交付核验；外发需要独立业务授权和真实远端回执。

### 5.0 北京 HappyWan 标准版的服务入口

有已授权的实名主角时，先按[单人定妆照随任务授权](video-task-authorization.md#单人定妆照随任务授权)固定档案与本次范围。通用叙事与营销片入口均接收原始需求及单独的角色 ID、授权清单摘要和制作参数。营销片仍须通过本次 G1 商品事实和营销评审。保留档案人设、G3 出镜依据、G5 已选原件、G6 提示词与 G7 交接。服务在 G8 核对每镜请求正文的图片角色、数量、顺序和字节。空镜不挂人物图，可以单独使用获准的场景图。请勿在正文里粘贴图片地址或将参考任务改为文生视频。后期使用同项目已入库的原片，默认本机旅拍配乐按曲库标签匹配并保留自算音轨供质检。

要测试低成本纯文生视频，明确指定 `brief.videoModelId=happywan`、`character=none`、画幅、完整制作要求，分辨率用 `480p`、帧率用 24。不要携带人物、素材引用、首帧或种子。保留真实原生声音时让 `audio` 和 `productionRequirements.nativeAudio` 都为 true。时长仍由原生管线拆分，每个请求只接受 2 至 45 整秒。其他模型的原有默认规格不变。

1. 仅在服务进程提供 `DASHSCOPE_API_KEY` 与 `HAPPYWAN_WORKSPACE_ID`。使用北京业务空间的按量密钥。核对[官方请求格式](https://help.aliyun.com/zh/model-studio/happywan-video-generation-api-reference)和[计费](https://help.aliyun.com/zh/model-studio/happywan)。当前目录为人民币 0.30 元每输出秒，30 秒纯文本视频估价 9 元。文字与审核另外核算。
2. 运行原生 plan、start、status。保持 `HR_DEFER_RENDER=1`，禁用人物出图。当前接续工具遇到此档会停止方舟 Film，给出 `RENDER_PROJECT_MODEL_HAPPYWAN_REQUIRED`。在原项目上核验正式镜头、总秒数、预算与审批后，用 `scripts/tools/render-project.mts` 的服务生产模式，显式传入 `--model happywan`、`--resolution 480p`、`--aspect`、`--project` 和实际获批的 `--max-estimated-cny`。这一上限只校验本批报价，需单独控制前期费用。不能将其他供应商的合同改成 HappyWan 直接发送。已获所有者授权时，按[任务级付费授权](video-task-authorization.md)从正式源稿生成受信服务配置，G8 自动核验并逐镜核销。未配置或未命中任务范围的 G8 待人审时按原审批单处理。建议用 `--only` 逐镜保存 `--summary-out`。收到 `awaiting_approval` 代表服务已建单，尚未提交供应商。人工批准后，指定原项目和模型，加 `--resume-g8-from <原汇总路径> --only <该镜头编号> --max-estimated-cny <本镜上限> --summary-out <新汇总路径>`。服务端从现有审批恢复原资格。过期、已消费、来源变化、费用变化或结果未知时不可借此再次派单。每次写入使用新的汇总路径，参数名和值用空格分隔。重复参数、空镜号、等号式参数和覆盖原汇总都会中止。汇总保留本地路径与素材编号，不保存带签名的下载地址。
   - 明确无人物的 HappyWan 叙事短片不增加人物姿势和表情装饰。另有无台词要求时，主融合按镜返回单层 JSON，镜号与 25 个原生字段逐一校验，再按原结构组装。空镜声明不接受图片地址，人物与对白专用的二次改写不适用。保留原模型、字段补齐、质量检查和正式审批。
   - 叙事制作显式设置 `titleCard=false` 时，开场动作按实际镜号和时长保留，关闭首镜字卡设计与片名优化。片头专属字段不适用，首镜不生成标题占位，普通镜头的内容、时间、字幕和音频仍需按要求分别校验。
   - 仅当主回复为完整可解析的同镜对象、无重复键或额外字段、类型正确且只缺 1 至 3 项正文时，允许同一模型按原上下文只生成这些字段一次。缺项补充与已给出的原文分开校验，不能覆盖已有正文。主回复错误、补充错镜、越界或不完整即停止本批新请求，禁止截短需求重投或用规则填充默认镜头。
   - 此模型要求启用 `PROMPT_CONTRACT_V2=enforce`。提交前核验当前台词、镜号、脚本版本、资格、请求、载荷摘要、费用与审批。只在批准后的有效期内允许一次提交。任务授权由服务在提交时逐镜自动核验。采用单镜人工授权时，确认和提交分两步执行。
   - 工作区设置 `VIDEO_DAILY_CAP_CNY` 或 `VIDEO_MONTHLY_CAP_CNY` 后，服务会合计已结和未结金额，并在发起供应商请求前锁定本次预估费用。未知回执、超时及缺少可靠结算的任务继续占用额度，明确未受理的请求释放预占。并行请求可能在审批后才发现余额不足，此时不得复用已消费的授权。跨日的未结费用也保留，日月上限独立于每批报价和文字费用。
   - 叙事主片在 G4 审核前使用同一套 480p 和 24fps 声明。明确指定无人声时仍保留环境音，见[无对白制作要求](narrative-speech-policy.md)。
3. 完整镜头卡保存在原稿。仅当字段边界明确时，发送前合并逐字相同的静态值，保留字段标签、所有不同值、动作、时间、台词及编译纪律。多行歧义保留原文。审核和实际请求绑定同一份字节。超长或不支持的字段须回到原稿处理。
4. 查询短时断线、网关超时与下载滞后时，在现有轮询次数内继续核对原任务。后续镜头提交结果未知就停止新提交，同时回收之前已受理的片段。仅凭供应商成功不能判定入库成功。服务提交所得为片段，普通 Film 自动接续仍限其原有供应商。完成本地正式后期、完整解码与交付清单核验后才能报告成片。

### 5.0.1 场景档案与逐镜选图

同一条街的正反打可共用地点和时段，按机位分开选图。回到同一机位时可复用已选视图。雨夜与白天分别登记状态。真实门店须有获准实景照片和地点依据。虚构空间可用获准的创作图。场景图只提供环境参考，成片的空间连续性、地标和标题可读性仍需实看。

1. **启动前**按[场景档案](scene-archive.md)准备本项目的仓外私有目录和单图许可。在专用 Edit 服务设置 `HR_SCENE_ARCHIVE_INBOX`、`HR_DEFER_RENDER=1`、`PROMPT_CONTRACT_V2=enforce`。已知正式镜号时也可以使用 `HR_SCENE_ARCHIVE_MANIFEST` 与 `HR_SCENE_ARCHIVE_SHA256` 固定锁版。两种方式不能混用。无需场景档案时不设这些场景变量。
2. **G6 等待选图时**从专用目录读取 `request.json`，用 `scripts/tools/scene-archive.mts init` 初始化库存。按本次镜号与画幅登记空间、时段、机位、原件和单图许可。可查看[本机分镜表](scene-board.md)，逐镜检查裁切、替换共用图并导出草稿。用同一库存执行 `preview`，必需镜头有缺口时先补齐。核对 `selectionSha256` 后以 `lock --expect` 锁版，并用 `--handoff` 交给正在等待的服务。离线导出草稿不会自动生效。
3. **G7 后**按[场景参考图随任务授权](video-task-authorization.md#场景参考图随任务授权)核对 `video.production.shots` 的 `sceneArchiveSha256`。已选图的镜头须有 `sceneReference`，其 JPEG 摘要对应 `happyWanReferenceImages` 的末项。人物图在前，每镜最多一张场景图，图片总数上限仍为 50。明确无人物时 `portraits` 保持 `NONE`。场景字段 `sceneReferences` 单独记录说明与绑定摘要，不占用 25 或 30 个原生创作字段。
4. **正式发单及恢复**沿用同一服务、项目、清单与预算。客户端不得追加参考图。核对每镜实际请求、末张参考图摘要和供应商任务。原件、许可、裁切或范围变化时停止新提交，回到对应环节核验。已成功或结果未知的请求保留原回执，不换键重发。图片摘要匹配只证明输入一致。

**G6 缺图时**按[场景搜图与生图](scene-ipe.md)处理。在源码工作树运行 `pnpm scene:ipe needs`，用受信目录绑定当前库存和正式镜号。公开检索只传可公开的短词。真实地点不得用生图替代。专用服务端可设 `HR_SCENE_IPE_AUTO=1`，按[自动补图](ipe-service.md)提交 `ipe-batch.json`。运行 `pnpm scene:ipe status` 核对 `ipe-batch-result.json` 和逐组候选。Codex 按 `edit-scene-ipe` 技能处理新 `invoke-imagegen` 待办，使用内置 `imagegen` 生成或编辑，调用 `complete` 回填。独立 CLI 只准备待办。百炼千问限显式选用，并核对模型权限、预算预占及请求确认。按[核查与入库](ipe-intake.md)走 `review`、`admit`，用返回的新库存预检和交接。所有步骤受原审批时限约束。CLI、MCP 读指南不会触发生图或外发。

旧项目的 `full-chain-film.mts` 构图稿仅读本镜 `venueRefs` 首张，未指定时不借其他镜头的图。旧版 `render-project.mts --dry-run` 预览只认 `--refs` 池中由本镜点名的图，不能覆盖场景档案。遇到 `SCENE_ARCHIVE_SERVICE_REQUIRED` 时回到 §5.0 服务入口，勿删除场景要求重试。使用已入库原片的纯后期仍可按原签名回执继续。

## 5.1 默认后期与显式请求边界

- 已成功但旧品质失败的原片保留原记录，真实来源/当前字节通过后直接正式后期；新生成只限缺失或用户明确授权改变的点名镜。
- 镜头级清晰度/去雾在共享归一化层执行：默认 `--clarity auto`，只有黑位与细节共同支持“发灰/发糊”时才进入 `light/medium/strong`；2026-10-18 起强档半径收到 7×7、CAS 0.25，变体最终 look 不再叠加旧的固定 `conservative` 锐化。逐镜计划写入交付清单，显式 `--clarity off|light|medium|strong` 可覆盖自动判定。
- 同时请求字幕与弹幕时，两者合并进同一份 ASS、只编码一次，输出 `*.burned.danmaku.mp4`；字幕与弹幕 proof 绑定同一输出 SHA。1080P 文字层使用 `libx264 medium/CRF16`，UHD 使用 `medium/CRF14`。
- `edit:fastlane` 默认只执行各变体自己的调色；`--segment-color` 改为显式请求，避免“共享分段 LUT + 变体 look”两层创作调色叠加。
- 原节目音频默认保留，静音/黑帧/低分辨率/不同帧率源片不被品质阈值拒绝；工具实际解码、拼接、混音或导出失败必须返回错误。
- 显式提供音轨/分轨必须真实四角色、来源和签章授权齐备；null/false/空或非法结构不能静默当成省略。返修同理。
- 字幕默认完整文本与条目，弹幕没有默认 20 字/8 并发抽稀；有效限制只在用户明确请求时生效并如实报告。
- Color 的 best/match 和封面按明确方案一次本地执行；调色批次完整回传每项，有失败时 CLI 非零退出。没有默认残差、像素差、身份或整图模型品质裁决。
- 后期包与 HTTP 技术凭据只核对真实加工、来源/权限、版本和请求导出。历史签章保持可验证兼容，不要求重新补画面/声音质量证据。

需要全片保留警示或说明文字时，本地正式 `full-chain-film.mts` 可显式传 `--subtitle-persistent-text "本次完整文字"` 和 `--no-title-card`，且实际阶段必须包含 `subtitle`。持续文字作用于正片时间线，可与独立静音封面片头共存；不要再为了封面强制 `--no-open-with-cover`。当前沿用单个 Title 文字层，因此不能再传 `--opening-title`。省略该参数保留原有默认行为。本段只描述本地全链和连接器，服务端 worker 作业没有新增这几个参数的自动透传。

持续文字允许 1–120 个 Unicode 字符，去除两端空白后完整保留；空文本、换行、控制字符、无效 Unicode 和重复参数明确拒绝，不截断后继续。字幕连接器的 `plan`、`burn`、`sidecar` 使用 `--persistent-text`，与 `--title` 互斥。烧录与完整组合 ASS 使用同一生成器、字体样式和事件摘要，区间从实际视频流的 0 秒持续到末帧；ASS 百分秒时钟向上取整，最多多出 0.01 秒，不用口播结束时间代替片尾。

`--subtitle-mode both` 同时交付烧录版和包含台词与持续文字的完整 ASS；SRT、VTT 和英文 SRT 保持台词内容，清单明确标记 `dialogue-only`，不能用它们单独证明持续文字已交付。连接器实测顶部白字暗底的字体解析、文字范围和平台遮挡区，无法容纳完整文字时失败；本机布局检查不代签实际画面可读性。正式成片仍需观察首帧、末帧及中段，核对台词留白期间也持续显示、无标题卡/片头封面冲突，并检查当前烧录与 ASS 的文字、区间、样式和 SHA-256 回执及原生音轨。

## 5.2 Seedance 2.5 原始人物参考与任务恢复

新生成的人物镜默认启用人物参考，不再依赖调用方记得传 `--use-portrait-refs`。原始镜头卡须明确角色 ID 及逐镜出镜人物或 `character.appearanceInShots`；画外旁白的 speaker 和全片默认主角不会自动变成画内人物。当前生成角色的冻结版本、所有者用途授权、原始 front/closeup 字节与纯文生图 provenance/dispatch 必须一致。普通人物镜提交这两张原图；人物商品镜同时提交人物 front/closeup 与**完整商品档案参考集**。预生产构图稿继续留审，人物参考模式不把它提交为首帧，也不填造真人 `asset://` 授权。

**参考锚点不可遗漏（`workloom.reference-anchor-contract/v1`）。** 提示词里的 `image://characters/...` / 商品图文案只是语义声明，不是已提交证据。G-MAT1、G7 与 G8 在付费 POST 前把镜头人物、服装版本、商品档案逐项对到本次 `submissionPlan.inputs`；人物声明但 0 张人物图、人物版本/角度不符、商品声明但缺图、商品参考数量或字节不符，均 fail-closed。`--no-portrait-refs` 只用于验证失败路径，不能让有人物的镜头通过。

**服装也是视觉锚点。** 同一角色切换服装时必须使用该服装已封存的定妆照版本；当镜头 `wardrobeId`/服装文本指向非基线服装时，加载器按封存 `wardrobeHash` 选择对应版本，不能回落到基线版人脸后仅靠“哑光赛车服”等文字重画。没有对应版本、所有者验收或字节证据时，先运行角色工位生成/验收该服装版本，不允许进入视频生成。

生成完成后，只要实际请求包含本地人物/服装/商品基准图，`g-reference-anchor-render` 会用与请求相同的基准字节审看视频首中尾帧，核对人物身份、服装主色与结构、商品型号和外观。这个门不受 `--review-policy off` 影响；`off` 只关闭艺术评分，不能关闭参考锚点完整性。评审不可用或未配置模型时保持未验证并阻止进入正式后期。

2.5 请求完全省略 seed，明确整数镜长支持 4–30 秒，不把 13–30 秒夹成 12 秒，也不靠四舍五入或变速兑现合同。模型能力不确定、时长不支持、参考混用或原字节变化，在 POST 前停止。商品素材镜先用当前商品准备件与最终提示词做常识审核，补丁落盘后再记录请求 SHA；原图超过评审器预算时不会冒称评审器看过原件。

私有 `<workDir>/video-submissions/<projectId>/` 在 POST 前持久保存不可变 prepared/dispatch，收到真实 task ID 后先原子写 ACK，再查询状态。冷启动先核对冻结输入并 GET 同一 task，随后下载原产物；不会再次运行付费前期。查询/下载失败、排队超过本地期限、终态失败以及 POST 响应丢失均不自动重新 POST。无 ACK 的已 dispatch 请求保持 outcome unknown，须保留事实，不把本地 client ID 当平台幂等键。旧供应商成功原片沿原真实回执直接进入正式后期，不倒填曾使用新人物参考的记录。

### 5.2.1 需求意图延续合同（`workloom.production-intent-contract/v1`）

人物/商品参考锚点解决“声明了却没真正提交”的问题；需求意图延续合同解决另一类系统性问题：客户原话在路由、洞察、PRD、提示词融合和后期默认值之间逐层衰减，最后被“平稳、巡航、自然推进”等通用默认替代。速度只是其中一个可机检类别，同一机制同时覆盖人物、服装、商品、声音、字幕、平台、时长和跨镜连续性。

实现边界、阶段消费和扩展规则见 [需求意图延续合同](production-intent-continuity.md)。

- **冻结来源**：只从本次 `customerOriginalIntent`、完整 Brief 和片级客户字段提取条款，生成镜、模型改写的镜头卡和历史成功产物不会反过来成为权威。每条条款记录规范化原文、来源路径、来源 SHA-256、硬约束 ID 和合同摘要；完整合同写入 `<workDir>/intent-continuity-<projectId>.json`。
- **逐级携带**：SceneArchitect、G4 后的 PRD 权威输入、逐镜提示词、素材镜提示词、G7/G8 提交门、后期策略和交付清单引用同一 `contractSha256`。最终 3000 字级提示词使用紧凑授权块，列出全部适用分类和条款 ID；完整原文仍在同轮 Brief 与合同文件中，不能只依赖模型自行记忆。
- **冲突 fail-closed**：最终提示词缺少合同摘要、遗漏任一适用条款 ID，或高燃/竞速需求被镜头卡改写成“恒速、匀速、平稳跟拍、轻微收油、无加速/无超车”等正面要求时，G6/G7/G8 不付款。冲突必须回到需求或分镜来源修复，不能靠改审核文案放行。
- **逐类执行**：人物身份和服装版本继续走 G5/G-RP1 与逐镜真实参考字节；商品继续走 G-PROD1；声音继续保留原声或明确授权的新声音；文字、平台、时长继续由正式交付参数核对。合同不是这些门的替代品。
- **运动下游**：`motion=high-energy-action` 时，正式 CLI 默认为动作镜增加一次确定性速度坡道，并对成片执行 `G-INT1` 运动筛查。帧差只能发现“速度长期过稳/没有坡道”，不能证明真实车速、物理合理或艺术质量；真实加速、追近、并排、超越与冲线仍必须由生成提示词和人工画面复核兑现。对白镜不因项目风格加速口播。
- **帧率补偿**：`--frame-interp auto` 在高速动作项目中把低于交付帧率的源片转为运动补偿插帧；显式 `motion`、`blend`、`fps` 分别表示运动估计插帧、线性插帧和旧的复制/丢弃帧策略。合成回执逐镜记录源帧率、滤镜、转换类型和实际输出，完整解码仍是硬门。FFmpeg 的 `fps` 滤镜会复制或丢帧，`framerate` 与 `minterpolate` 提供插值/运动估计，具体滤镜语义以 [FFmpeg Filters](https://ffmpeg.org/ffmpeg-filters.html) 为准。

## 5.3 G3 需求合同与本次营销事实证据

正式服务端先解析本次人物选择，再把人物 ID、档案来源摘要和完整角色约束交给 Studio。明确无人使用 `mode=none`；直接调用包的工作台也必须提供经过宿主解析的选角凭据，不能凭人物名猜选角。G3 等待原有异步需求转换及 ProfileResolver 完成；固定 vendor 入口只在内存中应用已钉住摘要的调用点修正，仓库中的 vendor 文件保持原字节。入口、缓存身份或桥身份发生变化时停止，不能静默退回旧调用。

SceneArchitect 的同一次模型响应提供每个开场、主体和结尾节点的完整目的、时长、关键元素、物理道具及完整动作。动作绑定本次人物 ID，商品和环境动作分别用 `$product`、`$scene`；节点计数和时长总和须与真实结构一致。无可见道具必须显式说明理由。人物性格、履历、爱好和摄影规则不自动变成道具或动作；缺少真实结构时标为未核实并停止，不用规则词库补齐。该结构化合同进入实际需求清单和后续 PRD、剧本资料，不能只修改审核页的文字。

发送给 SceneArchitect 的结构说明使用本次实际 JSON Schema，并根据开场、主体、结尾各自的时长边界及同一目标推导节点数的可行范围；它只说明哪些分配可能满足原合同，不指定镜头数或预制场景。留白时长建议同样服从本次 schema，不沿用与主体下限冲突的固定秒数。节点内容、数量和逐节点时长仍由本次模型规划；`sceneCount` 包含开场和结尾，逐节点时长之和必须同时对应 `totalDuration` 和本次目标时长，保留原有 0.05 秒容差。

原生第一次调用不携带历史校验错误；同一次运行的既有第二次尝试只追加上次失败的有限校验事实，包括路径、校验关键词、边界及数值或长度，不回传原始场景 JSON、场景文案或私有权威原文。最终错误保留当前尝试的结构或算术原因；后续解析或传输失败不能沿用上一次的数字错误。每次运行的反馈独立，不补造节点、不按比例改时长，也不增加原有模型调用或重试预算。

本次营销权威路径中的 RiskAssessor 同样保留原有两次尝试及其完整 schema：技术风险 1–5 项、业务约束 1–4 项、缓解建议 1–4 项。第一轮不带旧反馈；若实际数组数量违反 `minItems` 或 `maxItems`，仅把本次校验器生成的固定 Risk 标签、白名单路径、数量和边界交给原有第二次完整重生成。不回传原响应、事实原文、任意字段名或自由文本，不剪数组、不填值、不放宽上限、不增加调用；第二次传输或解析失败仍保留当前失败，不能把上一次数量错误当成本次结果。反馈按本轮私有作用域隔离，其他洞察 Agent 与旧调用路径保持原有行为。

客户 `metadata.brief.audience` 保留为受众权威原文。模型生成的年龄、性别等细分另列为待审核假设，不能覆盖客户口径或被表述为已核实市场事实。人物档案用于角色表达；商品参数仍需独立事实证据。

营销 G2–G7 的真实评审同时收到本次已通过 G1 的完整原件和当前门原件。宿主绑定 tenant、workspace、project、run、attempt 五个作用域，检查 G1 真实模型通过且非降级的证明，并在评审前后核对文件路径、原始 SHA-256 和完整读取范围。metadata 自述、旧项目通过记录或另一轮尝试不能代替该证明。缺件、摘要变化、作用域不符、证据超出完整评审容量或模型不可用均不能被当作通过。

G1 只支持其已接受 `claims` 与 `restrictions` 范围内的商品事实。本门新增的外观、部件、性能、评价和竞品主张仍须逐项核对；G1 通过不自动批准后续门，不产生影片品质结论。明确无人物和商品的 G5 保留既有不适用语义。完整文本超预算时停止并记录容量缺口，不截断原件后冒称全文已审。

## 5.4 PRD 继承客户要求、已审场景与完整事实限定

营销 PRD 使用宿主私有配置交接的本次 G1 原件、完整裁决和五域作用域。生成前重新核对实际文件路径、SHA-256 与完整字节；浏览器 metadata 中的同名 authority 不授予权限。两个既有创意和制作规格模型调用收到完整 Brief、已通过 G3 的场景/选角合同，以及 G1 原件和嵌套来源评审意见。已接受事实的限制与非阻断审阅建议分别理解；建议保留原文，不能一概升级为事实禁令，也不能省略来源、日期和用途限定。

这两个模型调用在生成前还分别接收与返回后严格校验同源的完整有效 JSON Schema：创意调用输出裸 `creativeCore` 内容，制作调用输出 `visualSpecification`、`audioSpecification`、`characterSystem`、`scenePlan` 四模块对象。结构约束沿用本次 G3 场景与选角数量，保留现有字段、枚举、长度和数值边界；schema 只说明响应形状，不提供预写的 PRD。原生解析重试即便缩短通用提示，也重新附上本次完整 schema 与权威上下文，保留原有调用参数、模型、次数、重试、超时和输出预算。`visualReferences` 是模型自行选择的视觉风格参考字符串，不是商品事实或素材授权凭据；内容仍须服从 Brief 与本次 G1 用途限定。响应缺项或越界时继续停止，不补占位值过关。

PRD 门文档中的已审场景合同使用独立显示副本：只有场景的道具列表非空且 `noPropsReason` 为规范化的 `null` 时，省略这个不适用的显示字段；无道具场景的真实理由继续显示。原始合同、传递给后续生成的对象和摘要保持原值，其他空值或占位内容不会被过滤，原有占位检查继续生效。这一显示规则不代替 G4 的真实内容评审。

平台、时长和画幅沿用客户 Brief。工作台可在 `metadata.brief.productionRequirements` 显式提供 `resolution`、`frameRate`、`subtitleMode`、`nativeAudio`、`openWithCover`、`titleCard`、`durationToleranceFrames`。例如本次竖屏 HD 作业可使用 `{"resolution":"1080p","frameRate":30,"subtitleMode":"both","nativeAudio":true,"openWithCover":true,"coverIntroSeconds":0.6,"titleCard":false,"durationToleranceFrames":1}`。这些字段是客户制作要求，不能把声明当成生成模型已支持或交付已实测；模型目录、正式 CLI 和最终技术检查仍须逐项核对。旧调用没有提供该对象时保留旧入口兼容，不倒填成客户已明确要求。

该对象保留上述七个必需字段，并支持四个可选的明确交付声明：`coverDelivery` 为 `standalone` 或 `none`，分别声明独立 PNG/JPEG 封面或明确不要求封面；它不代替 `openWithCover` 的片头使用选择。`coverIntroSeconds` 为 0–5 秒有限数，默认 0.6 秒，0 表示显式关闭封面片头。`sidecarPolicy` 为 `dialogue-only` 或 `dialogue-and-composite-ass`：前者只声明对白侧车，后者同时声明对白 SRT/VTT 与包含对白和已请求持续文字的完整组合 ASS，不能把两类文件说成文字内容完全相同。`persistentSubtitleText` 采用与正式 CLI 一致的单行 1–120 个 Unicode 字符要求，去除两端空白但不截断，不接受换行、控制字符或无效 Unicode；持续文字与标题卡或不能承载它的字幕策略冲突时明确失败，但可与静音封面片头共存。省略这些可选项不增加新的客户要求，非法值或相互矛盾的明确声明不会静默降级。

这些值只进入本次 PRD 制作要求、规则交付清单和模型执行计划输入，不创建封面、字幕或视频，不把计划标成已完成，也不自动透传成服务端 worker 的后期参数。工作台仍须把真实声明与正式 CLI 的 `--cover-intro-seconds`、`--no-title-card`、`--subtitle-mode`、`--subtitle-persistent-text` 及实际 `cover`/`cover-intro`/`subtitle` 阶段逐项核对，并检查本次当前文件和加工回执。原生音频与其它未声明交付项保留原有口径。

**完整视频交付合同**：`variant.path`、独立封面 PNG 和软字幕轨都只是质量链中间证据。多风格作业的最终可发布件必须来自 `delivery-manifest.json#publish.recommended`，路径固定为交付根内 `variants/<id>/*.cover.mp4`，带视频 SHA-256、时长、封面 SHA-256 和 `completeVideo=true`。任何位于 `work/**`、需要调用方自行拼接或只有封面图的产物都不能标成完整成片。默认封面片头 0.6 秒且静音；项目显式覆盖时必须在收尾报告中写明实际秒数和总时长。

宿主仅把明确制作要求交给原有规则模块；叙事、台词和画面表达仍由原有模型生成。模型场景的 ID、顺序、时长及选角必须继承本次已审 G3，不允许超时后按比例改写以凑齐目标。PRD 携带人物档案/版本来源及场景合同，空 `portraitPath` 不等于已完成或未通过定妆照；G5 继续独立审核。模型失败、降级、结构错误、作用域关闭或原件变化均停止，不能用最小模板文档继续生产。

真实机审已经批准时，其非阻断建议完整留在宿主账本、门证明和项目归档，返回 vendor 时列为 `advisories`，不作为重新生成指令。拒绝时保留原始修改建议并停止；人类明确编辑继续按编辑指令处理。G4 批准后的 PRD 不能被未重审的新版本覆盖。

## 5.5 营销主题与需求分析保留事实用途限定

营销主题和 Requirement Discovery 的四类原有分析（受众、场景、风险与参考）使用宿主私有交接的本次 G1 完整证据、完整 Brief 和用途限定。权威上下文追加在最终模型输入的原故事之后；每次原有调用和重试均检查当前作用域与证据一致性。metadata 中自行声明的 authority、另一项目或另一轮 G1 均不能替代本次凭据，证据变化或作用域关闭时停止。

**事实可核实不等于获准在本片使用。**客户明确禁用的参数卖点、背书或比较结论，即使资料中存在，也不能升级为画面、台词或情绪刺激点。原始资料与事实值仍完整保留供审阅；缺少竞品证据时，只将固定的“竞品没讲的”标签改为待核实创意方向，不删除事实，也不凭此补出竞品判断。艺术参考仍按用途理解，不自动变成禁用清单。

本次真实 G2 已批准的原文、裁决及建议作为非阻断上下文传到后续需求分析。建议不是新的硬性要求，不驱动额外再生成；用户固定项及已接受 G1 的用途限制继续生效。G3 仍由原有评审独立决定，携带上下文不代表已通过评审。

动态类型缓存包含由过去输入生成的主题、描述、备注和受众，不能当作纯类型字典。当前营销权威作用域禁用未绑定本次输入的缓存，仅影响该次 resolver 视图，保留全局缓存与其他作业。静态已知类型沿用原路径；未知类型仍走既有动态解析，原先缓存命中时可能增加一次引擎调度，供应商自身重试按原机制执行。该策略不提高输出预算、不降低门槛，也不补写人工场景。

## 5.6 宿主结构化调用保留真实输出模板

宿主 `reasonStructured(prompt, schema, options)` 按原有 vendor 接口，把调用方完整原提示、仅输出合法 JSON 的要求和实际 `schema` 序列化文本一并送入同一次模型调用。提示中的示例镜号不能代替调用方模板中的本次真实镜号；完整字段模板也不能仅靠开启 JSON 模式来表达。调用方的模型路由、选项、输出预算和次数保持原有行为；结构不可序列化时明确失败，不提交缺少合同的模型请求。

模型返回的原始文本与解析对象继续原样交给现有消费者检查。宿主不重命名返回镜号、不填补字段、不重建提示词，也不把降级结果改为成功。PromptFusion 的真实镜号匹配、字段完整性检查及 Phase3 对降级融合的拒绝继续生效。接口修复与离线回归不等于本次 G6/G7 或影片已经通过，仍须保留实际运行回执。

## 5.7 G4 之后持续使用本次制作权威

本次营销运行在真实 G4 批准后，为后续剧本、场景、摄影、色彩、音频、融合、精炼和检查的每次原有宿主模型调度附上同一份完整来源：客户 Brief、明确交付规格、本次 G1 原件及全部限定、真实 G2 已审主题与裁决、G3 场景/选角合同，以及 G4 完整审核原文、原始裁决和已审 PRD。原提示、响应 schema、模型参数、超时与重试预算保留；模型原始响应仍交回原消费者。每次调用前后检查私有作用域、当前 G1、G2 和已审 G4，一致性失败即停止。未走这条私有权威路径的旧作业保留原流程。

客户 Brief 与 G1 的事实用途限制优先于通用模板和 G4 中的创作句子；G4 批准不会把新增设计目的、未知颜色、部件推测或修辞变成已经接受的商品事实。非阻断建议保留原层级，不触发额外生成。生成侧禁画面内文字也不取消客户要求的正式后期字幕。上下文传递并不保证模型内容正确，G6/G7 仍须真实评审。

制作蓝图的画幅配置和精炼器的技术模板来自本次明确规格；精炼器保留原有镜头创作约束分支。蓝图携带本次来源摘要，但不改真实场景、镜号、叙事或时长。原生阶段缓存只按场景生成指纹，镜头子缓存也没有完整权威输入，因此这条营销权威路径关闭两类原生缓存的读取、保存和清除，保留已有文件。失败后的新一轮制作可能重新调用原有阶段模型，不能将这称为免费恢复；正式出片 CLI 对供应商成功任务的恢复与复用不受此设置影响。

明确 `titleCard:false` 时，跳过额外 OpeningDesign 标题方案、审核前标题优化器及最终导出中的标题重选与默认补齐。保留真实 opening 首镜及其内容、时长、镜号与场景身份。生成侧 `title`、`subtitle` 及五个已退休标题专属项分别记录为 `not_applicable`，不写假标题、空占位文案或开场配乐；这里的 `subtitle` 是片头副标题，不是正式后期台词字幕。校验继续检查 25 个实际内容字段、核心音频及其他原生错误；显式 `dialogueFree:true` 或真实 dialogueBlocks 沿用既有台词例外。真实适用字段缺失停止，不调用旧 FieldGuard 默认内容修复。未明确关闭标题卡时保留旧入口行为。

服装消费使用本次已选人物的身份、档案来源与 active wardrobe 的唯一完整 detail；不从人物 JSON 序列化文本里按关键词截出服装，也不删除“无头盔”等约束中的词。镜头已有真实服装字段或服装段时保持原文交审；缺少该段且人物实际出现在提示中时才按完整档案注入。人物或服装来源冲突仍停止。

无标题卡的 G6 报告按当前实际 25 字段逐镜检查并展示完整原始 prompt，保留全部错误与警告；不按标签个数冒称字段完整，不截断全文、不扩写情绪、不增加“待片头优化器生成”。后续正式审核、最终字段检查与项目归档仍走原链。代码和离线回归本身不构成本次 G6/G7、供应商视频、后期或影片通过的凭据。

## 5.8 G4 规划、原始拒绝与正式 CLI 交接

本次营销权威路径在原有 PRD 规则模块之间统一质量阈值，逐项保留制作约束与原验收值中的较高要求；验收标准与降级触发使用同一份数值，不通过降低难度、只改审核文案或放宽门槛消除矛盾。原生提示词质量门读取这些阈值时，检查的是提示词、场景、镜头和灯光等文本字段综合分数；它不能证明实际图像、声音或成片品质。

完整文本证据先换算为 token，再与模型上下文统一核算。规范模型 ID 精确为 `deepseek-flash` 时，官方上下文为 1,048,576 tokens、最大输出为 393,216 tokens；每次 JSON 评审申请 16,384 output tokens，因此该次输入预算为 1,032,192 tokens。文本按 DeepSeek 官方近似比例换算：中文字符 0.6 token、英文/数字/空白字符 0.3 token、符号 1 token；最终精确用量以 API `usage` 回执为准。依据见 [DeepSeek 模型与价格](https://api-docs.deepseek.com/zh-cn/quick_start/pricing/)和 [Token 用量计算](https://api-docs.deepseek.com/zh-cn/quick_start/token_usage/)。未知名称和旧别名继续使用原 100,000 字符上限，调用失败仍为未验证。每份原文、SHA-256 绑定与调用后原件核对完整保留，不新增评审调用、不改评分、规则、30,000 字符上下文预算或图像预算；超限时停止，不截断来源后通过。

制作规格模型在既有合法响应字段内规划 G5：说明原始 PNG 的复用或生成意图、人物与版本来源、外观锚点、待核对的文件和不满足条件时的打回方式。G4 前的计划不需要虚构已出图的 `portraitPath`，也不授予 G5 通过。字幕持续起止、安全区与可读性、烧录和 sidecar 同步、原生声音保留与不加速口播，须在实际规划中写清后续核验办法；G4 附录展示已有连续性检查与模型计划原文，计划本身不等于执行结果。

同一次制作规格模型请求的计划末尾还重申本次明确交付声明、原 Brief 中的执行要求原文和本次选角来源锚点，帮助模型把具体要求落实到现有视觉、声音和一致性字段；不增加模型调用、重试或输出预算，不在响应后补写缺失计划。已知档案路径不能写成未知，尚未核验的 PNG 路径、字节和授权不能编造。G4 的计划附录原样展示本次 `scenePlan.shotMapping` 数组，原生 Markdown 的箭头摘要不能代替原始字符串枚举；原对象、字段校验和摘要继续保持一致。

自动商品事实红线保留原始判定与诊断，同时把本次 G1 的真实 claim/source 归因和客户用途限制交给制作约束。无法归因的资料不标成“官方口径”，资料中的部件或性能数字也不因此成为本片获准的卖点。完整 G1 底账继续保留供审阅；内部事实边界与本片允许展示、讲述的范围分别理解。

原生前期返回失败时，宿主保留原始拒绝、修改建议和失败终态。已准备的复用图片不表示 G5 已运行，成功路径的定妆照数量断言只在真实成功后执行，不能遮盖更早的 G4 或其他门拒绝；成功路径仍按当前文件、版本、项目和实际完成数核验复用。

真实成功的预生产从 vendor 顶层完整 `result.shots` 保存当前轮次的原始镜头，不从阶段摘要重建 prompt 或 fields。普通无片型作业也归档 `attempt-N.shotlist.json`，通过输出中的 `cliShotlistRef` 与 `cliShotlistSha256` 引用；有片型作业继续保留原有 `shotlistRef`、审计报告与渲染硬闸。CLI 草稿保留 `draft:true`，不补造镜号、时长、台词、必备标签或人物出镜范围，不把草稿标成已获供应商渲染资格。

工作台先用 `growth.video.production.shots` 读取当前已核实服务来源，再按当前档案输出中的实际 CLI 或片型片单引用读取原件并核对 SHA-256。方舟制片交给正式 `full-chain-film.mts`，北京 HappyWan 的场景档案按 §5.0.1 核验并走服务端提交。该只读查询给出的缩减镜头列表不能代替包含完整元数据的片单。逐镜人物和场景参考、用途授权、来源、当前生成参数和渲染前检查仍须成立。没有真实当前产物或只有失败轮次时停止，不能从日志摘要或工作台自行拼卡继续付费。

## 5.9 当前冻结镜头的完整字段、角色边界与事件见证

在私有营销权威作用域内，真实 G4 已批准、静默且镜号和时长均对应当前冻结合同的镜头，原生 25 个创作字段以完整文本进入后续检查。原生逐字段字数仍指导模型写作；规则修复、模型字段修复、句尾闭合和展示提示词的加权压缩，不再以截去尾句的方式兑现这些预算。最终编译后的完整提示词仍受当前模型的总长度限制；超限继续走既有一次有限修复及完整复验，不能通过提高上限或静默截断过关。没有匹配的当前作用域、未冻结、含语音或镜头身份不符时，保留原生路径。

原生字段修复只采用该批真实解析响应及实际写入动作。已请求字段的 snake_case 与 camelCase 别名按同一字段理解；采用后的值同步到当前顶层和已有嵌套副本，后续批次、展示与编译读取同一版本。未知或未请求字段、冲突别名、异步源内容变化，以及无法由实际动作证明的更新均停止；没有动作不补造修复。历史运行未保留的完整模型响应不能从日志前缀恢复出来。

唯一命名主角不等于整个画面只能有一人。当前已审赛车动作明确需要正常行驶的对手摩托车时，Fusion 和 FieldQuality 中宿主拥有的身份模板区分命名主角与必要的全盔匿名成年对手骑手，保留禁止主角分身与既有定妆引用。源 Brief、G3 与 G4 原件不改写；上游原文仍完整提供给模型。明确批准无人驾驶对手车、没有相应动作或不在当前镜头的路径，不应用这一解释。

G6 在原有五项语义评审之外，从同一当前冻结计划与同版字段生成有限事件见证：已识别身体动作的起点对应时间轴；每辆已审对手车分别对应后方、并排、主车整车越过及领先保持，已审冲线在其后；运镜的覆盖或起点窗口对应同一主角事件。另一名骑手的动作不能代替主角动作，第一辆已超车辆保持在后也不等于再超一次。见证记录原始字段位置及摘要，不是手写镜头内容；未知动词和未支持的表达继续交原有评审，不声称覆盖任意自然语言。

这些诊断在既有唯一修复前合并。修复不能删除原动作、挪用另一辆车的完成状态或更换已审来源来消除诊断；提交前重放原见证，随后完整编译并复验。仅有宿主已定位的角色约束错误时，允许同一字段对应的技术文本随修复同步；供应商、时长、画幅、声音、引用等其他请求通道继续保持原值。此机制不增加模型轮次、不自动批准 G7/G8，也不证明真实成片已经满足动作或艺术要求。

### 5.10 叙事片酷炫运镜 v2（≥30% 硬约束）

在叙事片 `metadata.brief.motion` 中显式写 `{"version":2,"genre":"travel","intensity":"bold"}` 后，G6 送审前会从 edit-test 自带的 31 条高级运镜库自动选型，并把完整运镜时间轴写回八个 prompt 字段后重新组装提示词。全片必须有 `max(1, ceil(镜头数×30%))` 个 cool 运镜镜头（A4–A7、B1–B16、D1–D7；A1–A3/A8 不计），不足时以 `MOTION_COOL_QUOTA` 拒绝，G6/G7 都会复核。没有 `motion` 的旧 Brief 不受影响。本模块的具体字段、回执和边界见 [叙事片酷炫运镜 v2](narrative-motion-v2.md)；它保证规划和 G6/G7 字段文本，不代替对实际成片相机轨迹的测量。

## 6. 从用户指令到交付的耗时怎么记录

下面的「30 秒、6 镜、五交付版本」仅是本次历史样本的计时条件，不是生产默认参数或通用交付数量，也不参与拆镜决策。新作业按管线实际镜头数、逐镜时长、生成类型和所需版本重新估时；17–30 分钟及 25 分钟不作为全局超时或验收闸。

本指南不提供新的正常全程实测值。代码与本地受控媒体回归、包含修复等待的真实试跑，均不能视为一次正常无故障成片计时。不能拿“缓存后期重跑几秒”“历史试跑含修复等待”或跨仓成功样本当作本仓正常 SLA；实际付费调用与成功产物须按对应作业回执另报。

**跨仓规划参考（D 级估算，2026-10-07）：**已成功的 Growthtest 30 秒、六镜、五交付版本样本，可作为相近任务的排期参考。角色、商品、授权素材和本机依赖齐全，单轮通过、无欠费/人审等待/返修时，从完整指令到前期提示词、渲染、后期、QA 和本地打包建议预留 **17–30 分钟，排期约 25 分钟**。这不是 Growth 的速度实测，也不表示 Growth 已接入该样本的标准后期或原生音频机制。

| 环节 | 规划时间，D 级 | 前提与口径 |
|---|---:|---|
| 需求与资料读取、系统前期和提示词 | 2–5 分钟 | 人物、商品与授权资料已齐；未单独测量正常模型前期延迟 |
| 六镜按现有顺序提交到供应商成功 | 8–10 分钟 | 首镜通过，剩余镜头单轮生成，无付费重试 |
| 取片与本地技术检查 | 0.5–2 分钟 | 正常网络，单列下载与探针开销 |
| 母版、软字幕版、三个风格版后期 | 5–8 分钟 | 对应 Growthtest 成功样本；本仓实际支持范围仍以第 5 节为准 |
| 本地 QA、交付清单与打包 | 1–3 分钟 | 不含社交平台外发、人工响应或完整研发验收 |

上述分段算术为 16.5–28 分钟，取整并留余量为 17–30 分钟。已有合格素材只做后期的跨仓规划参考是 **6–12 分钟（D）**。样本可复算事实（B）：六个供应商任务的 `created→succeeded updated` 各为 66–82 秒，六项相加 435 秒；仅两任务实际重叠，活动区间并集为 391 秒。最终后期记录 31 步累计 `ms=285697`，即 4 分 45.697 秒，但缺独立流程起止墙钟。这些组成部分来自不同轮次，既不是正常端到端实测，也不能把最早到最晚的修复空档算成正常渲染时长。

记录四个时点：用户原话与必需素材冻结完成；系统提示词/正式前期就绪；供应商渲染取得实际文件；官方后期及交付核验完成。首次总耗时是最后一个时点减去第一个；前期、渲染、后期各段分别计算。人审/用户补资料/欠费等待单列；缓存命中、已有素材补跑和返修样本分别标明。

`growth.video.production.status` 返回账本 `firstAt`、`lastAt`、各阶段计数与失败项；详细阶段记录在 `<workDir>/logs/<projectId>/stages.jsonl`，其中 `at`、`ms`、`cached`、`invoked` 说明实际执行与复用。端到端缺某一时点时就写“未测/缺证据”，不从超时阈值或影片秒数推算正常时间。

交付汇报至少包含：原需求固定项是否满足；正式母版/字幕/封面/变体/清单路径；阶段和摘要核验结果；真实生成次数与复用；各段实际耗时及等待时间；仍缺什么。实际加工与来源尚未核实的产物标候选；完成需真实请求阶段、清单/字节/来源与授权证据。不能把原片品质未经评审当成技术未完成，也不以单纯“文件存在”替代加工成功。

## 7. 功能优先级与不做范围

| 优先级 | 固化的具体行为 | 对用户的作用 |
|---|---|---|
| P0，本次已内置 | 固定指南与 doctor、原生六个 workflow 工具 `plan/start/status/continue/repair_plan/repair`、完整原话与 Brief、文字与媒体分别授权、当前媒体质检及封面凭据核验 | 能在对话中按正式流程启动、恢复和接续，保留用户固定项与失败事实，不把后台受理或草稿说成成片 |
| P1，本次已内置 | Codex/Qoder/通用 stdio 配置生成与显式安全安装；根 AGENTS、AGENTS.repo 和 runbook 引导先读；异步 job、稳定幂等键、同 job 回读与未知状态防重；原有只读指南载荷继续保留 | 新工作台能核对实际产品、目录和认证，保留现有设置与秘密边界，超时或重启后不会因丢失等待而重复付费 |
| P2，后续独立任务 | 增加本仓从指令到交付的完整正常耗时实测；新增生产机制后更新能力边界 | 用本仓证据给排期，不误用缓存重跑或跨仓成绩 |

旧版新增本仓原生视频流程的 CLI/MCP 接入，不移植 Growthtest 的专用合同文件，不升级模型或供应商，也不改镜头规划、模型路由、预算或重试政策。指南读取、doctor 和本地 plan 不启动付费生成；执行工具仍走原生入口及本次实际授权，不自动社交平台外发。接入层的离线验证不构成真实生产或指定影片成功回执；真实模型、供应商、当前资格与媒体交付须按本次运行另验。高完成度/时长策略属于后续独立阶段，本版不提前扩展；隔离副本的同步边界保持有效。

## 8. 维护和回归

只读指南能力的测试命令：

```bash
node --test scripts/agent-capabilities.test.mjs scripts/video-capabilities.test.mjs scripts/pack-workspace-modules.test.mjs
node scripts/workloom-agent.mjs list
node scripts/workloom-agent.mjs invoke growth.video.workbench.guide
pnpm capabilities
pnpm capabilities:check
git diff --check
```

修改本仓生产入口或新增标准后期/音频契约时，更新本指南的能力边界与版本，并重新核对 CLI/MCP 返回正文、目录发现、路径与 SHA-256。受控共享文档和其它仓库的生产机制不在本指南修改范围内。

## AI 生成普通全链的默认单母版（2026-10-18）

普通 `full-chain-film.mts` 默认只交付一支母版：保留渲染素材的创作色彩，`color` 阶段记为 `preserve`；字幕默认烧录，封面默认烧进片头，BGM 默认混入。弹幕只有显式提供条目或传 `--auto-danmaku` 时执行。`deliver` 不进入缺省阶段，因此不会隐式生成调色变体或多版本。

需要多风格版本时，调用方必须在 `--stages` 中显式加入 `deliver`：

| 顺序 / ID | 实际处理 | 用途 |
|---|---|---|
| 1 / `original` | 从未做创作调色的共同源直接复制，调色次数为 0；后续按请求封装声音和字幕 | 保留渲染时已经形成的颜色 |
| 2 / `warm-story` | `warm-film`，`intensity=0.3`，关闭自动调整，不叠第二层暖 LUT | 收敛后的轻暖调 |
| 3 / `content-auto` | 依据分镜声明的题材、光线、人物等属性及镜头时长选择一个克制的全片配方 | 给出可以复核依据的内容调色版本 |

这三个显式变体分别从同一份未调色、未混配乐的共同源派生；不从暖调母版继续叠加滤镜。`content-auto` 在商品颜色准确性、夜景、人像、美食、风光、运动及混合题材之间选择，并在 `colorDecision` 留下属性、时长权重、原因和局限；缺属性时保守处理并明确未判定。它没有像素分析、实体分割或艺术评分，也不保证每个镜头的观感都是最优。

显式母版调色需同时设置 `--color-mode grade` 与 `--color-profile` / `--color-intensity`；保留原有显式 `best` 请求。母版的选择不会改变三个变体的共同源。默认不沿用旧的已调色缓存；策略、参数和源摘要均参与恢复核验。显式 `--variants` 仍支持旧 ID `cool-tech,warm-film,punchy-social`，未知或重复 ID 明确失败。

交付清单记录 `colorPolicy`、共同源 SHA-256、每个版本的 profile / LUT / intensity 和自动方案依据；技术验收追踪实际加工链，原色版须为 0 次调色，其它两版各 1 次，且输入绑定共同源。渲染片段及旧账本保持只读。

素材剪辑 `edit-post.mts` / package 的既有首推 `warm-story` 仍采用同一套 D 配方。Growthtest 中显式 `--standard-post` 的版本清单与一句话导演的独立作品合同继续服从各自已提交设置；本节描述普通生成全链，多版本只按显式请求执行，不把不同入口的交付数量混为一谈。

## 所有 AI 工作台共用的交付技术检查（2026-10-14）

当前正式 package/reedit 与本仓已接通的生成后期出口，在实际加工后检查当前媒体与真实加工链。七环节为 cover / bgm / subtitles / danmaku / transitions / color / resolution；明确未请求的环节记录 not_applicable 和具体理由。硬切也是剪辑选择。默认按源片实测显示宽高保持原生画布，旋转先解释；明确降采样或换画幅须有对应策略。

后期质检员 `post-quality-inspector` 使用 `postread.quality`（`delivery_dir` 为当前后期包）；也可使用 `node bundles/ai-video/connectors/post-bridge/cli.mjs quality --delivery-dir <目录>`。外部工作台统一调用 `growth.video.post.quality`：输入 `projectId`、产物根内相对 `outDir`、`kind=auto|post|generation`；CLI `node scripts/workloom-agent.mjs invoke growth.video.post.quality --input-file quality-input.json`，MCP 工具为 `workloom_growth_video_post_quality`。对生成 HD 的 `outDir` 或 UHD 的 `outDir/uhd` 自动读取不可变 release 的 `current.json`；返回 `complete=true` 只表示本次当前文件技术验收，`artisticQuality=unverified`。

`growth.video.delivery.inspect` 保留字节清单检查，不能单独证明完整后期。实际解码、原生画布、请求层或凭证失败须本地返修；删除文件、改字节、传 skip_verify 或旧 passed 均不能代替检查。音频默认 report 记录实际响度/真峰值，明确 block 合同按其目标阻断。主机本地加工凭证不是防任意文件系统写权限攻击的加密签章。

快剪先声明实际源区间、保护台词/动作和快段、hold/breath，再按 1x 截取；不加速口播凑节奏。impact/whoosh 按声明做本地声音加工，BPM 标签不等于实测节拍。新生成的电影摄影契约先冻结目的、景别、空间层次、光线、动作、动机机位、艺术与声音连续性；已成功素材不因新字段重复付费。详见 [节奏与电影摄影](video-rhythm-cinematic.md)、[实体调色](ai-video-entity-color.md)、[后期质检技能](../bundles/ai-video/skills/post-quality-inspection/SKILL.md)。

## 按需首尾快切（2026-10-15）

本仓 Edit 新增 `pnpm edit:rhythm`：理解→故事目的→正文/落版草稿→自动选首尾或单端快切/自然→字幕→正式后期。具体调用与输入见 [首尾节奏导演](video-edit-rhythm-director.md)；`edit:auto --story story.json --analysis understood.json` 接入同一实现，并在正文排片前预留候选与时长。只有 probe、没有可靠语义事实时保留自然节奏并给理由。

不用在每次调用时手工安排每个短镜；理解岗给真实安全范围，故事岗给首尾目的与时长带，编译器挑选未占用区间并保护完整台词、动作和末镜。旧 `pacing.profile=fast_cut` 不是强制首尾执行请求。节奏编译在字幕前完成；后期不能换掉已测音乐或改时钟后继续使用旧字幕和回执。

最终 `rhythm-direction-inspection.json` 核对当前源/裁片、逐刀执行、母版对应帧、各交付视频、字幕时钟及可选音乐瞬态。打包/发布重读当前证据，不接受旧 passed。无 BGM 仍可动作快切。该能力不新增付费模型调用，素材语义准确率和艺术效果不由技术通过代签；生成式前期管线不在本次改动范围内。
