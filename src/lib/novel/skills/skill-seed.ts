import { normalizeUserSkill, type UserSkill } from "./skill-library"
import { DEFAULT_SKILL_HUB_SKILLS, loadSkillHubSkills } from "./skill-hub-seed"
import { DEFAULT_WEB_NOVEL_CRAFT_SKILLS, loadWebNovelCraftSkills } from "./web-novel-craft-seed"
import { SKILL_ROUTE_CATEGORY_IDS } from "./skill-route"
import { dialogueDesignContent, emotionRenderingContent, quotableLinesContent, sceneTransitionContent } from "./skill-seed-expression"
import {
  chapterConnectionContent,
  characterMotivationContent,
  conflictEscalationContent,
  endingHookContent,
  foreshadowingManagementContent,
  mainlineCheckContent,
  nextChapterPlanContent,
  rhythmCheckContent,
} from "./skill-seed-planning"
import {
  characterIntroContent,
  factionStructureContent,
  mapProgressionContent,
  outputProtocolContent,
  plotSelfCheckContent,
  sceneDescriptionContent,
  settingConsistencyContent,
  suspenseDesignContent,
  worldbuildingImplantContent,
} from "./skill-seed-craft"

export const DEFAULT_BUILTIN_WRITING_SKILLS: UserSkill[] = [
  normalizeUserSkill({
    id: "builtin:chapter-connection",
    name: "章节承接",
    description: "检查上一章结尾、人物状态、未解决事件和必须承接的情绪，提供承接强度分级和补强方法。",
    kind: ["structure"],
    stages: ["planning"],
    modes: ["standard", "strict"],
    content: chapterConnectionContent,
    source: "built-in",
    priority: 25,
    tags: ["衔接", "承接"],
  }),
  normalizeUserSkill({
    id: "builtin:next-chapter-plan",
    name: "下一章计划",
    description: "生成包含目标、冲突、人物、事件、情绪、伏笔、钩子的完整章节计划。",
    kind: ["planning"],
    stages: ["planning"],
    modes: ["standard", "strict"],
    content: nextChapterPlanContent,
    source: "built-in",
    priority: 20,
    tags: ["计划", "大纲"],
  }),
  normalizeUserSkill({
    id: "builtin:mainline-check",
    name: "主线检查",
    description: "诊断本章是否偏离主线，识别偏航类型并给出纠正建议。",
    kind: ["structure", "review"],
    stages: ["review", "planning"],
    modes: ["strict"],
    content: mainlineCheckContent,
    source: "built-in",
    priority: 30,
    tags: ["主线", "检查"],
  }),
  normalizeUserSkill({
    id: "builtin:character-motivation",
    name: "人物动机",
    description: "用动机三角模型检查人物行为的内在驱动力，防止OOC和工具人。",
    kind: ["structure"],
    stages: ["planning", "review"],
    modes: ["standard", "strict"],
    content: characterMotivationContent,
    source: "built-in",
    priority: 30,
    tags: ["人物", "动机", "OOC检查"],
  }),
  normalizeUserSkill({
    id: "builtin:conflict-escalation",
    name: "冲突升级",
    description: "从五个层次构建冲突，设计升级路径，控制冲突节奏，确保章节有足够张力。",
    kind: ["structure"],
    stages: ["planning", "drafting"],
    modes: ["standard", "strict"],
    content: conflictEscalationContent,
    source: "built-in",
    priority: 25,
    tags: ["冲突", "张力", "节奏"],
  }),
  normalizeUserSkill({
    id: "builtin:foreshadowing-management",
    name: "伏笔管理",
    description: "系统管理伏笔的埋设、推进、提示和回收全生命周期，防止挖坑不填。",
    kind: ["structure", "review"],
    stages: ["planning", "review"],
    modes: ["strict"],
    content: foreshadowingManagementContent,
    source: "built-in",
    priority: 35,
    tags: ["伏笔", "线索", "回收"],
  }),
  normalizeUserSkill({
    id: "builtin:rhythm-check",
    name: "节奏检查",
    description: "诊断章节节奏问题，识别拖沓、塌陷、仓促等常见节奏病并给出治疗方案。",
    kind: ["review"],
    stages: ["review"],
    modes: ["strict"],
    content: rhythmCheckContent,
    source: "built-in",
    priority: 40,
    tags: ["节奏", "检查"],
  }),
  normalizeUserSkill({
    id: "builtin:ending-hook",
    name: "结尾钩子",
    description: "提供七种钩子类型和强度分级，根据章节类型选择最合适的结尾策略。",
    kind: ["structure", "planning"],
    stages: ["planning", "drafting"],
    modes: ["strict"],
    content: endingHookContent,
    source: "built-in",
    priority: 30,
    tags: ["钩子", "结尾", "悬念"],
  }),
  normalizeUserSkill({
    id: "builtin:plot-self-check",
    name: "剧情自检",
    description: "端到端综合检查：承接、主线、动机、冲突、伏笔、节奏、风格七项评分。",
    kind: ["review"],
    stages: ["review"],
    modes: ["standard", "strict"],
    content: plotSelfCheckContent,
    source: "built-in",
    priority: 45,
    tags: ["自检", "综合检查"],
  }),
  normalizeUserSkill({
    id: "builtin:basic-de-ai",
    name: "基础去AI味",
    description: "降低正文里的解释腔、总结腔、模板句、同义反复和无效热闹。",
    kind: ["style", "rewrite"],
    stages: ["rewrite", "output"],
    modes: ["fast", "standard", "strict"],
    content: ["输出前进行基础去AI味：","1. 删除“这说明、这意味着、由此可见”等替读者总结的句子","2. 减少段尾升华、机械排比和模板化转折","3. 对话不要替作者解释设定或心理","4. 压缩同义反复和无效热闹，空修饰落到具体动作，细节过不了三问就删","5. 保留原剧情、人设、视角和信息密度；不编新进展","6. 最终只输出正文，不说明已去AI味"].join("\\n"),
    source: "built-in",
  }),
  normalizeUserSkill({
    id: "builtin:review-revision",
    name: "审稿返修",
    description: "根据审稿发现的问题执行最小必要返修。",
    kind: ["review", "rewrite"],
    stages: ["review", "rewrite"],
    modes: ["standard", "strict"],
    content: ["返修时按以下顺序处理：","1. 先定位审稿指出的具体问题，不扩大到无关段落","2. 优先修复承接断裂、人物动机缺口、冲突不足和节奏塌陷","3. 保留已成立的剧情、设定、语气和伏笔","4. 每处修改都要服务审稿问题，不做额外润色","5. 返修后输出修正后的正文或修正片段"].join("\\n"),
    source: "built-in",
  }),
  normalizeUserSkill({
    id: "builtin:output-protocol",
    name: "正文输出协议",
    description: "确保最终输出只包含纯净的章节正文，严格排除分析、Skill说明、元信息等过程内容。",
    kind: ["output"],
    stages: ["output"],
    modes: ["fast", "standard", "strict"],
    content: outputProtocolContent,
    source: "built-in",
    priority: 10,
    tags: ["输出", "格式"],
  }),
  normalizeUserSkill({
    id: "builtin:setting-consistency",
    name: "设定一致性",
    description: "检查大纲、章纲和细纲里的规则、能力边界、信息公开度、代价限制和长期影响是否一致。",
    kind: ["knowledge", "review"],
    stages: ["planning", "review"],
    modes: ["standard", "strict"],
    content: settingConsistencyContent,
    source: "built-in",
    priority: 35,
    tags: ["设定", "规则", "能力体系"],
    categoryId: SKILL_ROUTE_CATEGORY_IDS.setting,
  }),
  normalizeUserSkill({
    id: "builtin:dialogue-design",
    name: "对话设计",
    description: "通过潜台词三层结构和节奏控制技巧，让对话既符合人物又推动剧情还充满张力。",
    kind: ["style", "structure"],
    stages: ["planning", "drafting"],
    modes: ["standard", "strict"],
    content: dialogueDesignContent,
    source: "built-in",
    priority: 35,
    tags: ["对话", "人物", "潜台词"],
  }),
  normalizeUserSkill({
    id: "builtin:emotion-rendering",
    name: "情绪渲染",
    description: "用四种情绪外化方式和节奏曲线，调动读者共情，让情绪表达有力量而不泛滥。",
    kind: ["style"],
    stages: ["drafting", "review"],
    modes: ["standard", "strict"],
    content: emotionRenderingContent,
    source: "built-in",
    priority: 40,
    tags: ["情绪", "氛围", "共情"],
  }),
]

