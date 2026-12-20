import {
  CHAPTER_OUTLINE_REQUIRED_SECTIONS,
  VOLUME_OUTLINE_REQUIRED_FIELDS,
} from "./outline-templates";
import {
  checkChapterPositioningDistribution,
  checkAdjacentEmotionClustering,
  parsePositionTableFromMarkdown,
} from "../chapter/chapter-positioning";
import {
  checkEnjoymentRhythm,
  checkEightNodeStructure,
  checkEmotionArc,
} from "../de-ai/rhythm-checker";
import type { OutlineModel } from "./outline-model";
import {
  tryExtractOutlineModelForIoGate,
  validateOutlineIoContractTree,
} from "./outline-io-contract";

export interface QualityCheckItem {
  category: string;
  status: "pass" | "warn" | "error";
  message: string;
  details?: string[];
}

interface ChapterOutlineQualitySummary {
  valid: boolean;
  errors: string[];
  warnings: string[];
  items: QualityCheckItem[];
}

/**
 * 对卷纲 Markdown 内容执行全部质量检查。
 *
 * @param content - 卷纲 Markdown 完整内容
 * @returns 质量检查结果列表
 */
export function runOutlineModelIoContractCheck(model: OutlineModel): QualityCheckItem {
  const result = validateOutlineIoContractTree(model);
  if (result.ok) {
    return {
      category: "进出口合同",
      status: "pass",
      message: result.summary,
    };
  }
  return {
    category: "进出口合同",
    status: "error",
    message: result.summary,
    details: result.issues.map((i) => i.message),
  };
}

export function runVolumeOutlineQualityCheck(
  content: string,
  options?: { model?: OutlineModel },
): QualityCheckItem[] {
  const results: QualityCheckItem[] = [];

  // 1. 卷纲必填项检查
  results.push(checkRequiredFields(content));

  // 2. 八节点结构检查
  results.push(checkEightNodeStructureWrapper(content));

  // 3. 情绪弧线检查
  results.push(checkEmotionArcWrapper(content));

  // 4. 章节定位分布检查
  const positions = parsePositionTableFromMarkdown(content);
  if (positions.length > 0) {
    results.push(checkPositioningDistribution(positions));
    results.push(checkEnjoymentRhythmWrapper(positions));
    results.push(checkAdjacentEmotion(positions));
  } else {
    results.push({
      category: "章节定位分布",
      status: "warn",
      message: "未解析到章节定位分布表，跳过章节级检查",
    });
  }

  // 5. 伏笔无回收计划检查
  results.push(checkForeshadowingRecovery(content));

  // 6. §GAP-89-01 收官卷专项检查（非收官卷恒 pass，零误伤）
  results.push(checkFinaleVolumeDiscipline(content));

  // 7. MOD-02 卷/弧/章进出口合同树验证（仅在显式提供 model 或文本含结构化 OutlineModel 时追加，保持旧测试 6 项输出不变）
  const resolvedModel = options?.model ?? tryExtractOutlineModelForIoGate(content);
  if (resolvedModel) {
    results.push(runOutlineModelIoContractCheck(resolvedModel));
  }

  return results;
}

export function formatOutlineQualityReport(content: string, kind: "volume" | "chapter"): string {
  const items = kind === "chapter"
    ? runChapterOutlineQualityCheck(content)
    : runVolumeOutlineQualityCheck(content)
  const problems = items.filter((item) => item.status !== "pass")
  const title = kind === "chapter" ? "章纲审核" : "大纲审核"
  if (problems.length === 0) return `${title}：通过。`
  const lines = [`${title}：有缺项。`]
  for (const item of problems) {
    lines.push(`- ${item.category}：${item.message}`)
    for (const detail of item.details ?? []) lines.push(`  - ${detail}`)
  }
  return lines.join("\n")
}

export function runChapterOutlineQualityCheck(content: string): QualityCheckItem[] {
  return [
    checkChapterRequiredSections(content),
    checkChapterTimeContinuity(content),
    checkChapterCoreEvents(content),
    checkChapterScenes(content),
    checkChapterStructureNodes(content),
    checkChapterHooksAndEnjoyment(content),
    checkChapterExecutionConstraints(content),
    checkChapterCharacterState(content),
    checkChapterForeshadowing(content),
    checkChapterWritingConstraints(content),
  ];
}

