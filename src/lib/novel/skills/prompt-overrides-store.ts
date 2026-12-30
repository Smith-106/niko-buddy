/**
 * prompt-overrides-store.ts — 项目级提示词覆盖模板持久化与无 Key 变量渲染真源
 *
 * 持久化：`<projectPath>/.novel/prompt-overrides.json`（经 `createAtomicJsonStore` + Check #15 单写手约束）。
 * 约束边界：
 * - `loadPromptOverridesStore` 必须 fail-open：空 `projectPath`、文件缺失、损坏 JSON 或未 mock `@/commands/fs`
 *   测试环境下的读盘异常均捕获降级为空覆写，绝不阻断大纲/深章/审稿生产链路与存量测试；
 * - 无覆写或 `projectPath` 为空时，`resolvePromptOverrideTemplate` 直接调用并返回 `defaultRenderer()`，保证字节级一致；
 * - `renderPromptWithVariables` 为纯文本 `{{key}}` 占位符替换，零 `eval`、零 LLM、零 API Key 依赖。
 */

import { logger, toErrorMessage } from "@/lib/utils"
import { withProjectLock } from "../novel-locks"
import { createAtomicJsonStore } from "../projection-store"

export const PROMPT_OVERRIDES_VERSION = 1 as const

export type PromptOverrideId =
  | "outlineGeneration"
  | "outlineRefinementGeneration"
  | "deepChapterBrief"
  | "deepChapterDraft"
  | "deepChapterRevision"
  | "deepChapterExpansion"
  | "deepChapterFinalPolish"
  | "reviewChapterSystem"

export type PromptOverrideScene = "outline" | "deep" | "review"

export type PromptOverrideRuntimeStatus = "active" | "legacy"

export interface PromptOverrideVariableMeta {
  readonly name: string
  readonly description: string
  readonly sampleValue: string
}

export interface PromptOverrideDescriptor {
  readonly id: PromptOverrideId
  readonly scene: PromptOverrideScene
  readonly label: string
  readonly description: string
  /** 运行时消费状态：4 个历史 legacy 模板已下线，现行注册表全部为 active。 */
  readonly runtimeStatus: PromptOverrideRuntimeStatus
  /** legacy 兼容保留字段（现行 active 条目为 undefined）。 */
  readonly legacyNote?: string
  /** 深章阶段覆写严格拼在 `buildStableContextPrefix(outline, contextPrompt)` 之后，保持阶段二自动前缀缓存。 */
  readonly preservesStablePrefix: boolean
  /** 保存覆写时必须保留的核心占位符变量名（缺失将由 savePromptOverride 阻断抛错，防止静默丢失规则/正文）。 */
  readonly requiredVariables: readonly string[]
  readonly variables: readonly PromptOverrideVariableMeta[]
  readonly defaultSampleVariables: Readonly<Record<string, string>>
  readonly defaultTemplate: string
}

export interface PromptOverrideEntry {
  readonly template: string
  readonly updatedAt: string
}

export interface PromptOverridesStore {
  readonly version: 1
  readonly updatedAt: string
  readonly overrides: Partial<Record<PromptOverrideId, PromptOverrideEntry>>
}

export interface PromptOverrideWriteOptions {
  readonly now?: () => string
}

export type PromptTemplateVariables = Readonly<Record<string, string | number | boolean | null | undefined>>

function defaultNowIso(): string {
  return new Date().toISOString()
}

function buildSampleVariables(
  variables: readonly PromptOverrideVariableMeta[],
): Readonly<Record<string, string>> {
  const result: Record<string, string> = {}
  for (const item of variables) {
    result[item.name] = item.sampleValue
  }
  return result
}

function createDescriptor(
  descriptor: Omit<PromptOverrideDescriptor, "defaultSampleVariables">,
): PromptOverrideDescriptor {
  return {
    ...descriptor,
    defaultSampleVariables: buildSampleVariables(descriptor.variables),
  }
}