/**
 * 进阶通用工艺扩展技能（9 条）：按需装载，不随新项目默认核心包自动落盘。
 */
const EXTENDED_BUILTIN_WRITING_SKILLS: UserSkill[] = [
  normalizeUserSkill({
    id: "builtin:post-revision-review",
    name: "返修后复审",
    description: "返修完成后检查问题是否闭环，避免新增回退。",
    kind: ["review", "output"],
    stages: ["review", "output"],
    modes: ["standard", "strict"],
    content: ["返修后复审检查：","1. 审稿指出的问题是否已经修到文本里","2. 修复是否引入新的人设、设定、时间线或伏笔冲突","3. 返修段落与前后文语气是否一致","4. 是否仍有解释腔、模板句或过程说明残留","5. 若复审通过，最终只输出正文，不输出复审清单"].join("\\n"),
    source: "built-in",
  }),
  normalizeUserSkill({
    id: "builtin:suspense-design",
    name: "悬念设计",
    description: "通过三个层级的悬念结构和藏三露一原则，系统设计信息释放节奏，制造持续的阅读张力。",
    kind: ["structure"],
    stages: ["planning", "drafting"],
    modes: ["strict"],
    content: suspenseDesignContent,
    source: "built-in",
    priority: 35,
    tags: ["悬念", "节奏", "钩子"],
  }),
  normalizeUserSkill({
    id: "builtin:character-intro",
    name: "人物出场",
    description: "通过四种出场方式和第一印象三要素，让人物首次出场就鲜明立体，同时为后续发展留足空间。",
    kind: ["style", "structure"],
    stages: ["planning", "drafting"],
    modes: ["standard", "strict"],
    content: characterIntroContent,
    source: "built-in",
    priority: 40,
    tags: ["人物", "出场", "第一印象"],
  }),
  normalizeUserSkill({
    id: "builtin:worldbuilding-implant",
    name: "世界观植入",
    description: "用五种植入方式将设定自然融入剧情，避免信息倾倒，让读者在不知不觉中理解世界规则。",
    kind: ["knowledge", "structure"],
    stages: ["planning", "drafting"],
    modes: ["standard", "strict"],
    content: worldbuildingImplantContent,
    source: "built-in",
    priority: 45,
    tags: ["世界观", "设定", "信息"],
  }),
  normalizeUserSkill({
    id: "builtin:faction-structure",
    name: "势力结构",
    description: "把组织、门派、家族、公司或官方机构设计成能持续制造资源、压力和剧情选择的结构。",
    kind: ["knowledge", "structure"],
    stages: ["planning"],
    modes: ["standard", "strict"],
    content: factionStructureContent,
    source: "built-in",
    priority: 35,
    tags: ["势力", "组织", "阵营"],
    categoryId: SKILL_ROUTE_CATEGORY_IDS.faction,
  }),
  normalizeUserSkill({
    id: "builtin:map-progression",
    name: "地图推进",
    description: "设计新地图、换地图和阶段地图，让环境、势力、规则、资源和冲突同步升级。",
    kind: ["knowledge", "structure"],
    stages: ["planning"],
    modes: ["standard", "strict"],
    content: mapProgressionContent,
    source: "built-in",
    priority: 35,
    tags: ["地图", "换地图", "势力"],
    categoryId: SKILL_ROUTE_CATEGORY_IDS.map,
  }),
  normalizeUserSkill({
    id: "builtin:scene-description",
    name: "场景描写",
    description: "从功能定位出发，运用五感层次描写法构建有画面感、有氛围、服务剧情的场景。",
    kind: ["style"],
    stages: ["drafting"],
    modes: ["standard", "strict"],
    content: sceneDescriptionContent,
    source: "built-in",
    priority: 45,
    tags: ["场景", "描写", "氛围"],
  }),
  normalizeUserSkill({
    id: "builtin:scene-transition",
    name: "转场过渡",
    description: "掌握五种转场类型和自然衔接技巧，让场景切换流畅不生硬，保持阅读节奏。",
    kind: ["structure"],
    stages: ["drafting"],
    modes: ["standard"],
    content: sceneTransitionContent,
    source: "built-in",
    priority: 55,
    tags: ["转场", "节奏", "衔接"],
  }),
  normalizeUserSkill({
    id: "builtin:quotable-lines",
    name: "金句设计",
    description: "四种金句类型和节制原则，创造有记忆点的台词，点题塑人，宁少勿滥。",
    kind: ["style", "output"],
    stages: ["drafting", "output"],
    modes: ["standard"],
    content: quotableLinesContent,
    source: "built-in",
    priority: 60,
    tags: ["金句", "台词", "记忆点"],
  }),
]