export function summarizeChapterOutlineQuality(content: string): ChapterOutlineQualitySummary {
  const items = runChapterOutlineQualityCheck(content);
  const errors = items
    .filter((item) => item.status === "error")
    .flatMap((item) => item.details?.length ? item.details : [item.message]);
  const warnings = items
    .filter((item) => item.status === "warn")
    .flatMap((item) => item.details?.length ? item.details : [item.message]);

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    items,
  };
}

export function isLikelyChapterOutline(content: string, fileName = ""): boolean {
  const text = `${fileName}\n${content}`;
  return /章纲|细纲|章节细纲|章节计划|本章目标|核心事件|场景顺序|章尾钩子/.test(text);
}

export function extractChapterOutlineStatus(content: string): "已确认" | "草稿" | "需修改" | "未知" {
  const match = content.match(/当前状态[：:]\s*(已确认|草稿|需修改)/);
  return (match?.[1] as "已确认" | "草稿" | "需修改" | undefined) ?? "未知";
}

function checkChapterRequiredSections(content: string): QualityCheckItem {
  const missing = CHAPTER_OUTLINE_REQUIRED_SECTIONS.filter((section) => {
    const escaped = section.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return !new RegExp(`^#{1,3}\\s*${escaped}\\s*$`, "m").test(content);
  });

  if (missing.length === 0) {
    return {
      category: "章纲必填章节",
      status: "pass",
      message: "章纲必填章节完整",
    };
  }

  return {
    category: "章纲必填章节",
    status: "error",
    message: `缺少 ${missing.length} 个章纲必填章节`,
    details: missing.map((section) => `缺少「${section}」章节`),
  };
}

function extractSection(content: string, section: string): string {
  const escaped = section.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const start = new RegExp(`^(#{1,3})\\s*${escaped}\\s*$`, "m").exec(content);
  if (!start) return "";
  const currentLevel = start[1].length;
  const rest = content.slice(start.index + start[0].length);
  const nextHeading = new RegExp(`^#{1,${currentLevel}}\\s+`, "m").exec(rest);
  return (nextHeading ? rest.slice(0, nextHeading.index) : rest).trim();
}

function countMatches(content: string, pattern: RegExp): number {
  return content.match(pattern)?.length ?? 0;
}

function checkChapterCoreEvents(content: string): QualityCheckItem {
  const section = extractSection(content, "核心事件");
  const eventCount = countMatches(section, /(?:^|\n)\s*(?:[-*]\s*)?事件\s*\d+\s*[：:]/g);
  const missingFields = ["事件内容", "事件作用", "涉及人物", "因果关系", "必须写出的细节"]
    .filter((field) => !section.includes(field));

  const details: string[] = [];
  if (eventCount < 6) details.push(`核心事件至少需要 6 条，当前检测到 ${eventCount} 条`);
  details.push(...missingFields.map((field) => `核心事件缺少「${field}」字段`));

  if (details.length === 0) {
    return {
      category: "核心事件",
      status: "pass",
      message: "核心事件数量和字段完整",
    };
  }

  return {
    category: "核心事件",
    status: "error",
    message: "核心事件不完整",
    details,
  };
}