export const PROMPT_OVERRIDE_DESCRIPTORS: readonly PromptOverrideDescriptor[] = [
  createDescriptor({
    id: "outlineGeneration",
    scene: "outline",
    label: "总大纲生成",
    description: "根据题材、规模、核心设定与项目记忆生成整本小说大纲。",
    runtimeStatus: "active",
    preservesStablePrefix: false,
    requiredVariables: ["genre", "premise"],
    variables: [
      { name: "genre", description: "小说题材/流派", sampleValue: "玄幻" },
      { name: "scale", description: "篇幅规模", sampleValue: "长篇" },
      { name: "premise", description: "核心设定/一句话梗概", sampleValue: "少年守墓人继承残缺宗门族谱" },
      { name: "context", description: "格式化的已有故事记忆与设定上下文", sampleValue: "主角林渊，暂居青石镇旧祠堂。" },
      { name: "languageDirective", description: "输出语言指令", sampleValue: "REMINDER: Output in Chinese." },
    ],
    defaultTemplate: [
      "请为以下小说生成大纲：",
      "",
      "类型：{{genre}}",
      "规模：{{scale}}",
      "核心设定：{{premise}}",
      "",
      "已有故事记忆与项目资料（如果有）：",
      "{{context}}",
      "",
      "{{languageDirective}}",
      "",
      "请按审核表输出 Markdown。下列二级标题必须原样出现，不要改名：",
      "## 本卷目标",
      "写这一卷要达成的结果，以及谁挡住它。",
      "## 爽点节奏",
      "写这一卷的爽点落在哪些章。",
      "## 情绪弧线",
      "写情绪从哪里起、在哪里沉、在哪里抬。",
      "## 人物弧线",
      "写主要人物的动机、关系变化，和这一卷结束时的状态。",
      "## 伏笔布局",
      "用表格，列必须是：| ID | 内容 | 优先级 | 预计回收时机 |",
      "每一行的预计回收时机都要写成具体章节，不能空，不能写占位符。",
      "## 关键反转",
      "写这一卷的反转：之前读者以为什么，实际是什么。",
      "## 章节定位",
      "用表格，列必须是：| 章 | 定位 | 压力级 | 情绪强度 | 说明 |",
      "定位只能是：开场、发展、铺垫、转折、高潮、收束。压力级写 1 到 5 的整数，情绪强度写 1 到 10 的整数。每一章一行。",
      "每一章在表格之外再写四行：本章目标、冲突、转折、章尾钩子。",
      "人物设定要写姓名、性格、动机、人物弧线和关键关系。",
      "世界观要写规则、限制、代价、势力和重要地点。",
    ].join("\n"),
  }),
  createDescriptor({
    id: "outlineRefinementGeneration",
    scene: "outline",
    label: "大纲细化生成",
    description: "基于已有大纲和项目记忆细化指定类型的大纲设定文件。",
    runtimeStatus: "active",
    preservesStablePrefix: false,
    requiredVariables: ["outlineContext", "userRequest"],
    variables: [
      { name: "outlineContext", description: "已有大纲与项目记忆", sampleValue: "## 已有大纲\n第一卷：青石镇风云" },
      { name: "sectionHints", description: "当前细化分节的字段与结构要求", sampleValue: "本次只生成：人物小传\n补充动机、弧线与当前状态。" },
      { name: "userRequest", description: "用户本次细化指令", sampleValue: "细化主角与师妹的关系张力" },
      { name: "sectionTitle", description: "当前分节标题", sampleValue: "人物小传" },
      { name: "sectionKey", description: "分节键名", sampleValue: "characterBriefs" },
      { name: "languageDirective", description: "输出语言指令", sampleValue: "REMINDER: Output in Chinese." },
    ],
    defaultTemplate: [
      "请基于已有大纲和项目记忆，生成指定类型的小说设定文件（{{sectionTitle}} / {{sectionKey}}）。",
      "",
      "硬性约束：",
      "1. 已有大纲、人物状态、角色认知、伏笔状态、时间线、正史规则和项目记忆都是最高优先级，不得推翻。",
      "2. 本次用户要求只能用于补充、聚焦和完善，不得改写既定主线和核心设定。",
      "3. 如果信息不足，只能做最小必要补完，且必须与现有设定兼容。",
      "4. 只输出正文 Markdown，不要输出 JSON、代码块、解释、前言或额外说明。",
      "",
      "{{languageDirective}}",
      "",
      "已有大纲与项目记忆：",
      "{{outlineContext}}",
      "",
      "本次细化重点：",
      "{{userRequest}}",
      "",
      "{{sectionHints}}",
    ].join("\n"),
  }),
  createDescriptor({
    id: "deepChapterBrief",
    scene: "deep",
    label: "深章阶段 2：写作任务书",
    description: "在稳定前缀（大纲+上下文包）之后生成本章结构化写作任务书。",
    runtimeStatus: "active",
    preservesStablePrefix: true,
    requiredVariables: ["userRequest", "chapterNumber"],
    variables: [
      { name: "chapterTargetLine", description: "目标章节声明行", sampleValue: "目标章节：第3章" },
      { name: "chapterNumber", description: "章节序号", sampleValue: "3" },
      { name: "userRequest", description: "用户本章请求", sampleValue: "写第3章：祠堂对峙与线索显露" },
      { name: "lengthBoundary", description: "字数目标边界说明", sampleValue: "目标约 3000 字；低于 2200 字视为正文初稿未完成。" },
      { name: "targetChars", description: "目标字数", sampleValue: "3000" },
      { name: "minChars", description: "最低字数", sampleValue: "2200" },
      { name: "goldenThreeChapter", description: "黄金三章附加要求（可空）", sampleValue: "" },
      { name: "planBlueprint", description: "用户/模型章节计划段（可空）", sampleValue: "" },
    ],
    defaultTemplate: [
      "[TASK_BRIEF_MARKER]",
      "",
      "你是小说写作任务规划助手。",
      "请基于上述上下文输出一份写作任务书，供后续创作使用。",
      "",
      "硬性要求：",
      "1. 只输出任务书，不要写故事片段。",
      "2. 必须列出本章必须完成、禁止违背、角色状态、伏笔推进、结尾钩子。",
      "3. 章节契约 machine-readable 段（必须原样输出，供写后核对自动解析）：用【章节契约】行开头，随后逐行输出——必须节拍：… / 禁区：… / 连贯核对：…，方向提示行（情绪主色/兑现点/钩子目标）有则输出、无则省略，末行固定为方向提示豁免声明。",
      "4. 如果上下文不足，写明缺失项，并给出最小补全方向。",
      "5. 后续正文必须按完整章节规划，{{lengthBoundary}}（目标 {{targetChars}} 字，最低 {{minChars}} 字）。",
      "6. 任务书必须规划足够的场景推进、冲突升级、人物互动、细节描写和结尾钩子，避免只写一个短场景。",
      "7. 方向提示（情绪主色/兑现点/钩子目标）不是机械打卡项：自然节奏与契约细项冲突时优先保证章节成立，并在任务书末尾以“取舍说明：”行写明取舍。",
      "",
      "{{chapterTargetLine}}",
      "TARGET_CHAPTER_NUMBER: {{chapterNumber}}",
      "用户请求：{{userRequest}}",
      "{{goldenThreeChapter}}",
      "{{planBlueprint}}",
    ].join("\n"),
  }),
  createDescriptor({
    id: "deepChapterDraft",
    scene: "deep",
    label: "深章阶段 3：正文初稿",
    description: "在稳定前缀之后结合写作任务书起草章节正文。",
    runtimeStatus: "active",
    preservesStablePrefix: true,
    requiredVariables: ["userRequest", "taskBrief"],
    variables: [
      { name: "chapterTargetLine", description: "目标章节声明行", sampleValue: "目标章节：第3章" },
      { name: "chapterNumber", description: "章节序号", sampleValue: "3" },
      { name: "chapterTitleLine", description: "章节标题开关要求", sampleValue: "正文第一行必须是章节标题，格式为：# 第X章 标题名（标题4-12字，概括本章核心内容）。" },
      { name: "lengthBoundary", description: "字数目标边界说明", sampleValue: "目标参考约 3000 字（参考上沿 3500 字，仅为推荐参考值、非硬性上限）；低于 2200 字视为正文初稿明显过短未写完。" },
      { name: "targetChars", description: "推荐参考目标字数", sampleValue: "3000" },
      { name: "minChars", description: "最低字数提醒线", sampleValue: "2200" },
      { name: "draftMaxChars", description: "单章推荐参考字数上沿（非硬性上限）", sampleValue: "3500" },
      { name: "userRequest", description: "用户本章请求", sampleValue: "写第3章：祠堂对峙" },
      { name: "goldenThreeChapter", description: "黄金三章附加要求（可空）", sampleValue: "" },
      { name: "planBlueprint", description: "章节计划段（可空）", sampleValue: "" },
      { name: "taskBrief", description: "阶段 2 生成的写作任务书", sampleValue: "【章节契约】\n必须节拍：推门入祠、发现族谱缺页。" },
    ],
    defaultTemplate: [
      "[DRAFT_STAGE_MARKER]",
      "",
      "你是专业小说正文写作助手。",
      "请严格根据上述上下文和下方写作任务书起草章节正文。",
      "",
      "输出要求：",
      "1. 只输出可直接保存到章节库的小说正文。",
      "2. {{chapterTitleLine}}",
      "3. {{lengthBoundary}}（推荐参考 {{targetChars}} 字，参考上沿 {{draftMaxChars}} 字非硬性上限；仅低于 {{minChars}} 字视为明显过短未写完，严禁为凑/压字数删改有效剧情）。",
      "",
      "{{chapterTargetLine}}",
      "TARGET_CHAPTER_NUMBER: {{chapterNumber}}",
      "用户请求：{{userRequest}}",
      "{{goldenThreeChapter}}",
      "{{planBlueprint}}",
      "",
      "写作任务书：",
      "{{taskBrief}}",
    ].join("\n"),
  }),
  createDescriptor({
    id: "deepChapterRevision",
    scene: "deep",
    label: "深章阶段 5：审稿返修",
    description: "在稳定前缀之后按审稿问题返修章节正文。",
    runtimeStatus: "active",
    preservesStablePrefix: true,
    requiredVariables: ["reviewIssues", "draftContent"],
    variables: [
      { name: "chapterTargetLine", description: "目标章节声明行", sampleValue: "目标章节：第3章" },
      { name: "chapterNumber", description: "章节序号", sampleValue: "3" },
      { name: "chapterTitleLine", description: "章节标题开关要求", sampleValue: "正文第一行必须是章节标题。" },
      { name: "userRequest", description: "用户本章请求", sampleValue: "写第3章" },
      { name: "goldenThreeChapter", description: "黄金三章附加要求（可空）", sampleValue: "" },
      { name: "taskBrief", description: "写作任务书", sampleValue: "必须节拍：祠堂对峙" },
      { name: "reviewIssues", description: "格式化的审稿问题列表", sampleValue: "1. [error] 人物认知越界：主角提前知道了暗格位置。" },
      { name: "draftContent", description: "待返修的初稿正文", sampleValue: "林渊直接走到暗格前……" },
    ],
    defaultTemplate: [
      "[REVISION_STAGE_MARKER]",
      "",
      "你是小说正文返修助手。",
      "请根据审稿问题返修章节正文。",
      "",
      "硬性要求：",
      "1. 只输出返修后的小说正文。",
      "2. {{chapterTitleLine}}",
      "3. 优先修复审稿指出的问题，不要无关改写。",
      "",
      "{{chapterTargetLine}}",
      "TARGET_CHAPTER_NUMBER: {{chapterNumber}}",
      "用户请求：{{userRequest}}",
      "{{goldenThreeChapter}}",
      "",
      "写作任务书：",
      "{{taskBrief}}",
      "",
      "审稿问题：",
      "{{reviewIssues}}",
      "",
      "原始初稿：",
      "{{draftContent}}",
    ].join("\n"),
  }),
  createDescriptor({
    id: "deepChapterExpansion",
    scene: "deep",
    label: "深章阶段 3：过短扩写",
    description: "在稳定前缀之后对字数不足的初稿扩写补足。",
    runtimeStatus: "active",
    preservesStablePrefix: true,
    requiredVariables: ["currentContent"],
    variables: [
      { name: "chapterTargetLine", description: "目标章节声明行", sampleValue: "目标章节：第3章" },
      { name: "chapterNumber", description: "章节序号", sampleValue: "3" },
      { name: "chapterTitleLine", description: "章节标题开关要求", sampleValue: "正文第一行必须是章节标题。" },
      { name: "lengthBoundary", description: "字数目标边界说明", sampleValue: "目标约 3000 字；低于 2200 字视为正文初稿未完成。" },
      { name: "targetChars", description: "目标字数", sampleValue: "3000" },
      { name: "minChars", description: "最低字数", sampleValue: "2200" },
      { name: "userRequest", description: "用户本章请求", sampleValue: "写第3章" },
      { name: "goldenThreeChapter", description: "黄金三章附加要求（可空）", sampleValue: "" },
      { name: "taskBrief", description: "写作任务书", sampleValue: "必须节拍：祠堂对峙" },
      { name: "currentContent", description: "当前过短的正文草稿", sampleValue: "雨夜中，他推开了门。" },
    ],
    defaultTemplate: [
      "[EXPANSION_STAGE_MARKER]",
      "",
      "你是小说正文扩写补足助手。",
      "当前章节正文明显过短，请在不推翻已有内容的前提下扩写补足为完整章节。",
      "",
      "硬性要求：",
      "1. 只输出扩写补足后的完整小说正文。",
      "2. {{chapterTitleLine}}",
      "3. {{lengthBoundary}}（目标 {{targetChars}} 字，最低 {{minChars}} 字）。",
      "",
      "{{chapterTargetLine}}",
      "TARGET_CHAPTER_NUMBER: {{chapterNumber}}",
      "用户请求：{{userRequest}}",
      "{{goldenThreeChapter}}",
      "",
      "写作任务书：",
      "{{taskBrief}}",
      "",
      "当前过短正文：",
      "{{currentContent}}",
    ].join("\n"),
  }),
  createDescriptor({
    id: "deepChapterFinalPolish",
    scene: "deep",
    label: "深章阶段 7：终审去 AI 味",
    description: "在稳定前缀之后对章节执行最终质检与去 AI 味润色。",
    runtimeStatus: "active",
    preservesStablePrefix: true,
    requiredVariables: ["deAiRules", "currentContent"],
    variables: [
      { name: "chapterTargetLine", description: "目标章节声明行", sampleValue: "目标章节：第3章" },
      { name: "chapterNumber", description: "章节序号", sampleValue: "3" },
      { name: "chapterTitleLine", description: "章节标题开关要求", sampleValue: "正文第一行必须是章节标题。" },
      { name: "deAiRules", description: "生效的去 AI 味规则正文", sampleValue: "减少总结腔、模板句与空泛心理总结。" },
      { name: "genreFragment", description: "流派基线微调片段（可空）", sampleValue: "" },
      { name: "userRequest", description: "用户本章请求", sampleValue: "写第3章" },
      { name: "goldenThreeChapter", description: "黄金三章附加要求（可空）", sampleValue: "" },
      { name: "taskBrief", description: "写作任务书", sampleValue: "必须节拍：祠堂对峙" },
      { name: "currentContent", description: "待润色的章节正文", sampleValue: "雨声打在青石板上，林渊停住脚步。" },
    ],
    defaultTemplate: [
      "[FINAL_POLISH_STAGE_MARKER]",
      "",
      "你是小说正文最终质检与去AI味助手。",
      "请对二次审查/返修后的章节做最后一遍简单审查，并进行去AI味处理。",
      "",
      "处理目标：",
      "1. 检查是否存在明显复读、循环段落、前后矛盾、解释腔和机械套话。",
      "2. {{chapterTitleLine}}",
      "3. 只输出最终可保存的小说正文，不要输出审查报告、解释或修改说明。",
      "",
      "{{deAiRules}}",
      "{{genreFragment}}",
      "",
      "{{chapterTargetLine}}",
      "TARGET_CHAPTER_NUMBER: {{chapterNumber}}",
      "用户请求：{{userRequest}}",
      "{{goldenThreeChapter}}",
      "",
      "写作任务书：",
      "{{taskBrief}}",
      "",
      "待最终简单审查与去AI味正文：",
      "{{currentContent}}",
    ].join("\n"),
  }),
  createDescriptor({
    id: "reviewChapterSystem",
    scene: "review",
    label: "章节审稿系统提示词",
    description: "章节连贯性审稿（reviewChapter）发送给模型的 systemPrompt。",
    runtimeStatus: "active",
    preservesStablePrefix: false,
    requiredVariables: ["langReminder"],
    variables: [
      {
        name: "langReminder",
        description: "输出语言约束提醒",
        sampleValue: "REMINDER: All output must be in Simplified Chinese. Do not use any other language.",
      },
    ],
    defaultTemplate: [
      "你是一个专业的小说审稿编辑。你的任务是检查章节内容是否存在连贯性问题。",
      "请在一次回复里先完成分阶段审查分析，再在最后只输出最终审查 JSON 对象（{\"issues\": [...]}），JSON 之外不要有多余内容。",
      "{{langReminder}}",
    ].join("\n"),
  }),
]

