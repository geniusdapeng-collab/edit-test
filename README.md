# Edit Test · 逐镜精控试验版

这是独立的公开复验仓库。可先用五项简卡描述镜头，再逐项指定运镜、焦点、人物、动作、声音和切点。普通镜保留 25 项，独立片头支持 30 项。保存草稿不会启动制作。

**[复验指南](docs/edit-test.md) · [山羊咬叶示例](docs/examples/edit-control-plan.json) · [工作台](docs/edit-test-workbench.md) · [离线配对](docs/edit-test-compare.md) · [验片](docs/edit-test-downstream.md)**

以下是继承的 WorkLoom Edit 功能和部署说明。请为试验版使用独立数据库、档案和配置。不要将历史部署或发布指令用于正式项目。

## WorkLoom Edit · AI 视频制作系统

**把一个视频想法、一批已有镜头、一段真人口播或一份解说稿做成可交付的成片。** Edit 面向内容创作者、品牌视频团队和制片人员，覆盖 AI 视频生成、已有素材剪辑、口播制作和后期交付。你可以从现有素材所在的阶段开工，在同一个项目里保留制作要求、素材来源、成片和返修记录。

[选择制作方式](#选择制作方式) · [成片和交付](#成片和交付) · [本地体验](#快速开始) · [Agent 接入](docs/AGENT-CLIENTS.md) · [开发指引](AGENTS.md)

## 选择制作方式

| 你手上有什么 | Edit 怎样做 | 从哪里开始 |
| --- | --- | --- |
| **一个创意、商品资料或故事 Brief** | **生成 AI 视频。** 根据用途进入营销片或叙事片流程，把 Brief 转成脚本、分镜和逐镜制作要求。提交已审核镜头进行生成，再合成、后期和技术质检。 | PC 的[生成工作室](#快速开始)或[Agent 视频工作台](docs/ai-video-workbench-guide.md)。 |
| **实拍、历史片段或已生成的视频素材** | **剪辑成片。** 按真实解码时间码分析素材和高光，把选段、节奏和字幕编成帧级时间轴。通过时间轴校验后，本地合成，按项目要求做调色、转场、配乐、封面和多版本交付。 | [素材剪辑生产线](#素材剪辑与真人口播精剪) · [剪辑工作手册](bundles/video-edit/README.md)。 |
| **一段拍好的真人口播** | **口播精剪。** 对齐逐字稿，识别卡壳、死停和重复，保留有表达价值的停顿、笑声和自我纠正。句级留删回到帧级时间轴，字幕从原话生成，成片沿用剪辑后期。 | [口播精剪管线](docs/talking-head-pipeline.md) · [口播流程配置](bundles/video-edit/pipelines/edit-talk.yml)。 |
| **一份解说稿，需要配音和图文动效** | **制作口播解说片。** 根据稿件制作分镜，配音并对齐字级时间，把文字和图形装进可渲染场景。渲染后核对成片文件与导出规格，再登记入库。 | [口播解说片](docs/talkcraft-explainer.md) · [白板视频工位](docs/whiteboard-engine.md)。 |

例如，产品团队可以从商品资料做一条新品短片。拍摄团队可以把散在多个文件里的实拍镜头重组成有节奏的故事。知识创作者可以把一段长口播剪成紧凑短片，或从一份稿件制作带图文动效的配音解说。

## 成片和交付

- **AI 生成的普通全链**默认交付一条通过技术检查的母版，保留节目原声，默认制作烧录字幕、封面片头与配乐。换声、配音、多风格和弹幕按本次具体要求选择。已有成功生成的镜头核对来源和文件后可以继续做后期。 [正式生成与续跑](docs/ai-video-workbench-guide.md)
- **营销片前期中断**时，先用[原工作单查断点](docs/service-film.md#在原轮次定位失败步骤)。单人实名出镜的 HappyWan 项目在制作规格已签收、定妆照尚未验收且提示词尚未送审时，可核验原授权后接着准备镜头。无人片若在终审通过后遇到旧版报告标题读取错误，服务核实原结果后可复用已审镜头，重做终审核验与交接。两种路径都沿用原轮次和费用记录。
- **素材剪辑和口播精剪**可使用同一份通过校验的时间轴派生干净母版、字幕版和发布版。完整 1080P 剪辑预设可包含调色、配乐、字幕、封面和弹幕。具体风格、4K 以及交付清单见下方剪辑章节。 [交付与返修](docs/video-delivery-and-revision.md)
- **脚本口播解说**可交付 MP4 和质检报告，服务端还可将成片写入媒资库。TalkCraft 引擎有单独的许可与安装要求。 [口播解说片部署与验收](docs/talkcraft-explainer.md)
- **工作台**可以查看脚本、生成作业、交付版本和媒资，具体入口由启用的行业能力和当前权限决定。真实生成需要配置媒体引擎与账号，并满足本次素材授权和预算。 [当前视频页面路由](apps/web/src/extensions/ai-video/routes.tsx)

## 制作流程

```mermaid
flowchart LR
  Brief["创意、商品资料或故事"] --> Studio["Studio：脚本、分镜与审核"]
  Studio --> Film["Film：逐镜生成或接续已有镜头"]
  Footage["实拍或已有视频"] --> Edit["素材分析、选段与帧级时间轴"]
  Talking["已拍真人口播"] --> Transcript["逐字对齐、句级留删与字幕"]
  Transcript --> Edit
  Script["解说稿"] --> Explainer["分镜、配音、字级对齐与图文渲染"]
  Film --> Post["按制作方式合成与后期"]
  Edit --> Post
  Explainer --> QA["技术质检与交付"]
  Post --> QA
  QA --> Output["成片、相关附件和交付记录"]
```

AI 生成可从 PC / Agent 提交 Brief，经 Studio 保存前期结果后进入正式 Film 生产。素材剪辑和真人口播精剪从剪辑 CLI 进入可校验时间轴。口播解说有独立的服务与命令行入口。 [生成路由](apps/server/src/video/router.ts) · [正式 Film 执行器](scripts/tools/full-chain-film.mts) · [剪辑引擎](packages/video-studio/src/edit/) · [解说服务](apps/server/src/video/explainer/)

## 素材剪辑与真人口播精剪

这条生产线接收实拍或已有 AI 镜头。模型可辅助理解素材和组织叙事，剪辑引擎按已校验的帧级时间轴本地执行合成和后期，保留每一步的产物与回执。以下参数和默认交付节奏适用于素材剪辑与真人口播精剪。

| 环节 | 入口 | 产出与纪律 |
|---|---|---|
| 素材信号 | `pnpm edit:probe` | 抽帧/规格/切点/转写等信号落 `outputs/edit/analysis/`；模型自报的时间码不作数，以本地解码为准 |
| 剪辑创作 | 创作宪章 19 步（[creation-doctrine](docs/video-edit-creation-doctrine.md)） | 命题卡 → 七主题 → 模板 → 大纲 → 剧本 → 剪辑脚本 → 字幕版；**字幕即剪辑**（≥2s/字数带/无标点/结尾固定块） |
| 时间轴校验 | `pnpm edit:verify` | 时长/画幅/安全区/节气口硬校验通过，才允许进入正式后期 |
| 正式后期 | `pnpm edit:post` | 逐段裁切 → **按项目选择分段调色**（如家里暖 / 城市冷，片段级一次成型，共享调色和变体色彩按配方处理）→ **逐切转场**（`--transitions hard/declared/auto`，46+ 种 xfade 目录、真硬切、逐刀回执机检）→ 母版 + 风格变体 ×（干净 / 软字幕 / 烧字）；**有字幕默认产出烧字形态**（`--no-burn-subtitles` 退回纯软字幕轨，2026-10-12 口径）；**默认仍全片硬切** |
| 封面链路 | `pnpm edit:cover` | 封面设计师链路：平台规格（`cover-platforms.ts` 唯一事实源）+ cover-kb + 账号视觉锤 → 三风格设计稿 → **Compositor 或 FFmpeg 出图（按执行环境选择，保留渲染器回执）** → 机检（画幅/标题带 PSNR/人物位/安全区）→ **烧封片头默认 0.6s，封面段静音：BGM 只在正片起播一次**（`--burn-intro 0` 可关闭）→ **完整视频提升到 `variants/<id>/*.cover.mp4`**，写入推荐发布件 |
| 弹幕轨 | `pnpm edit:danmaku` | 复用字幕工位的弹幕能力：滚动/顶部/底部混合、2–4 分道、密度体检、回执含产物 sha256；默认**完整保留**传入条目、不隐式删减 |
| 配乐选曲 | `pnpm edit:post --bgm agent` | 配乐选曲器在**本地打标大库**按变体风格匹配并复检可商用许可，`trackId` 钉进变体配方；**本地大库优先、随仓 50 首兜底**（回执 `bgm-agent-receipt.json`） |
| 交付包 | `outputs/edit/delivery-<版本>/` | 母版 + 变体×三形态 + 封面 + 烧封 + 弹幕 + 全部回执：`delivery-manifest.json`、`covers/cover-plan.json`、`bgm-agent-receipt.json`、`segment-color-plan.json`、`danmaku/danmaku-receipt.json` |
| **交付节奏（1080P 先行 + 分批）** | `pnpm edit:delivery-plan` → `pnpm edit:fastlane` → `pnpm edit:post` | 先按素材、时长和版本数估算，再用同一份帧级时间轴制作 1080P 交付件。完整模式默认生成三种风格并带封面，弹幕在传入条目后烧录，4K 按确认范围另行制作 |
| **口播精剪（AI 口播管线）** | `pnpm edit:talk-asr` → `edit:talk-emotion` → `edit:talk-cut` → `edit:talk-annotate` | 口播专属前置链路：**词级 ASR 逐字稿**（语气词/停顿/卡壳/口误自纠全量标记，精度如实标注）+ **情绪与活人感**（句级情绪曲线、三类峰值、笑声/叹气/自纠信号）；逐句留删决策带**人味台账**（语气词保留率 ≥0.20、停顿保留率 ≥0.15，跌破必须人审放行）；同机位跳切用推近遮盖；产出 `talk-cut-list.json` / `talk.timeline.json` / `talk.captions.json` / `talk.srt` / `talk-qc.json`；点睛层出知识点弹幕/贴纸/章节 |

### 交付节奏：默认 1080P 完整版；4K 交付后先确认（2026-10-17 产品所有者口径·第二版）

用户等待成片的时间本身就是产品体验。**默认第一条交付 = 1080P 完整版全链路**（不是残缺预览）：
变体调色、配乐、字幕、封面设计与烧封、交付清单按完整模式处理。转场与首尾快切依据时间轴，弹幕在提供条目后烧录，共享分段调色用 `--segment-color` 开启。
**对外只交最终成片**：默认按 3 个风格版本（暖心版 / 标准版 / 欢快版）各交一条，字幕、封面和本次要求的弹幕随成片交付；
干净母版、软字幕轨、无字幕版、封面 PNG、字幕文件、清单等过程产物留在交付目录内部，用户不主动问就不展示。
极速预览（轻链路，无调色/封面/弹幕）只作为可选；**素材是 4K 时，1080P 交付后主动问用户是否需要 4K**，不自动开跑。

```bash
# ① 开工先把预期讲清楚（纯估算，不启动渲染）
pnpm edit:delivery-plan -- --timeline work/edit/<film>/compiled.timeline.json \
  --variants warm-story,clean-tech --analysis work/edit/<film>/understand/<任意一条>.understood.json \
  --out work/edit/<film>/delivery-plan.json

# ② 默认第一条交付：1080P 完整版（全链路，含封面烧封与弹幕）
pnpm edit:fastlane -- --mode full --timeline work/edit/<film>/compiled.timeline.json \
  --subtitle work/edit/<film>/film.zh.srt --out-dir work/edit/<film>/fastlane \
  --variants warm-story,clean-tech,bold-promo --danmaku work/edit/<film>/danmaku.json \
  --analysis work/edit/<film>/understand/<每一条>.understood.json \
  --bgm-pack "<本地曲库>" --title "<片名>" --cover-title "<封面主标题>" --hook "<封面副标题>" \
  --platform 哔哩哔哩
# → work/edit/<film>/fastlane/最终成片/：片名-<风格>-1080P.mp4 × 3（只交这 3 条）

# ③ 可选极速预览（几分钟量级，只在用户明确要"先看一眼"时用）
pnpm edit:fastlane -- --mode light --timeline work/edit/<film>/compiled.timeline.json \
  --subtitle work/edit/<film>/film.zh.srt --bgm "<本地曲库>/<曲目>.mp3" \
  --out-dir work/edit/<film>/fastlane-preview --name "<片名>-极速预览"

# ④ 4K（仅当素材是 4K 且用户确认要 4K 时）
pnpm edit:post -- --timeline work/edit/<film>/compiled.timeline.json --out-dir outputs/edit/delivery-<版本>-4k \
  --variants warm-story,clean-tech --subtitle work/edit/<film>/film.zh.srt --segment-color \
  --bgm agent --danmaku work/edit/<film>/danmaku.json --platform 哔哩哔哩
pnpm edit:cover -- --input outputs/edit/delivery-<版本>-4k/master/master-clean.mp4 \
  --out-dir outputs/edit/delivery-<版本>-4k --timeline work/edit/<film>/compiled.timeline.json \
  --variants warm-story,clean-tech --platform 哔哩哔哩 --title "<封面主标题>" --hook "<封面副标题>" --burn-intro 0.6
```

开工时给用户的话术模板（`edit:delivery-plan` 会按实际时长/变体数/本机配置生成）：

> 默认先用约 **X 分钟**给你 **1080P 完整版**（调色+BGM+字幕+转场+快切+封面烧封+弹幕+交付清单）。
> 素材是 4K：1080P 交付后我先问你，需要的话再出 4K（约 **Y 分钟**），不会自动开跑。
> 本机是 **<chip> <cores> 核 / <内存>GB**，完整版受配置影响明显：升级到 Pro 级（12+ 核/32GB）约省 45%，Max 级（14–16 核/36GB+）约省 60%。

估算系数来自本机真实素材实测（`packages/video-studio/src/edit/delivery-plan.ts#BASELINE_RATES`，2026-10-17
Apple M3 / 8 核 / 8GB：轻链路 124s 成片 2:12+1:11+0:44；4K 双变体后期约 175 分钟），
不是 SLA；素材量、成片时长、变体数、分辨率与机器配置共同决定时长，**不做静默降分辨率、减变体或跳过封面/弹幕**。

**快切镜头数口径（2026-10-17）**：首尾快切默认 **4–6 刀**（0.5s/刀、帧对齐），超过 6 刀容易"绕晕"；
契约允许 2–12 刀，但产品默认按 4–6 出片，超出需用户明确要求。

**AI 口播精剪管线（2026-10-11 新增 · 产品口径：追求完美会摧毁信任）**：口播（怼脸随手拍、想到哪儿说到哪儿）与通用剪辑的主要矛盾不同——不是"从多素材里选故事"，而是**同一条长镜头内的逐句留删**。本管线把两根主轴做重：① **ASR 逐字稿是唯一事实源**（字幕/决策/弹幕全部逐字取自它，禁止润色改写）；② **情绪与活人感**决定选段与后期（删死停/卡壳/无信息重复，留换气/笑声/自问自答/口误自纠）。设计与行业调研（含 WhisperX 词级时间戳证据、auto-editor 的 `--margin` 留边距实践）见 [`docs/talking-head-pipeline.md`](docs/talking-head-pipeline.md)；行业包入口 [`bundles/video-edit/pipelines/edit-talk.yml`](bundles/video-edit/pipelines/edit-talk.yml)（4 个新岗位 + 4 个新技能 + 8 条口播围栏 G-TK1–G-TK8 + 3 份新契约）。成片后期与通用剪辑**完全共用**（轻度 BGM 让位人声、调色保留皮肤质感、逐字字幕、封面、多形态交付）。

**字号规则（2026-10-11 定型，客户反馈“字幕/弹幕偏小”后回归修复）**：字号 = 短边 × 场景基准比（字幕 0.064 / 弹幕 0.054）× 分辨率档（720p×1.08 / 1080p×1.00 / 1440p×0.98 / 2160p×0.96）× 朝向（竖屏×1.05）× 粗细修正 × 平台倍率，再按 `minPx / maxRatio` 夹取。规则表与断言在 [`font_db.json#size_policy.resolution_rules`](bundles/ai-video/library/font-catalog/font_db.json)；1080p 横屏实测字幕 ≈71px、弹幕 ≈59px。

**变体系统**：`warm-story` / `clean-tech` / `bold-promo` / `segmented-story`（分段调色版：调色已在片段级完成，变体层 `color=null` 不再叠加统一 LUT）；每条变体出「干净 / 软字幕 / 烧字」三形态并各自烧封封面片头。转场同为风格轴：同一份剪辑脚本在 `--transitions auto` 下，四路各按 `intentMap` 渲染不同转场（暖调 fadeslow / 科技 fade+wipe / 促销 dissolve+hlslice），口径见 [剪辑转场](docs/video-edit-transitions.md)。配方与覆盖机制见 [`bundles/ai-video/library/style-variants/`](bundles/ai-video/library/style-variants/)。

**交付形态与分享口径（2026-10-12 客户实测后定稿）**：给他人观看/上传平台的成片应当**自带字幕**——
macOS 的 Quick Look/QuickTime 默认不会自动打开软字幕轨（AVFoundation 自动选择实测为「无」），
把「软字幕轨」文件发出去，对方看到的成片"没有字幕"。因此：① `edit:post` 有字幕时**默认烧字**；
② **推荐发布件＝「烧字 + 封面烧封」**（`variants/<id>/<id>.burned.cover.mp4`），字幕与封面都已烧录进画面，
任何播放器/预览器直接可见，`delivery-manifest.json#publish` 与 `covers/cover-report.json#publish` 都会标注；
③ 「软字幕轨」形态保留给剪辑与平台字幕轨场景，不作为分享件。

**历史内部交付样例**：山东归家短片 1920×1080/59.8s，4 变体 × 3 形态 + 封面×4 + 烧封 12 个文件 + 弹幕轨 14 条；`delivery-manifest.json` 11 项检查全过，硬切边界亮度 126–131（叠化对照 26–35），封面走 Compositor 工位带回执。转场回执（2026-10-11 新增）实测：legacy 黑场过渡窗口内 3 个黑帧 / 邻域 0 个，新逐切 xfade 路径 0 个黑帧，机检写进 `transitions/transition-receipt.json`。样例产物默认落在工作区 `outputs/edit/`（不入库）。

## 给首次接手团队的阅读顺序

1. 制作团队先看「选择制作方式」和「成片和交付」，再按输入选择正式入口。工作台已实现的功能和所需环境在下方列出。
2. 技术团队先看“系统架构”“行业包组合”和“快速开始”，再沿源码入口追到实际执行器、数据库与回执。
3. 准备交付时，以真实环境的输入、产物、费用、失败恢复和外部回执验收；本页不提供未经实测的容量、延迟或经营收益承诺。

## 视频工作台与业务协作

| 使用者 | 具体场景 | 系统中的工作方式 | 当前边界 |
|---|---|---|---|
| 内容策划与视频制作人员 | 把产品资料做成短片，管理脚本、渲染、返修与交付 | 在视频工位创建制作作业，分阶段推进预生产、渲染和后期，保留素材与成片记录 | 模型、媒体引擎、供应商账户与后期环境需要配置；公开发布另走授权链 |
| 企业负责人、项目负责人 | 看清任务交给谁、交付什么、哪里待决定 | 工作台、任务线程、协作契约与组合看板组织交接和状态 | 看板和事件存在不等于营收归因已接通；演示订单不能当实际收入 |
| 增长策略与渠道运营人员 | 同一选题用于社媒内容与 GEO，并积累可复用作业规范 | `geo-growth` 声明岗位、技能、围栏和管线，复用视频与视觉制作能力 | query 采集、能见度监测、线索评分和分发等专用工具仍需逐项接线与验收 |

Edit 的产品标识是 `workloom-ai-video-edit`，角色为 `industry`，默认工作区装配 `geo-growth`。它提供视频制作能力，同时保有工作台所需的共享组织、治理和媒资能力。GEO 与酒店属于工作区的组合资产，实际采集、监测、PMS、OTA 和支付以部署接入为准。 [产品清单](product.manifest.json) · [默认行业包](bundles/geo-growth/bundle.json)

## 工作台功能与运行依赖

下表的“有实现”指已能定位代码链路；“依赖外部”意味着还需要引擎、账户、数据源或驱动。“声明/SOP”描述预期作业方式，不能据此认定已经自动执行。

| 模块 | 当前实现与入口 | 使用前需要知道 |
|---|---|---|
| 通用问答与任务 | [runtime](packages/runtime/src/) 实现 Ask、Agent、Quest；Ask 读取工作区事实，Quest 规划步骤、检查围栏并调用工具 | 无模型时可回退规则答复。真实数据态下，缺执行器的声明工具返回 `connector-required` 与 `receipt.synced=false` |
| 岗位与协作 | PC `/agents` 查看岗位；`/portfolio` 聚合任务契约、交接和待决定事项。实现见 [协作服务](apps/server/src/service/collaboration.ts) | 组织与状态链路已存在；增长北极星等数据投影仍有待接字段 |
| 视频工位 | 自然语言任务派遣或制片 API 启动前期；`/ai-video/assets?tab=studio` 消费已有脚本进行生成。实现见 [视频路由](apps/server/src/video/router.ts) 与 [生产 worker](apps/server/src/video/studio-worker.ts) | 默认按阶段推进。预生产完成不等于渲染完成，后期另由工位生成交付包；内部部分关卡默认自动，具体业务门按策略处理 |
| 视频媒资与交付 | `/ai-video/media` 管理媒资，`/ai-video/assets?tab=delivery` 查看交付；另有商品档案、合集与成片历史。实现见 [媒资模块](apps/server/src/video/media/) | 支持媒体与制作记录管理；需要文件、数据库和对应作业产物，不能把空目录当作已交付成片 |
| 白板、口播解释片 | [白板服务](apps/server/src/video/whiteboard/)、[口播解释片服务](apps/server/src/video/explainer/) 与 CLI 工具 | 有专用制作链；需要 TTS、渲染与后期依赖。当前没有独立 React 可视编辑页 |
| GEO 与增长作业 | [主包岗位/技能/管线](bundles/geo-growth/) 声明双域情报、内容、能见度、线索与复盘流程 | 多项工具尚无专用执行实现；先把声明映射到执行器、数据源和真实回执 |
| 视觉制作桥 | [visual-bridge](bundles/geo-growth/connectors/visual-bridge/executor.ts) 提供白名单视觉动作、幂等标识与端点调用 | 桥接代码存在；真实工位端点、认证和供应商额度仍需配置与联调 |
| 平台发布 | [发布服务](apps/server/src/video/gen/publish.ts) 与 [浏览器适配层](packages/base/publish-rpa/) | 默认是 `dry-run` 演练。部分平台只有参考适配器，部分明确未接；不承诺六平台可直接自动发布 |
| 获客经营报表 | [acquisition-router](apps/server/src/trpc/acquisition-router.ts) 提供只读聚合 | 订单与收益的部分查询来自 `demo_orders`；真实交易、支付和收入归因需要另外接入 |
| 客户 H5 前台 | 对话、服务、工单、消息、我的；[服务网关](apps/server/src/service/) | 工单有持久化链路；当前通知存在 mock/pending 路径。增长包关闭身份绑定，不能当完整会员/订单系统 |
| 模型、账号与治理 | 模型路由、会话、角色权限、围栏、审批后端、事件账本和组织记忆 | 真实短信/微信账号通道未全部接入；模型目录存在不代表供应商就绪。费用累计、取消与失败恢复需按实际调用链验收 |

**当前 PC 通用审批、服务前台、成员管理、伙伴授权和个人账号管理入口已移除。** 底层 API 和业务专用关卡可以继续存在，但旧 `/approvals`、`/service` 等截图不再代表当前产品入口。具体路由与权限以 [App.tsx](apps/web/src/App.tsx)、[NavigationAccess.tsx](apps/web/src/shell/NavigationAccess.tsx) 和 [视频行业路由](apps/web/src/extensions/ai-video/routes.tsx) 为准。

## 系统架构与关键调用链

编辑端通过 PC 视频工作台、Agent 和 CLI 进入分阶段的制作流程。服务端把项目信息、授权、异步作业和交付事件存入 PostgreSQL。渲染与 FFmpeg 合成在配置的执行环境处理媒体文件，交付视图根据成片与对应回执展示结果。

```mermaid
flowchart TB
  PC[PC：apps/web] --> API[Hono 与 tRPC]
  Mobile[员工移动：apps/webb] --> API
  Customer[客户 H5：apps/webc] --> Gateway[C 端网关 /c]
  Desktop[Electron 桌面壳] --> PC
  API --> Access[会话、当前成员权限、工作区上下文]
  Access --> Runtime[Ask / Agent / Quest]
  Agent[Agent CLI / MCP] --> Studio[Studio / Film]
  Access --> Studio
  Access --> Explainer[脚本口播与白板服务]
  ExplainerCLI[解说 CLI] --> Explainer
  Explainer --> Station
  EditCLI[剪辑 CLI / 口播 CLI] --> Local[本地时间轴校验与后期]
  Bundle[行业 Bundle：岗位、技能、围栏、投影] --> Runtime
  Bundle --> Studio
  Runtime --> Fence[围栏与业务审批]
  Fence --> Executor[部署工具执行器]
  Studio --> Station[模型、媒体引擎与后期工位]
  Executor --> Station
  Runtime --> Ledger[WorkData 事件网关]
  Studio --> Ledger
  Ledger --> DB[(PostgreSQL + pgvector)]
  API --> DB
  Gateway --> DB
  Station --> Media[媒体文件与签名访问]
  Local --> Files[成片、字幕与交付回执]
```

| 研发关心的问题 | 从哪里追代码 | 关键边界 |
|---|---|---|
| 请求怎样进入系统 | [server/index.ts](apps/server/src/index.ts)、[tRPC context](apps/server/src/trpc/context.ts) | JWT 会话与当前成员/租户权限共同决定访问；数据库 scope 与 RLS 仍需沿调用链检查 |
| 自然语言怎样变成动作 | [intent.ts](packages/runtime/src/intent.ts) → [assembly.ts](packages/runtime/src/assembly.ts) → [loop.ts](packages/runtime/src/loop.ts) | 通用 Quest 与视频专用 worker 是两条路径；声明工具必须有真实执行器 |
| 外部工具怎样接入 | [tool-executor.ts](apps/server/src/runtime/tool-executor.ts)、[ToolExecutor/receipt](packages/runtime/src/tools.ts) | 补齐参数校验、租户范围、授权、幂等、超时、重试和回执；不能只返回“成功”字符串 |
| 事件怎样留痕 | [workdata/gateway.ts](packages/base/workdata/gateway.ts)、[events.ts](packages/base/workdata/events.ts) | 账本追加与哈希链保护不等于所有业务表不可变，也不等于外部动作 exactly-once |
| 模型怎样选择和记费 | [service/llm.ts](apps/server/src/service/llm.ts)、[model-router](packages/base/model-router/) | 策略能力与每个调用点是否传入套餐、累计预算和取消信号要分开验证 |
| 数据表在哪里定义 | [SQL migrations](packages/db/migrations/)、[连接池与 scope](packages/db/src/client.ts) | SQL 迁移为 DDL 事实源；不要只读早期类型镜像推断当前 schema |

NATS/Redis 的事件总线库可在源码中找到，但当前主业务入口未见创建接线；不要据此把它画成已经运行的消息骨干。通用 Quest 的计划固定、未核实回执后的恢复、审批编辑与在途取消仍是接手时应优先验证的边界。目录与代码不构成高可用、零丢失或生产 SLA 证明。

## 行业包组合

[`geo-growth`](bundles/geo-growth/bundle.json) 是主包，按精确版本依赖 [`hotel`](bundles/hotel/bundle.json) 与 [`ai-video`](bundles/ai-video/bundle.json)。岗位、技能、围栏、对象、阶段、模型策略和 UI 投影随包声明；[装配器](packages/base/bundles/assembly.ts) 负责依赖、完整性和同名归属。

同名岗位由主包 `composition.presetOwners` 裁决：`ads-optimizer`、`publish-operator`、`review-analyst` 归 `geo-growth`，`company-ceo` 归 `hotel`。下方数量从 manifest 和岗位标识自动派生，避免手工维护另一套总数。当前三包均为 `candidate`；稳定包签名校验能力的存在不能变成“这些候选包已经完成生产验收”的结论。

<!-- CAPABILITIES:BEGIN -->
<!-- 本区块由 scripts/generate-capabilities.mjs 自动生成（2026-12-18），请勿手改；重跑 pnpm capabilities 更新 -->

## 代码与资产速览（自动生成）

本导览检查 manifest、脚本和文件入口。目录可发现、实际可调用、结果已验证分别记录；缺少同提交独立运行证据时后两项为未验证。岗位、技能与管线数是声明资产数，不是生产实测通过数。

- 🖥 **三端应用入口**：PC 工作台 · 员工移动工作台 · 客户 H5 服务前台
- 📦 **行业包声明资产**：bundles/ai-video/ · bundles/geo-growth/ · bundles/hotel/ · bundles/video-edit/
- 🧑‍💼 **岗位与交互入口**：数字员工中心（`/agents`） · 织伴数字人组件 · 语音与口型引擎
- 🖐 **电脑操作接口**：浏览器与桌面驱动接口 · HTTP / MCP 工位入口
- ⚙ **共享基础模块（目录存在性）**：围栏判定 · 技能分发组件 · 任务编排基础组件 · 夜班状态与调度 · 模型路由与用量记录 · 发布适配层（默认演练） 等 15 项
- 🎬 **内容生产专用入口**：视频工位 · 营销片前期接续 · 媒资与交付 · 白板与口播解释片
- ✅ **验证与维护命令**：环境安装脚本 · 主测试套件 · GEO 域套件 · 酒店域套件 · 发布门禁 · 五元事件验链 等 8 项
- 📚 **演示与说明资产**：静态演示原型 ×12 · 官网静态页面 · official 技能目录 ×9 · 历史能力导览 PPT · 模拟数据说明

本仓 manifest 共声明 **101 条岗位定义、109 项技能路径、13 条管线**；岗位按 `preset_key` 去重为 **97 个不同标识**。实际组合以主包与装配器为准。

完整来源与边界见 [自动导览](docs/capabilities.auto.md) 和 [机器清单](docs/capabilities.auto.json)；首次体验按下文“快速开始”准备隔离环境。
<!-- CAPABILITIES:END -->

## 第一次使用人物档案

安装依赖后，启动时可以跳过设置，直接试用李大鹏。也可以在 Codex 输入 `$edit-character`，或在 Claude Code 输入 `/edit-character`，附上一段自述和同一套造型的正面、斜侧面、近景、侧面照片。告诉助手“用这些资料建立我自己的角色，先只存本机”。以后可以直接说“把这个人物的职业和说话方式更新一下，照片保留”。

[人物档案技能](.agents/skills/edit-character/SKILL.md) 随仓提供。终端可运行 `node scripts/tools/edit-character-start.mjs --guide`。本机档案与检出目录绑定，存放在用户主目录中的私有位置。通过 `--status` 查看生效路径。仅在明确要求发布时进入仓库模式。更换检出目录前保留自己的档案和源材料，已有部署的 `BUNDLES_ROOT` 优先。

## 内置角色与默认选角

**Edit 的系统默认人物是 1 号李大鹏（Genius，`li-dapeng`）。** 本人已授权将人设用于任何主题的短片。出镜人选未指定时，系统读取 [角色清单](bundles/ai-video/library/characters/registry.json) 的 `defaultModel`。明确指定其他角色时按指定人选，纯产品、纯风景和无人空镜不添人。

[李大鹏的十四张定妆照](bundles/ai-video/library/characters/model-04-li-dapeng/portraits/v2)使用科技 CEO 风 v2 和 w2 服装。系统保留 2 号陈卓（`chen-zhuo`）、3 号林予安（`lin-yu-an`）和 4 号李英子（`young-rider-01`）。李英子是原创虚构 AI 人物，只保留 v2 八张纯文字生成的定妆照。四人的 ID 和历史目录不变。

使用真人参考图前须按[任务授权流程](docs/video-task-authorization.md)核对角色版本、用途、平台要求、实际请求和预算。使用本人声音和对外发布另需授权。

**认证真人（客户在火山方舟「私域人像库」认证的真人素材，`asset://…`）怎么用**：素材在客户账号里，本地没有原图，
标准流程是「客户给一张**资产详情页截图** → 清单对账 → Agent 判读缩略图角度 → 两段式出**专业定妆照** → 机器像不像校验 → 装档」。
完整 SOP 见 [`docs/real-person-portrait-set.md`](docs/real-person-portrait-set.md)，速查见
[`bundles/ai-video/README.md`](bundles/ai-video/README.md) §6/§6.1；工具：`scripts/tools/real-person-assets.mts`（清单对账，不猜角度）、
`scripts/tools/portrait-set-from-asset.mts`（两段式出图 + 机器校验）、`scripts/tools/portrait-set-install.mts`（装档 + 写后复核）。

**角色资产随仓存在，不等于克隆后即可生成成片。** 出片仍需要对应模型或媒体供应商、授权素材通道、渲染引擎与后期依赖。真人肖像应按供应商授权路径使用，不能把仓库内参考图视为绕过平台授权检查的方式。

- [角色规则与 FAQ](docs/character-registry.md)
- [角色库目录说明](bundles/ai-video/library/characters/README.md)
- 自检：`node scripts/verify-builtin-character-assets.mjs`；该检查要求在 Git checkout 根目录运行，并校验默认角色、必需角度资产与各处声明。

## 快速开始

以下是当前源码对应的本地开发/模拟体验步骤，面向已准备 Bash、Node.js **≥24.0.0**、本仓指定的 **pnpm 10.14.0** 和可用 PostgreSQL 环境的机器。版本以 [package.json](package.json) 为准；数据库示例用 [PostgreSQL 17 + pgvector 的 Compose 配置](docker-compose.yml)。这些步骤说明代码约定，不代表本次文档更新已经完成空白机器安装验收。

### 1. 克隆、依赖与专用数据库

依赖安装前按[接入指南](docs/AGENT-CLIENTS.md)准备仓库所需的 GitHub UI 制品。

```bash
git clone https://github.com/geniusdapeng-collab/edit-test.git
cd edit-test
pnpm install --frozen-lockfile
test -f .env || cp .env.example .env
docker compose up -d postgres
docker inspect -f '{{.State.Health.Status}}' workloom-im-pg
```

等待最后一条输出 `healthy` 再继续。使用自己的 PostgreSQL 时，配置 pgvector，并在 `.env` 中同时核对迁移 owner、应用角色和网关角色三条连接串；不要只改其中一条。首次体验用专用演示库：种子会创建或刷新演示资料，部分脚本会重建演示指标，不能指向已有客户业务库。

### 2. 选择入口

**三端演示：**数据库准备好后运行下列命令。它会执行迁移、为本仓实际存在的包灌演示种子，再启动服务和三端。

```bash
LLM_PROVIDER=mock pnpm preview:all
```

| 入口 | 默认地址 | 说明 |
|---|---|---|
| PC 工作台 | http://localhost:3000 | 默认产品工作区 `geo-growth`，演示成员 `MEM-G01`；已有会话和权限会影响显示 |
| 员工移动端 | http://localhost:3001 | `apps/webb` 的 React 应用，并非 `docs/demo` 静态原型 |
| 客户 H5 | http://localhost:3002 | 该预览脚本固定到 `ws-yunqi` 酒店服务夹具，不能当作 GEO 客户前台演示 |
| 服务端 | http://localhost:8787/health | 进程探活；仍需页面、数据库和具体场景检查 |

进入 PC 后，通过片库打开生成工作室 `/ai-video/assets?tab=studio`，通过交付页 `/ai-video/assets?tab=delivery` 查看成片记录。素材剪辑和真人口播精剪使用本仓 CLI，命令见[素材剪辑与真人口播精剪](#素材剪辑与真人口播精剪)。

`preview:all` 会尝试终止占用 3000/3001/3002/8787/5173/5176 的进程，运行前先确保这些端口没有需要保留的工作。预览的“已就绪”横幅不能替代健康核验；失败时查看 `/tmp/preview-all-*.log`。`LLM_PROVIDER=mock` 只控制通用模型路由，媒体供应商、浏览器发布和其它工位有各自的配置，不能据此宣称所有外部调用都被统一模拟。

**PC 开发：**也可以显式初始化后只启动 server 与 PC，无须先跑三端预览。

```bash
pnpm db:migrate
pnpm db:seed
# 可选：补充视频工作室与获客演示资料
pnpm db:seed:video
pnpm db:seed:acq
LLM_PROVIDER=mock pnpm dev
```

`pnpm dev` 默认 server 为 8787、PC 为 5173。另开终端运行 `pnpm -C apps/webb dev` 或 `pnpm -C apps/webc dev`，默认端口分别是 5175、5176。源码桌面入口 `pnpm app` 还需要 Electron，默认使用 server 8787、PC preview 4173；`app:dev` 使用 PC 5173。manifest 的桌面 `portOffset` 不被所有源码启动脚本共同采用，不应把其计算值套到这里。

**增长客户前台：**需要观察 `geo-growth` 的 C 端配置时，先完成上述种子初始化，单独启动服务与 C 端，不使用会覆盖工作区的 `preview:all`：

先停止已有的 `preview:all` / `pnpm dev` / `pnpm app`，确认 8787 空闲。若曾在 5176 连接过其它工作区，使用新的浏览器会话，或在“我的 → 退出当前服务”后重新进入，避免沿用旧工作区会话。

```bash
# 终端一：服务端（只用于本地演示）
SERVICE_C_WORKSPACE_ID=ws-geo SERVICE_C_DEMO_AUTH=true LLM_PROVIDER=mock pnpm -C apps/server dev
# 终端二：客户 H5
pnpm -C apps/webc dev
```

这是增长服务目录与工单接入面的演示。它不代表身份、会员订单、消息实发及 GEO 对话全部已经接通；具体边界见上方功能表和服务代码。

### 3. 当前安装脚本限制

`pnpm setup` 仍会遍历所有 `db:seed*`，其中 `db:seed:aipm` 读取本仓未携带的 `bundles/ai-pm`；到该步骤可能因缺包失败。`setup:lite` 只直接执行基础种子，未完整覆盖默认 GEO 工作区初始化。因此本页以显式步骤为推荐入口，不再承诺“一条命令安装全部能力”。来源：[bootstrap.sh](scripts/bootstrap.sh)、[setup-lite.mts](scripts/setup-lite.mts)、[preview-all.sh](scripts/preview-all.sh)。

### 4. 从模拟到真实环境

先按具体业务链列出必需依赖，再逐项连接。配置说明见 [`.env.example`](.env.example)；不要把真实凭据写进 README、提交或日志。

| 目标 | 必须补齐的内容 | 验收产物 |
|---|---|---|
| 真实通用模型 | 实际端点、model ID、密钥、路由策略和费用配置 | 一次带用量/来源的真实响应，以及失败与降级记录 |
| 视频、图像、白板、口播 | 相应供应商或本地引擎、授权素材、TTS、媒体目录与后期工具 | 原始作业、成片、声音/字幕、失败恢复与费用记录 |
| 真实平台发布 | 已授权账户、真实浏览器驱动、文件上传、平台适配与业务批准 | 可核对的远端发布结果和回执；dry-run 不计入 |
| GEO、线索与归因 | 真实采集源、工具执行器、线索/订单标识、数据权限 | 从输入到落库和结果的证据链，演示数据单独标识 |
| 账号与消息 | 实际短信/身份供应商、消息渠道与送达回执 | 登录/撤销/权限测试和真实送达结果 |

## 目录与文档索引

| 路径 | 接手用途 |
|---|---|
| [`apps/server`](apps/server/) | Hono/tRPC、服务前台与视频专用链路 |
| [`apps/web`](apps/web/)、[`apps/webb`](apps/webb/)、[`apps/webc`](apps/webc/) | PC、员工移动与客户 H5 |
| [`packages/runtime`](packages/runtime/) | 意图、问答、岗位装配、通用任务循环和工具回执 |
| [`packages/base`](packages/base/) | 账号、围栏、事件、模型、协作、夜班等共享模块 |
| [`packages/db`](packages/db/)、[`packages/industry-contract`](packages/industry-contract/) | 数据迁移与连接、行业包契约 |
| [`packages/video-studio`](packages/video-studio/) | 视频制作引擎适配与制作数据结构 |
| [`bundles`](bundles/) | 岗位、技能、围栏、对象、管线、UI 投影、内容库与连接器资产 |
| [`scripts`](scripts/) | 初始化、种子、开发、制作 CLI、校验和文档生成 |
| [`docs/demo`](docs/demo/)、[`apps/site`](apps/site/) | 静态演示与网站资产，不能替代当前路由事实 |

- **当前入口与统计**：[自动导览](docs/capabilities.auto.md)、[结构化清单](docs/capabilities.auto.json)、[产品 manifest](product.manifest.json)。
- **AI 剪辑生产线**：[行业包 runbook](bundles/video-edit/README.md)、[架构升级](docs/video-edit-architecture.md)、[创作宪章](docs/video-edit-creation-doctrine.md)、[提示词套件](docs/video-edit-prompt-suite.md)；执行器 `scripts/tools/edit-{probe,verify,assemble,post,subtitle,cover,danmaku}.mts`。
- **视频与角色**：[角色库与默认模特](docs/character-registry.md)、[视频交付与返修](docs/video-delivery-and-revision.md)、[口播解释片](docs/talkcraft-explainer.md)、[白板引擎](docs/whiteboard-engine.md)。
- **接入与运行**：[电脑工位指南](docs/computer-use-production.md)、[连接器退出 mock 的约定](docs/connectors-mock-exit.md)、[发布清单](docs/release-checklist.md)。
- **视频制作先读**：[本仓 AI 工作台视频调用指南](docs/ai-video-workbench-guide.md)；CLI `node scripts/workloom-agent.mjs invoke growth.video.workbench.guide` / MCP `workloom_growth_video_workbench_guide` 返回同一全文和 SHA-256。先冻结用户固定项，再走正式系统流程；本仓能力边界见指南。
- **正式前期需求与事实**：G3 等待完整异步需求转换，使用本次宿主选角、完整场景及结构化道具/动作；客户受众原文与模型细分假设分别保留。营销后续门收到同一次尝试已通过 G1 的完整原件及路径/摘要绑定，每门仍独立审核新增主张。缺证据、摘要变化或超预算时停止；详见指南 §5.3。
- **需求生成的用途限定**：营销主题和四类需求分析的原有模型调用继承完整 Brief、本次已审 G1 的事实与用途限定，以及已批准 G2 的非阻断建议。事实可核实不等于获准在本片使用；缺少竞品证据时不把差异化设想标成竞品结论。当前权威作用域不复用未绑定本次输入的动态类型缓存；详见指南 §5.5。
- **PRD 制作要求**：营销 PRD 的既有模型调用接收完整 Brief、已审 G3 场景/选角和当前 G1 原件及来源评审。明确生产要求覆盖通用规则默认值，模型超时、降级或场景时长不符时停止；已批准机审的建议完整留账，不驱动未经重审的再生成。输入与兼容边界见指南 §5.4。
- **桌面 Agent 接入（Codex / DeepSeek Harness）**：[客户端接入指南](docs/AGENT-CLIENTS.md)（5 分钟接入 + MCP 配置 + 视频能力清单 + 安全边界）。
- **产品方案背景**：[社媒与 GEO 融合方案](docs/geo-fusion-plan.md)、[获客方案](docs/plan-acquisition.md)。这些文档含目标与历史设计，不能单独证明当前运行能力。
- **开发治理**：[AGENTS.md](AGENTS.md)、[本仓规则](AGENTS.repo.md)、[全景认知](WORKLOOM_PRODUCT_CONTEXT.md)、[开发协作协议](docs/DEVELOPMENT-PROTOCOL.md)。

## 贡献与验证

修改前读取仓库指引，记录分支、HEAD 和已有改动；按协议建立任务卡、独立分支与 PR。只提交本次路径，不修改受控共享副本来绕过治理。

文档生成链修改的最小验证命令是：

```bash
node --check scripts/generate-capabilities.mjs
pnpm capabilities
pnpm capabilities:check
node scripts/verify-builtin-character-assets.mjs
node scripts/secret-scan.mjs --staged
git diff --check
```

同时核对本地链接、manifest 数字和生成区块。业务修改再按影响运行相关类型检查、单测、数据库/场景套件；UI 修改实际打开页面核对；发布前执行仓库发布门禁。检查命令存在或文档检查通过，都不能代替对应生产场景的验证结果。

## 产品理念与长期目标

下面是 WorkLoom 体系共享的自主经营纲领引用，描述理念与终态目标。它是受控内容，**不作为上表各功能已经生产可用的证明**；本仓实际范围以本页功能说明及源码为准。

<!-- WORKLOOM-AUTONOMOUS-OPERATIONS:BEGIN -->
## 🧭 理论纲领 · AI 自主经营模式

> **客户购买的不是工具，而是一家正在运行的公司。**
> 本仓是 WorkLoom「AI 自主经营」体系的一部分；完整纲领《AI 自主经营纲领——论一个新经营范式的诞生》见 **[AI-AUTONOMOUS-OPERATIONS.md](AI-AUTONOMOUS-OPERATIONS.md)**。

- **成本结构翻转**：人类公司的管理动作，是为"人不可靠"支付的三种对冲税（激励 / 层级 / 监督）；AI 自治退掉这笔税，转而为 **边界定义 + 持续评测** 付费。
- **三个翻转**：管理对象从动机 → **边界**；经营动作从传递信息 → **分配注意力**；行业 knowhow 从"人在经验在" → **可计量资产**。
- **责任不可自动化**：AI 不能坐牢、不能赔钱。围栏 / 人审 / 汇报 / 事件账本构成的治理层，是自治的**对价**，不是限制器。
- **终态判据**：没有客户操作，这件事还会不会发生？"开箱即用"不够——终态是 **没开箱就在运营**：首次登录看到的是已经跑出来的业务进展与第一份汇报。
- **自治权是挣来的**：观察 → 请示后执行 → 汇报后执行 → 全权自治，按决策域用回测证据升降档；汇报透明是自治的价格标签。
- **度量即货币**：自治率、客户干预率、回测命中率三条曲线决定自治权扩张；模拟成功不计入自治率。
<!-- WORKLOOM-AUTONOMOUS-OPERATIONS:END -->

## 许可证

主仓许可证见 [Apache-2.0 LICENSE](LICENSE)。第三方组件与 vendor 资产分别遵循其许可证和使用条件；清单见 [OPEN_SOURCE_COMPONENTS.md](docs/OPEN_SOURCE_COMPONENTS.md) 与 [oss-components.json](oss-components.json)。