export type OptionalSkillPackId = "extended-core" | "genre-skillhub" | "web-novel-craft"

export interface OptionalSkillPackDefinition {
  readonly id: OptionalSkillPackId
  readonly name: string
  readonly description: string
  readonly skills: readonly UserSkill[]
}

/** 可选题材与进阶工艺扩展包注册表（按需安装，不随新项目默认注入 writing-skills.json）。 */
export const OPTIONAL_GENRE_SKILL_PACKS: readonly OptionalSkillPackDefinition[] = [
  {
    id: "extended-core",
    name: "进阶通用写作工艺包",
    description: "悬念设计、人物出场、世界观植入、势力结构、地图推进、场景描写、转场过渡、金句设计与返修复审（9 条）。",
    skills: EXTENDED_BUILTIN_WRITING_SKILLS,
  },
  {
    id: "genre-skillhub",
    name: "题材流派与专家技能包（SkillHub）",
    description: "男频/女频/短篇题材模板、大纲与世界观流派扩展技能（99 条）。",
    skills: DEFAULT_SKILL_HUB_SKILLS,
  },
  {
    id: "web-novel-craft",
    name: "网文专项技法指南包",
    description: "网文细分工艺与专项技法指南合集（51 条）。",
    skills: DEFAULT_WEB_NOVEL_CRAFT_SKILLS,
  },
]