export const PROMPT_OVERRIDE_IDS: readonly PromptOverrideId[] = PROMPT_OVERRIDE_DESCRIPTORS.map(
  (descriptor) => descriptor.id,
)

const PROMPT_OVERRIDE_ID_SET = new Set<string>(PROMPT_OVERRIDE_IDS)
const DESCRIPTOR_BY_ID = new Map<PromptOverrideId, PromptOverrideDescriptor>(
  PROMPT_OVERRIDE_DESCRIPTORS.map((descriptor) => [descriptor.id, descriptor]),
)

export function isPromptOverrideId(value: string): value is PromptOverrideId {
  return PROMPT_OVERRIDE_ID_SET.has(value)
}

export function getPromptOverrideDescriptor(id: string): PromptOverrideDescriptor | undefined {
  if (!isPromptOverrideId(id)) return undefined
  return DESCRIPTOR_BY_ID.get(id)
}

export function listPromptOverrideDescriptors(): readonly PromptOverrideDescriptor[] {
  return PROMPT_OVERRIDE_DESCRIPTORS
}

export function createEmptyPromptOverridesStore(): PromptOverridesStore {
  return {
    version: PROMPT_OVERRIDES_VERSION,
    updatedAt: "",
    overrides: {},
  }
}

/** 规范化任意 JSON 载荷，过滤未知键与空白模板，避免跨测试 mock 或旧结构误触发覆写。 */
export function normalizePromptOverridesStore(raw: unknown): PromptOverridesStore {
  if (!raw || typeof raw !== "object") {
    return createEmptyPromptOverridesStore()
  }
  const rec = raw as Record<string, unknown>
  const updatedAt = typeof rec.updatedAt === "string" ? rec.updatedAt.trim() : ""
  const rawOverrides = rec.overrides && typeof rec.overrides === "object"
    ? (rec.overrides as Record<string, unknown>)
    : null
  const overrides: Partial<Record<PromptOverrideId, PromptOverrideEntry>> = {}
  if (rawOverrides) {
    for (const id of PROMPT_OVERRIDE_IDS) {
      const candidate = rawOverrides[id]
      if (!candidate || typeof candidate !== "object") continue
      const entryRec = candidate as Record<string, unknown>
      if (typeof entryRec.template !== "string" || !entryRec.template.trim()) continue
      overrides[id] = {
        template: entryRec.template,
        updatedAt: typeof entryRec.updatedAt === "string" ? entryRec.updatedAt : "",
      }
    }
  }
  return {
    version: PROMPT_OVERRIDES_VERSION,
    updatedAt,
    overrides,
  }
}

