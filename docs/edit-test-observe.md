# 离线核对项目、失败、用量与配对结果

在有权读取的冻结副本上运行。脚本只读取指定目录，不访问模型、供应商、网络或数据库。输出写到标准输出。请把原始项目、回执和对照表留在原授权域内。

```sh
node scripts/tools/edit-observe.mjs --current "$STUDIO"
node scripts/tools/edit-observe.mjs --current "$CANDIDATE" --baseline "$BASELINE" --cohort "$PRIVATE_COHORT"
node --test scripts/tools/edit-observe.test.mjs
```

输入根可选 Studio 目录、其 archive 目录或单个 archive 下的工作区项目目录。工具自行拼接固定位置，只读取已知文件，不追随记录中的路径。输入文件限制为每份 32 MiB。路径中的符号链接、跨项目身份、续办摘要冲突或重复终态冲突会以非零退出码停止。损坏的事件行、有开始无结束、缺输出、缺原件均进入异常统计。请在修复统计输入前暂停对吞吐和质量的解释。

## 怎样读报表

| 输出 | 含义 |
| --- | --- |
| projects、byOutcome | 每个工作区项目只占一个分母。失败、取消、预算拒绝、待观察与未知单列。没有验片记录时交付率留空。 |
| preproduction | 首轮、尝试、新轮重启、同轮续办、成功、失败、待办、未知。每个续办按源输出摘要关联，避免把失败备份与最终输出当成两个项目。 |
| firstProjectStop、failedStops、failureClasses | 分别记录项目首次停止、每次失败的首个可定位关卡及类别。优先读取真实关卡异常，其次看未过证明或中断凭据。其余保留未知，避免从最后一条成功日志猜测原因。 |
| stages | 每门首次到达与通过、续办、继承凭据、耗时和计时来源。优先使用 gate.timing 或输出中的 stageEvents，再用旧版请求与响应心跳，最后使用非零证明耗时。缺证据的旧版零值留空。 |
| quality | 按 G6 证明中的 SHA-256 核对语义报告，统计镜次结果、技术重试、修复、恢复与证明复用。未绑定的报告不计入通过记录。 |
| usage | 门回执优先按模型和响应 ID 去重，缺 ID 时用请求与响应摘要。G6 操作观察另列。旧操作缺响应标识时只计观察行，不能把行数当成可结算调用数。未知回执、缺用量分别列出，两组令牌数不相加推账单。 |
| render、costs | 渲染按供应商和任务号关联提交与回查。模拟、重复、未入库或缺金额单列。回查记录的实际金额与总账区分。总账按分计，含失败项目，缺账本或未决占用时不出单位合格片成本。 |
| timings | 接单到首次 G6、每次前期通过与失败、提交至入库、接单到合格片及失败等待分开。单项有效样本少于 20 时列原始毫秒值，达到 20 后按最近秩给 P50 和 P95。镜次或尝试分位数不能替代项目分位数。 |

## 对照表

验片、财务和误判需从已核实的外部记录导出。下面是合成格式示例。工具检查作用域、时间、金额和摘要格式，不能鉴定外部审批或账单真伪。导入前由原记录持有方复核，禁止将导出表放入公开仓库。

```json
{
  "schemaVersion": "edit-observe/v1",
  "windowMs": 86400000,
  "projects": [
    {
      "arm": "current",
      "workspaceId": "example-ws",
      "tenantId": "example-tenant",
      "projectId": "example-project",
      "caseId": "script-01",
      "stratum": "object",
      "specHash": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "observedAt": "2026-12-02T08:00:00Z",
      "status": "qualified",
      "finishedAt": "2026-12-01T08:15:00Z",
      "receiptSha256": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      "ledger": {
        "sha256": "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
        "settledFen": 520,
        "heldFen": 0,
        "unresolved": 0
      },
      "recoverableRestarts": 0,
      "hardViolations": 0,
      "falsePass": 0,
      "falseReject": 0,
      "queueMs": 3000,
      "generationMs": 50000,
      "eligibilityMs": 500,
      "renderMs": 120000,
      "postMs": 9000
    }
  ]
}
```

- 两臂为 baseline 和 current。相同脚本使用同一个 caseId，试验前冻结其他条件，包括模型、版本、题材、镜数、配音、素材、出站与审阅策略，用相同方式生成 specHash。每臂每脚本一个项目。重复项目或脚本报错，未配对项目仍在原臂分母内。
- 观察窗从项目建立开始，所有导出计数和成本按同一窗口截取。observedAt 记录观测时点。终态附 finishedAt 和 receiptSha256。窗外才结束的项目按 pending 计。状态可选 qualified、failed、pending、cancelled、budget_denied、unknown。未填对照表时原始归档只能说明前期运行及回执情况。
- 六层为 object、voiceover、speaker、multi、product、bilingual。每层至少 5 个不同脚本。只比较两臂条件一致且观察期已满的样本。未达完整覆盖时保留明细和缺口，目标结论留空。
- 可选 reviews.raw 和 reviews.film 两个数组，用于原片与成片盲评。每项包含 reviewerId、blinded 为 true、最差镜头时码 worstMs、理由 reason，以及 action、physics、camera、continuity、soundRhythm、purpose 六项 1 至 5 整数分。每组至少 3 个独立评审。先合并同人复评，再按脚本做配对差。少于 30 个脚本只列差值，达到时固定种子重采样 2000 次，给出 95% 百分位区间。
- comparisons 输出建议门槛的逐项结果。硬违规容忍度为零。前期 P95 目标降低 20%，可恢复整包重来目标降低 30%，基线零次须保持零。全链 P95、单位合格成本及交付率应无恶化。六维评分区间下界应高于负 0.2 分。样本起点不能单独证明统计等效，脚本不会据此放行生产或撤销任何审核。