function checkChapterScenes(content: string): QualityCheckItem {
  const section = extractSection(content, "场景顺序");
  const sceneCount = countMatches(section, /^#{2,4}\s*场景\s*\d+/gm)
    || countMatches(section, /(?:^|\n)\s*(?:[-*]\s*)?场景\s*\d+\s*[：:]/g);
  const missingFields = ["场景地点", "出场人物", "场景目标", "冲突点", "关键动作", "关键对白", "情绪变化", "必须出现的信息", "禁止偏离"]
    .filter((field) => !section.includes(field));

  const details: string[] = [];
  if (sceneCount < 2 || sceneCount > 4) details.push(`场景顺序需要 2-4 个场景，当前检测到 ${sceneCount} 个`);
  details.push(...missingFields.map((field) => `场景顺序缺少「${field}」字段`));

  if (details.length === 0) {
    return {
      category: "场景顺序",
      status: "pass",
      message: "场景数量和字段完整",
    };
  }

  return {
    category: "场景顺序",
    status: "error",
    message: "场景顺序不完整",
    details,
  };
}

function checkChapterStructureNodes(content: string): QualityCheckItem {
  const section = extractSection(content, "结构节点");
  const required = ["CBN", "CPNs", "CEN"];
  const missing = required.filter((field) => !section.includes(field));

  if (missing.length === 0) {
    return {
      category: "结构节点",
      status: "pass",
      message: "CBN、CPNs、CEN 结构节点完整",
    };
  }

  return {
    category: "结构节点",
    status: "error",
    message: "结构节点不完整",
    details: missing.map((field) => `结构节点缺少 ${field}`),
  };
}

function checkChapterTimeContinuity(content: string): QualityCheckItem {
  const section = extractSection(content, "基础信息");
  const required = ["时间锚点", "章内时间跨度", "与上章时间差"];
  const missing = required.filter((field) => !section.includes(field));

  if (missing.length === 0) {
    return {
      category: "时间承接",
      status: "pass",
      message: "时间锚点、章内时间跨度和与上章时间差完整",
    };
  }

  return {
    category: "时间承接",
    status: "error",
    message: "时间承接字段不完整",
    details: missing.map((field) => `基础信息缺少「${field}」`),
  };
}

function checkChapterExecutionConstraints(content: string): QualityCheckItem {
  const section = extractSection(content, "执行约束");
  const required = ["必须覆盖节点", "本章禁区"];
  const missing = required.filter((field) => !section.includes(field));

  if (missing.length === 0) {
    return {
      category: "执行约束",
      status: "pass",
      message: "必须覆盖节点和本章禁区完整",
    };
  }

  return {
    category: "执行约束",
    status: "error",
    message: "执行约束不完整",
    details: missing.map((field) => `执行约束缺少「${field}」`),
  };
}

function checkChapterHooksAndEnjoyment(content: string): QualityCheckItem {
  const missing = ["章首钩子", "爽点设计", "章尾钩子"].filter((section) => !extractSection(content, section));
  if (missing.length === 0) {
    // 大纲层 thril 改造：章节存在不等于可执行——爽点设计/章尾钩子必须写出具体内容。
    // 只写标题不写内容（或只写“有爽点/留下悬念”）属于空壳，计为 warning 而非 error：
    // 不阻断保存，但在审查列表里明确要求补齐。
    const hollow = ["爽点设计", "章尾钩子"].filter((section) => isHollowSection(extractSection(content, section)));
    if (hollow.length === 0) {
      return {
        category: "钩子与爽点",
        status: "pass",
        message: "章首钩子、爽点设计和章尾钩子完整",
      };
    }
    return {
      category: "钩子与爽点",
      status: "warn",
      message: "钩子或爽点只有标题没有可执行内容",
      details: hollow.map(
        (section) => `「${section}」需写出具体压迫源/能动选择/释放落点（不能只写“有爽点/留下悬念”）`,
      ),
    };
  }

  return {
    category: "钩子与爽点",
    status: "error",
    message: "钩子或爽点缺失",
    details: missing.map((section) => `缺少「${section}」内容`),
  };
}

/**
 * 判定一个章纲小节是否“空壳”：去标记/空白后内容过少，或只剩套话。
 * 纯函数，零 I/O。
 */
function isHollowSection(section: string): boolean {
  const body = section
    .split("\n")
    .map((line) => line.replace(/^\s*[-*]\s*/, "").trim())
    .filter((line) => line.length > 0)
  // 只剩字段名（`本章核心爽点：` 后面没有任何内容）。
  const filled = body
    .map((line) => line.replace(/^[^：:]{1,20}[：:]/, "").trim())
    .filter((line) => line.length > 0)
  if (filled.length === 0) return true
  const text = filled.join("")
  if (text.length < 20) return true
  // 只剩套话（无具体指认对象）。
  return /^(有爽点|有反转|留下悬念|制造悬念|有冲突|待补|待定|同上|见前章)[。！？.!?]?$/.test(text)
}

function checkChapterCharacterState(content: string): QualityCheckItem {
  const section = extractSection(content, "人物状态");
  const missing = ["主角状态", "关键配角状态", "反派/阻力方状态", "人物关系变化", "本章后人物认知变化"]
    .filter((field) => !section.includes(field));

  if (missing.length === 0) {
    return {
      category: "人物状态",
      status: "pass",
      message: "人物状态字段完整",
    };
  }

  return {
    category: "人物状态",
    status: "warn",
    message: "人物状态字段不完整",
    details: missing.map((field) => `人物状态缺少「${field}」字段`),
  };
}

function checkChapterForeshadowing(content: string): QualityCheckItem {
  const section = extractSection(content, "伏笔与追踪");
  if (!section) {
    return {
      category: "伏笔与追踪",
      status: "error",
      message: "缺少伏笔与追踪内容",
    };
  }

  const hasExplicitNone = /无新增伏笔|本章无新增伏笔|无新伏笔/.test(section);
  const hasForeshadowFields = ["本章投放伏笔", "本章回收伏笔", "本章延后处理"].some((field) => section.includes(field));
  if (hasExplicitNone || hasForeshadowFields) {
    return {
      category: "伏笔与追踪",
      status: "pass",
      message: "伏笔处理已说明",
    };
  }

  return {
    category: "伏笔与追踪",
    status: "warn",
    message: "伏笔处理不明确",
    details: ["需要写明本章投放/回收/延后的伏笔，或明确“本章无新增伏笔”"],
  };
}

function checkChapterWritingConstraints(content: string): QualityCheckItem {
  const constraintSection = extractSection(content, "写作约束");
  const promptSection = extractSection(content, "AI写作提示");
  const missing: string[] = [];

  if (!constraintSection.includes("必须遵守")) missing.push("写作约束缺少「必须遵守」");
  if (!constraintSection.includes("不允许改变")) missing.push("写作约束缺少「不允许改变」");
  if (!constraintSection.includes("不允许出现")) missing.push("写作约束缺少「不允许出现」");
  if (!/严格遵循|不得改变|不得自行改写/.test(promptSection)) missing.push("AI写作提示缺少严格遵循章纲的约束");

  if (missing.length === 0) {
    return {
      category: "写作约束",
      status: "pass",
      message: "写作约束和 AI 写作提示完整",
    };
  }

  return {
    category: "写作约束",
    status: "error",
    message: "写作约束不完整",
    details: missing,
  };
}

function checkRequiredFields(content: string): QualityCheckItem {
  const missing: string[] = [];
  for (const field of VOLUME_OUTLINE_REQUIRED_FIELDS) {
    const sectionHeaderRe = new RegExp(`##\\s*${field}`);
    if (!sectionHeaderRe.test(content)) {
      missing.push(field);
    }
  }
  if (missing.length === 0) {
    return {
      category: "卷纲必填项",
      status: "pass",
      message: "所有必填字段均已包含",
    };
  }
  return {
    category: "卷纲必填项",
    status: "error",
    message: `缺少以下必填字段：${missing.join("、")}`,
    details: missing.map((f) => `缺少「${f}」章节`),
  };
}

function checkEightNodeStructureWrapper(content: string): QualityCheckItem {
  const warnings = checkEightNodeStructure(content);
  if (warnings.length === 0) {
    return {
      category: "八节点结构",
      status: "pass",
      message: "八节点结构完整",
    };
  }
  return {
    category: "八节点结构",
    status: "warn",
    message: `发现 ${warnings.length} 个问题`,
    details: warnings,
  };
}

function checkEmotionArcWrapper(content: string): QualityCheckItem {
  const warnings = checkEmotionArc(content);
  if (warnings.length === 0) {
    return {
      category: "情绪弧线",
      status: "pass",
      message: "情绪弧线描述完整",
    };
  }
  return {
    category: "情绪弧线",
    status: warnings.length > 2 ? "error" : "warn",
    message: `发现 ${warnings.length} 个问题`,
    details: warnings,
  };
}

function checkPositioningDistribution(
  positions: ReturnType<typeof parsePositionTableFromMarkdown>,
): QualityCheckItem {
  const warnings = checkChapterPositioningDistribution(positions);
  if (warnings.length === 0) {
    return {
      category: "章节定位分布",
      status: "pass",
      message: "章节定位分布合理",
    };
  }
  return {
    category: "章节定位分布",
    status: "warn",
    message: `发现 ${warnings.length} 个问题`,
    details: warnings,
  };
}

function checkEnjoymentRhythmWrapper(
  positions: ReturnType<typeof parsePositionTableFromMarkdown>,
): QualityCheckItem {
  const totalChapters = positions.length;
  const warnings = checkEnjoymentRhythm(positions, totalChapters);
  if (warnings.length === 0) {
    return {
      category: "爽点节律",
      status: "pass",
      message: "爽点节律合理",
    };
  }
  return {
    category: "爽点节律",
    status: "warn",
    message: `发现 ${warnings.length} 个问题`,
    details: warnings,
  };
}

function checkAdjacentEmotion(
  positions: ReturnType<typeof parsePositionTableFromMarkdown>,
): QualityCheckItem {
  const warnings = checkAdjacentEmotionClustering(positions);
  if (warnings.length === 0) {
    return {
      category: "相邻章情绪",
      status: "pass",
      message: "相邻章情绪分布合理",
    };
  }
  return {
    category: "相邻章情绪",
    status: "warn",
    message: `发现 ${warnings.length} 处扎堆`,
    details: warnings,
  };
}

function checkForeshadowingRecovery(content: string): QualityCheckItem {
  const lines = content.split("\n");
  let inForeshadowSection = false;
  const foreshadowingRows: string[] = [];

  for (const line of lines) {
    const trimmed = line.trim();

    // 检测伏笔章节开始
    if (/^##\s*(本卷伏笔|伏笔布局)/.test(trimmed)) {
      inForeshadowSection = true;
      continue;
    }

    if (inForeshadowSection) {
      // 遇到下一个二级标题（非伏笔相关），退出
      if (/^##\s+/.test(trimmed) && !/伏笔/.test(trimmed)) {
        break;
      }

      // 检测表格行
      if (trimmed.startsWith("|") && trimmed.endsWith("|")) {
        const cells = trimmed
          .split("|")
          .map((c) => c.trim())
          .filter(Boolean);

        // 跳过表头行和分隔行
        if (cells.length >= 3 && cells[0] !== "ID" && !cells[0].startsWith("---")) {
          foreshadowingRows.push(trimmed);
        }
      }
    }
  }

  if (foreshadowingRows.length === 0) {
    return {
      category: "伏笔回收",
      status: "pass",
      message: "未检测到伏笔记录",
    };
  }

  // 检查每行是否有回收时机（第4列：预计回收时机）
  const missingRecovery: string[] = [];
  for (const row of foreshadowingRows) {
    const cells = row
      .split("|")
      .map((c) => c.trim())
      .filter(Boolean);

    // 表头格式: ID | 内容 | 优先级 | 预计回收时机
    // 如果第4列为空或为占位符，则缺少回收计划
    const recoveryField = cells.length >= 4 ? cells[3] : "";
    if (
      !recoveryField ||
      recoveryField.startsWith("[") ||
      recoveryField === ""
    ) {
      missingRecovery.push(cells[0] || "未命名伏笔");
    }
  }

  if (missingRecovery.length === 0) {
    return {
      category: "伏笔回收",
      status: "pass",
      message: "所有伏笔均有回收计划",
    };
  }
  return {
    category: "伏笔回收",
    status: "warn",
    message: `${missingRecovery.length} 条伏笔缺少回收计划`,
    details: missingRecovery.map(
      (id) => `伏笔「${id}」缺少预计回收时机`,
    ),
  };
}

// ── §GAP-89-01 收官卷专项检查 ─────────────────────────────────────────────
// FINALE_NO_NEW_HOOKS 落为机械检查（零 LLM）：仅当卷纲显式宣告收官
// （含 final:true / 收官卷 / 终卷 / 完结卷字样）时生效——普通卷恒 pass，
// 零误伤。收官卷内出现新钩子/新长线措辞（新埋伏笔/新增长线/新开冲突/
// 后续再议/敬请期待）→ error（收束与兑现是收官卷唯一叙事功能）；
// 未检测到 open_threads 回收分配（无"回收"/"收束"/"完结"/"落幕"字样）→
// warn（可能遗漏长线分配）。
const FINALE_DECLARE_RE = /final\s*:\s*true|收官卷|终卷|完结卷|最终卷/u
const FINALE_NEW_HOOK_RE = /新埋伏笔|新增伏笔|新增长线|新开冲突|新开.*线|后续再议|敬请期待|下卷再表|欲知后事/u
const FINALE_THREAD_RECYCLE_RE = /回收|收束|完结|落幕|终局|尘埃落定/u

export function checkFinaleVolumeDiscipline(content: string): QualityCheckItem {
  const category = "收官卷纪律"
  if (!FINALE_DECLARE_RE.test(content)) {
    return { category, status: "pass", message: "非收官卷：不适用收官纪律" }
  }
  const newHooks = content.match(new RegExp(FINALE_NEW_HOOK_RE.source, "gu")) ?? []
  if (newHooks.length > 0) {
    return {
      category,
      status: "error",
      message: `收官卷埋新钩子 ${newHooks.length} 处（FINALE_NO_NEW_HOOKS）`,
      details: [...new Set(newHooks)].slice(0, 5).map((h) => `收官卷出现新钩子措辞「${h}」：收官卷禁止开新长线/埋新钩子`),
    }
  }
  if (!FINALE_THREAD_RECYCLE_RE.test(content)) {
    return {
      category,
      status: "warn",
      message: "收官卷未检测到长线回收分配（回收/收束/完结/落幕）：确认 open_threads 已全部分配到各弧",
    }
  }
  return { category, status: "pass", message: "收官卷纪律通过：无新钩子且有回收分配" }
}