const promptOverridesAtomicStore = createAtomicJsonStore<PromptOverridesStore>(
  "prompt-overrides.json",
  createEmptyPromptOverridesStore,
)

/**
 * fail-open 读取 `<projectPath>/.novel/prompt-overrides.json`。
 * 空项目路径、文件缺失、损坏 JSON 或读写异常一律降级为空覆写，不阻塞生产与单测链路。
 */
export async function loadPromptOverridesStore(projectPath: string): Promise<PromptOverridesStore> {
  const trimmedProjectPath = projectPath.trim()
  if (!trimmedProjectPath) {
    return createEmptyPromptOverridesStore()
  }
  try {
    const loaded = await promptOverridesAtomicStore.load(trimmedProjectPath)
    return normalizePromptOverridesStore(loaded)
  } catch (err) {
    logger.warn("prompt-overrides", `load prompt overrides failed, fallback to empty: ${toErrorMessage(err)}`)
    return createEmptyPromptOverridesStore()
  }
}

/** 检测提示词覆写模板缺失的必备占位符变量名（空数组表示通过）。 */
export function findMissingRequiredVariables(
  promptId: PromptOverrideId,
  template: string,
): string[] {
  const descriptor = DESCRIPTOR_BY_ID.get(promptId)
  if (!descriptor || descriptor.requiredVariables.length === 0) return []
  const present = new Set<string>()
  for (const match of template.matchAll(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g)) {
    if (match[1]) present.add(match[1])
  }
  return descriptor.requiredVariables.filter((name) => !present.has(name))
}

