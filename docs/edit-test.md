# Edit Test 复验指南

**先写一镜，再检查同一要求在每一步的去向。** 这是从 [Edit 主干 900d92fe](https://github.com/geniusdapeng-collab/WorkLoom-video-edit/tree/900d92fe78cfae2ec942930b4c737f434d34c0c8) 独立建立的试验仓库。只在这个仓库迭代，正式项目另行决定迁入时点。沿用 [Apache-2.0](../LICENSE) 及[第三方组件各自的条款](OPEN_SOURCE_COMPONENTS.md)。既有肖像、音乐、字体和外部模型须按实际用途核对授权。

## 先跑一遍山羊咬叶

按[开发说明](../README.md#快速开始)准备本仓依赖。只试下面的预览无需数据库、模型或密钥。在检出根目录运行。

```sh
node --import tsx scripts/tools/edit-control-preview.mjs docs/examples/edit-control-plan.json
```

[样例](examples/edit-control-plan.json)是一镜六秒。先看输出的 `resolved`，再看 `shots[0].body` 中的实际适配器正文和 `handoff[0].protectedRanges`。羊嘴接触嫩叶、枝条下弯、松开、同一枝条回弹。最后一个动作在第 4 至 5 秒，旁白提前结束也要保留这段。把最后一个焦点改为“对焦枝梢下方的叶尖”，景深行和请求摘要随之变化。将松口事件删除则应报错。预览固定使用 480p、9:16、24 fps 的本地交付样例。输出始终标明未批准、未派发，未定字段的建议单列。含人物的预览停在创作层，避免把缺失的授权材料填成有效参考。

也可以只写五项，镜号和秒数由程序分配。第三个位置参数可传上一个计划文件作比较。锁定项被改动时会拒绝。

```sh
node --import tsx scripts/tools/edit-control-preview.mjs docs/examples/edit-compact.json 6
node --import tsx scripts/tools/edit-control-preview.mjs docs/examples/edit-control-plan.json 6 docs/examples/edit-control-plan.json
```

如需手工调整，进入片库的 **逐镜精控**。导入计划、逐项编辑、保存历史、恢复草稿、逐帧观察和导出见[工作台操作](edit-test-workbench.md)。有演员的背影镜可独立选画外声，明确情绪与声线。两人递壶可分别指定甲右手、乙左手和下一镜持物手。对于字幕，保留原句及声源，字幕折行仍由后期处理。

## 从草稿到交付

```mermaid
flowchart LR
  A[简卡或已有决定] --> B[项目、场景、本镜、事件]
  B --> C[新版本与影响清单]
  C --> D[明确指定本次版本]
  D --> E[事实与需求核对 G1 至 G4]
  E --> F[人物与授权档案 G5]
  F --> G[摄影、声音、连续性和分镜融合]
  G --> H[逐镜编译与全序审核 G6]
  H --> I[终审重算 G7]
  I --> J[独立核对提交资格、预算和请求 G8]
  J --> K[原片、剪辑保护、成片复核]
  H -->|锁定冲突| B
```

选择沿用原合同。仅收紧旧模板可以拦截缺镜，却无法区分创作来源。直接改写生产正文会使既有审核证据失效。这里将简卡、工程组装和审核分开，新增草稿保留项目范围和历史，旧审批及账本保持原位。

| 优先级 | 能力与风险 | 实际入口 |
| --- | --- | --- |
| P0 | 对照事实、原句、角色和视听设计。错镜、缺项或检查异常会让后续审核失去依据 | [前期](edit-test-upstream.md) |
| P0 | 检查控制值所在的字段、引用顺序和传输正文。防止改了焦点只变摘要、空镜凭空加人、保护动作被剪掉 | [控制解析](../packages/video-studio/src/shot-controls.ts)、[合同投影](../packages/video-studio/src/control-projection.ts)、[传输检查](../apps/server/src/video/control-delivery.ts) |
| P0 | 重算终审、签发前再读原件、刻度完整的原片和成片各自验收。缺一项会误用过期证明 | [审核、恢复及验片](edit-test-downstream.md) |
| P1 | 草稿版本、手改失效、影响范围和重复读取。避免重新跑无关镜头或拿旧批准配新正文 | [工作台](edit-test-workbench.md)、[生产资格](../apps/server/src/video/production-authority.ts) |
| P2 | 用相同样本试算正文与本地并发。短稿须独立重验，禁止沿用原资格 | [配对试验](edit-test-compare.md)、[统计和盲评](edit-test-observe.md) |

### 谁决定什么

[字段和分层](../packages/video-studio/src/shot-controls.ts)与[原合同](../packages/video-studio/src/prompt-contract.ts)按顺序对照。项目和场景提供共享值，本镜覆盖，事件再给出具体时段。禁项按层合并，受保护内容需另存一个解锁版本才能改。职责划分不限制可查看的字段。

| 默认责任 | 字段编号和内容 |
| --- | --- |
| 七项创作判断 | 01 导演指令、04 场景、06 运镜、07 角色、08 动作、10 台词、13 构图 |
| 九项按需继承 | 03 基础、05 灯光、14 色彩、15 景深、17 情绪、21 道具、22 节奏、23 音频、24 化妆 |
| 九项按来源组装 | 02 约束、09 定妆照、11 负面、12 一致性、16 时间轴、18 明亮、19 角色约束、20 服装、25 转场 |
| 开启独立片头时 | 主标题、副标题、动画、字体、开场音频。普通首镜仍按普通镜校验 |

焦距、光圈、运镜速度等属于摄影意图。核验文本后仍需观察原片。片段时刻用相对本镜的秒数记录，原片与成片分别按对应媒体时钟验收。入出镜状态和手别在有明确主体及物件时检查。没有指定的空间关系仍需审片。单镜可写一句原文，多句或多说话人不得自动拼接。原有复杂对白保留原路径，切勿为适配精控擅自改句或切镜。

### 隔离部署与接口

为本仓创建独立数据库、媒体与作业目录。脚本使用项目自己的环境文件。禁止连接既有客户数据库运行种子或沙箱测试。[迁移 0064](../packages/db/migrations/0064_video_control_plans.sql) 为多端协作引入只追加版本表。主键为租户、工作区、项目与版本。行策略核对归属，网关在项目行锁内检查父版本、锁项与摘要，并在同一事务写入审计事件。工作台按当前工作区授权读写，运行和审批仍使用原有工作单。

| tRPC 操作 | 请求 | 结果与失败 |
| --- | --- | --- |
| video.cms.controlPlan | projectId，选填 version | 返回 version、plan、digest。找不到对应范围的版本时返回空计划 |
| video.cms.saveControlPlan | projectId、expectedVersion、plan | 追加新版本并返回 impact。首次保存用 0。旧版 409，锁定冲突或无变化会拒绝 |
| video.studio.start | 已有项目显式传 projectId 和顶层 controlVersion，保留当前任务的 intent、路由和必要重启参数。新建项目可改用 metadata.shotControlPlan | 两种来源互斥。镜长总和必须等于 metadata.brief.duration 对应秒数。先校验范围、版本及原流程限制，正式启动可能产生费用 |
| video.production.sourceRevision | projectId | 返回当前审核来源版本。提交前比对，读取不一致时停止 |

源码见[视频路由](../apps/server/src/video/router.ts)、[事务与锁](../apps/server/src/video/control-plan.ts)、[实际执行器](../apps/server/src/video/studio-worker.ts)。精控启动要求正式合同、监制审核及有效审批策略，禁止审核失败后兜底放行。不会因保存草稿或拷贝预生产参数启动任何模型。出现超时先查原版本、尝试或请求回执，结果未知保持占用。

## 验证与回退

```sh
pnpm typecheck
pnpm test:edit-controls
pnpm -C packages/video-studio test
pnpm -C apps/server test src/video
pnpm -C apps/web build
pnpm capabilities:check
```

本机还可在隔离的演示数据库完成迁移、种子与服务启动后，执行以下接入检查。它要求本地回环地址和显式沙箱标记，会在演示库写入新项目、三个版本和对应审计。需要 FFmpeg 的测试会在临时位置生成信号素材。

```sh
EDIT_TEST_SANDBOX=1 node --env-file=.env scripts/tools/edit-control-smoke.mjs
pnpm release:gate
```

回退时新任务省略精控参数即可走原写作入口。保留版本表和已有工作单。原任务只按原来源、策略和已知回执接续。共享读取可单独停用。若要撤回整个试验，在独立环境切回基线版本，避免由旧程序继续处理新版已签发任务。仓库不提供自动跨仓回流、自动增加付费并发或自动发布影片。

推广前，按六类脚本分别核对逐镜硬要求、原片和成片盲评、完成率、重跑率、P95 与单位合格成片成本。离线核验只回答来源传递与拒绝行为，不能从字符数或本地线程耗时推算生产表现。未取得真实样本和支付授权前保持出站试验关闭。