export const ALL_OPTIONAL_WRITING_SKILLS: readonly UserSkill[] = [
  ...EXTENDED_BUILTIN_WRITING_SKILLS,
  ...DEFAULT_SKILL_HUB_SKILLS,
  ...DEFAULT_WEB_NOVEL_CRAFT_SKILLS,
]

/**
 * Phase 3 Wave 3C：按需异步加载可选扩展包完整 Markdown 正文（触发 lazy glob 独立 chunk，不打入主 JS bundle）。
 */
export async function loadOptionalSkillPackSkills(packId?: OptionalSkillPackId): Promise<UserSkill[]> {
  if (packId === "extended-core") return [...EXTENDED_BUILTIN_WRITING_SKILLS]
  if (packId === "genre-skillhub") return loadSkillHubSkills()
  if (packId === "web-novel-craft") return loadWebNovelCraftSkills()
  if (!packId) {
    const [hubSkills, craftSkills] = await Promise.all([
      loadSkillHubSkills(),
      loadWebNovelCraftSkills(),
    ])
    return [...EXTENDED_BUILTIN_WRITING_SKILLS, ...hubSkills, ...craftSkills]
  }
  return []
}

export function getBuiltinSkillIds(): Set<string> {
  return new Set(DEFAULT_BUILTIN_WRITING_SKILLS.map((s) => s.id))
}

const BUILTIN_WRITING_ID_PREFIX = "builtin:"

const DEFAULT_BUILTIN_WRITING_NAME_BY_ID = new Map<string, string>(
  [...DEFAULT_BUILTIN_WRITING_SKILLS, ...EXTENDED_BUILTIN_WRITING_SKILLS]
    .filter((skill) => skill.id.startsWith(BUILTIN_WRITING_ID_PREFIX))
    .map((skill) => [skill.id, skill.name]),
)