/** 校验非空项目、非空白模板及必备占位符后，在项目级写锁保护下原子保存指定提示词覆写至 `.novel/prompt-overrides.json`。 */
export async function savePromptOverride(
  projectPath: string,
  promptId: PromptOverrideId,
  template: string,
  options?: PromptOverrideWriteOptions,
): Promise<PromptOverridesStore> {
  const trimmedProjectPath = projectPath.trim()
  if (!trimmedProjectPath) {
    throw new Error("缺少项目路径，无法保存提示词覆盖")
  }
  if (!isPromptOverrideId(promptId)) {
    throw new Error(`不支持的提示词覆盖标识：${String(promptId)}`)
  }
  if (!template.trim()) {
    throw new Error("提示词覆盖模板不能为空白")
  }
  const missingRequired = findMissingRequiredVariables(promptId, template)
  if (missingRequired.length > 0) {
    throw new Error(
      `提示词覆盖模板（${promptId}）缺少必备占位符：${missingRequired.map((name) => `{{${name}}}`).join("、")}`,
    )
  }
  // STD-W4-04: 外层项目写锁包住 RMW，createAtomicJsonStore 内无锁，不会产生嵌套锁死锁。
  return withProjectLock(`prompt-overrides:${trimmedProjectPath}`, async () => {
    // DEF-043: RMW 写路径严格读盘，禁止损坏/不可读时静默回退空覆写并抹掉其余提示词覆盖。
    const current = normalizePromptOverridesStore(
      await promptOverridesAtomicStore.load(trimmedProjectPath),
    )
    const now = (options?.now ?? defaultNowIso)()
    const next: PromptOverridesStore = {
      version: PROMPT_OVERRIDES_VERSION,
      updatedAt: now,
      overrides: {
        ...current.overrides,
        [promptId]: {
          template,
          updatedAt: now,
        },
      },
    }
    await promptOverridesAtomicStore.save(trimmedProjectPath, next)
    return next
  })
}

