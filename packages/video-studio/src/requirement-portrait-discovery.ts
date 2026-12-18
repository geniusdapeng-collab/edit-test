import { requirementHash, type RequirementRecord } from "./requirement-contract.js";

// These are transport-only examples. No example is an accepted default, a
// proposed audience, a severity decision or a scene allocation.
const marker = "__示例__";
const examples = {
  audience: {
    primaryAudience: {
      ageRange: "25-30", gender: "all", interestTags: [marker + "兴趣一", marker + "兴趣二"],
      occupation: marker + "职业假设", consumptionLevel: "medium",
    },
    secondaryAudience: [], emotionTriggers: [marker + "感受一", marker + "感受二"],
    painPoints: [], contentExpectations: [marker + "期望一", marker + "期望二"],
  },
  risk: {
    businessConstraints: [marker + "原文给出的真实限制"],
    technicalRisks: [{ risk: marker + "某场具体风险", level: "medium", impact: marker + "对该场的影响" }],
    mitigationSuggestions: [marker + "该场可执行的措施"],
  },
  reference: {
    filmReferences: [], adReferences: [], styleReferences: [marker + "摄影手法", marker + "剪辑与声音手法"],
  },
};

const rules = {
  audience: "primaryAudience 为对象，年龄段、性别和消费水平各选一个枚举值。兴趣、次要受众、情绪触发、痛点与内容期望均用字符串数组。"
    + "受众分析依据写在这些句子中，不加摘要、人设、证据或审核字段。",
  risk: "【本次响应边界】顶层恰有 technicalRisks、businessConstraints、mitigationSuggestions 三个数组。"
    + "只有 technicalRisks 使用对象，一至五项。每项仅有 risk、level、impact，level 取 high、medium、low 之一。"
    + "businessConstraints 和 mitigationSuggestions 各一至四个纯字符串。每项直接写一句话，场景定位放在句内。"
    + "先写 businessConstraints，提取本片必须满足的真实限制，至少一条。再写 technicalRisks，最后写 mitigationSuggestions。"
    + "businessConstraints 按主题归并，每个主题只用一个字符串。可分为交付规格、人物与许可、分镜动作、声音与文字四类，"
    + "只列原文存在的主题。同类限制在一句内用中文顿号连接，保留所有限定条件，不得遗漏，不按镜号或参数逐个拆成数组项。"
    + "逐镜核对后合并同类风险，保留每处重要冲突与对应场次。风险、影响和对策分别用短句表达，避免照抄剧本或展开推理。"
    + "多项风险共用对策时，在同一个字符串内列明对应场次和各自措施。最后核对三组数量上限依次为四、五、四。"
    + "不要把约束或建议写成对象，不加场景、人物、证据、状态、结论或其他字段。",
  reference: "仅在 styleReferences 写两至四个手法字符串。另两个数组留空。",
};

export function portraitDiscoveryOutput(name: keyof typeof examples, fields: string[], feedback: string): string {
  return "\n\n输入资料结束。按末尾 JSON Schema 输出数据实例。顶层字段只可使用 " + fields.join("、") + "。"
    + feedback + (name === "risk" && feedback
      ? "\n校验反馈中的键名不能写进回答。重新依据原始材料完整评估，不能添加纠正说明、分组标题或计数字段。" : "")
    + "\n" + rules[name]
    + "\n【本次数据实例格式】\n" + JSON.stringify(examples[name])
    + "\n仅参照键名、类型和嵌套。替换所有示例文字，按本次资料独立选择枚举和条数。"
    + "只写一个完整 JSON 对象，键名各出现一次。用英文双引号和逗号，句内引语用中文引号。"
    + "检查数组与对象闭合，不输出结构定义、外层包装、解释或代码块。";
}

/** Separate fragments avoid suggesting any particular scene count or cut plan. */
export function portraitSceneOutput(actorId: string, feedback: string, controlled = false): string {
  const edge = {
    duration: 4, purpose: marker + "写清可见画面与本场叙事作用", keyElements: [marker + "可见元素"],
    productionContract: {
      props: [{ name: marker + "物件", description: marker + "可见形态及用途" }],
      actions: [{ actorId, description: marker + "写清起始动作、过程与结果" }],
    },
  };
  return "\n\n输入资料结束。" + feedback
    + "\n只返回一个 JSON 对象，顶层为 opening、scenes、ending、totalDuration、sceneCount，可选 narrativeArc。"
    + "下方仅示范不同节点的类型和层级，示例数值不指定本片时长或场次。替换所有示例文字。"
    + (controlled ? "逐项使用精控方案中的时长和出镜要求。" : "按剧情选择动作主体与时长。")
    + "\n【开场或结尾节点格式】\n" + JSON.stringify(edge)
    + "\n【主体节点格式】\n" + JSON.stringify({ index: 1, ...edge, duration: 7, emotionalBeat: "rising" })
    + "\nscenes 为主体节点数组，" + (controlled ? "长度等于精控镜数减二。" : "按实际叙事决定长度，可以为空。")
    + "只有主体节点写 index 和 emotionalBeat。"
    + "无人场景不填人物动作，环境动作使用 $scene。确无道具时 props 为空数组，并在同一 productionContract 写 noPropsReason。"
    + "核对 sceneCount 等于主体节点数量加二，所有节点时长相加等于 totalDuration。";
}

export function containsPortraitExample(response: unknown): boolean {
  return JSON.stringify(response)?.includes(marker) === true;
}

type Wrapper = { field: "businessConstraints" | "mitigationSuggestions"; index: number; key: string };

/** Only a measured strict JSON object can enter here. One text leaf with
 * one known label is reversible. Siblings, unknown keys and nested values
 * must still fail the normal schema check. Never mutate the provider result. */
export function unwrapPortraitRiskText(original: RequirementRecord) {
  const wrappers: Wrapper[] = [];
  const data = { ...original };
  for (const field of ["businessConstraints", "mitigationSuggestions"] as const) {
    const values = original[field];
    if (!Array.isArray(values) || values.length > 4) continue;
    data[field] = values.map((item: unknown, index) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) return item;
      const keys = Object.keys(item), key = keys[0];
      if (keys.length !== 1 || !key || (key !== "text"
        && key !== (field === "businessConstraints" ? "constraint" : "suggestion"))) return item;
      const text = (item as RequirementRecord)[key];
      if (typeof text !== "string" || !text.trim()) return item;
      wrappers.push({ field, index, key });
      return text;
    });
  }
  return wrappers.length ? { data, receipt: {
    schemaVersion: "workloom.portrait-risk-text/v1", originalHash: requirementHash(original),
    riskHash: requirementHash(data), wrappers,
  } } : undefined;
}