const DEFAULT_BUILTIN_WRITING_DESC_BY_ID = new Map<string, string>(
  [...DEFAULT_BUILTIN_WRITING_SKILLS, ...EXTENDED_BUILTIN_WRITING_SKILLS]
    .filter((skill) => skill.id.startsWith(BUILTIN_WRITING_ID_PREFIX))
    .map((skill) => [skill.id, skill.description]),
)

const BUILTIN_TAG_SLUG_BY_ZH: Readonly<Record<string, string>> = {
  衔接: "transition-link",
  承接: "continuity",
  计划: "plan",
  大纲: "outline",
  主线: "mainline",
  检查: "check",
  人物: "character",
  动机: "motivation",
  OOC检查: "ooc-check",
  冲突: "conflict",
  张力: "tension",
  节奏: "pacing",
  伏笔: "foreshadowing",
  线索: "clue",
  回收: "payoff",
  钩子: "hook",
  结尾: "ending",
  悬念: "suspense",
  自检: "self-check",
  综合检查: "comprehensive-check",
  输出: "output",
  格式: "format",
  出场: "entrance",
  第一印象: "first-impression",
  世界观: "worldbuilding",
  设定: "setting",
  信息: "information",
  规则: "rules",
  能力体系: "power-system",
  势力: "faction",
  组织: "organization",
  阵营: "camp",
  地图: "map",
  换地图: "map-switch",
  场景: "scene",
  描写: "description",
  氛围: "atmosphere",
  对话: "dialogue",
  潜台词: "subtext",
  转场: "scene-transition",
  情绪: "emotion",
  共情: "empathy",
  金句: "quotable-line",
  台词: "lines",
  记忆点: "memorable-moment",
}

type BuiltinSkillTranslateFn = (key: string, options?: { defaultValue?: string }) => string

/** 解析内置写作技能的本地化展示名（若已被用户改名或非内置种子则保留原名）。 */
export function resolveBuiltinWritingSkillDisplayName(
  skill: Pick<UserSkill, "id" | "name" | "source">,
  t: BuiltinSkillTranslateFn,
): string {
  if (skill.source !== "built-in" || !skill.id.startsWith(BUILTIN_WRITING_ID_PREFIX)) {
    return skill.name
  }
  const defaultName = DEFAULT_BUILTIN_WRITING_NAME_BY_ID.get(skill.id)
  if (!defaultName || skill.name !== defaultName) {
    return skill.name
  }
  const slug = skill.id.slice(BUILTIN_WRITING_ID_PREFIX.length)
  const key = `components.novelFinal.runtimeLabels.skillMeta.builtInWriting.${slug}`
  const translated = t(key, { defaultValue: skill.name })
  return !translated || translated === key ? skill.name : translated
}

/** 解析内置写作技能的本地化描述（若已被用户修改或非内置种子则保留原描述）。 */
export function resolveBuiltinWritingSkillDescription(
  skill: Pick<UserSkill, "id" | "description" | "source">,
  t: BuiltinSkillTranslateFn,
): string {
  if (skill.source !== "built-in" || !skill.id.startsWith(BUILTIN_WRITING_ID_PREFIX)) {
    return skill.description
  }
  const defaultDesc = DEFAULT_BUILTIN_WRITING_DESC_BY_ID.get(skill.id)
  if (!defaultDesc || skill.description !== defaultDesc) {
    return skill.description
  }
  const slug = skill.id.slice(BUILTIN_WRITING_ID_PREFIX.length)
  const key = `components.novelFinal.runtimeLabels.skillMeta.builtInWritingDescriptions.${slug}`
  const translated = t(key, { defaultValue: skill.description })
  return !translated || translated === key ? skill.description : translated
}

/** 解析内置写作技能标签的本地化展示文案（未知/自定义标签原样保留）。 */
export function resolveBuiltinSkillTagDisplayLabel(
  tag: string,
  t: BuiltinSkillTranslateFn,
): string {
  const slug = BUILTIN_TAG_SLUG_BY_ZH[tag]
  if (!slug) return tag
  const key = `components.novelFinal.runtimeLabels.skillMeta.builtInTags.${slug}`
  const translated = t(key, { defaultValue: tag })
  return !translated || translated === key ? tag : translated
}