/** 在项目级写锁保护下移除指定提示词覆写并原子回写 `.novel/prompt-overrides.json`。 */
export async function resetPromptOverride(
  projectPath: string,
  promptId: PromptOverrideId,
  options?: PromptOverrideWriteOptions,
): Promise<PromptOverridesStore> {
  const trimmedProjectPath = projectPath.trim()
  if (!trimmedProjectPath) {
    throw new Error("缺少项目路径，无法重置提示词覆盖")
  }
  if (!isPromptOverrideId(promptId)) {
    throw new Error(`不支持的提示词覆盖标识：${String(promptId)}`)
  }
  return withProjectLock(`prompt-overrides:${trimmedProjectPath}`, async () => {
    // DEF-043: RMW 写路径严格读盘，禁止损坏/不可读时静默回退空覆写并抹掉其余提示词覆盖。
    const current = normalizePromptOverridesStore(
      await promptOverridesAtomicStore.load(trimmedProjectPath),
    )
    const now = (options?.now ?? defaultNowIso)()
    const nextOverrides = { ...current.overrides }
    delete nextOverrides[promptId]
    const next: PromptOverridesStore = {
      version: PROMPT_OVERRIDES_VERSION,
      updatedAt: now,
      overrides: nextOverrides,
    }
    await promptOverridesAtomicStore.save(trimmedProjectPath, next)
    return next
  })
}

/** 纯文本 `{{key}}` 占位符替换（零 `eval`，未声明的变量占位符保持原样以便用户自查）。 */
export function renderPromptWithVariables(
  template: string,
  variables: PromptTemplateVariables = {},
): string {
  return template.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (match, key: string) => {
    if (!Object.prototype.hasOwnProperty.call(variables, key)) {
      return match
    }
    const value = variables[key]
    if (value === undefined || value === null) {
      return ""
    }
    return String(value)
  })
}

/** 同步应用已加载 store 中的覆写；无覆写或空白覆写直接返回 `defaultRenderer()`，保证字节级一致。 */
export function applyPromptOverride(
  store: PromptOverridesStore,
  promptId: PromptOverrideId,
  variables: PromptTemplateVariables,
  defaultRenderer: () => string,
): string {
  const entry = store.overrides[promptId]
  if (!entry || !entry.template.trim()) {
    return defaultRenderer()
  }
  return renderPromptWithVariables(entry.template, variables)
}

/** 读取并解析指定提示词覆写；空 `projectPath` 或无覆写时直接返回 `defaultRenderer()`（零变更）。 */
export async function resolvePromptOverrideTemplate(
  projectPath: string,
  promptId: PromptOverrideId,
  variables: PromptTemplateVariables,
  defaultRenderer: () => string,
): Promise<string> {
  if (!projectPath.trim()) {
    return defaultRenderer()
  }
  const store = await loadPromptOverridesStore(projectPath)
  return applyPromptOverride(store, promptId, variables, defaultRenderer)
}
