// SPDX-License-Identifier: MIT
// Milkdown `/` 斜杠命令引擎：24 类网文创作/Markdown/公式/双链/审校指令，接入 pinyin-pro 模糊检索。

import i18n from "@/i18n"
import { filterByPinyin, type PinyinSearchCandidate } from "@/lib/pinyin-matcher"

export type SlashCommandCategory =
  | "structure"
  | "narrative"
  | "worldbuilding"
  | "formatting"
  | "review"

export interface SlashCommandItem extends PinyinSearchCandidate {
  readonly id: string
  readonly category: SlashCommandCategory
  readonly labelKey: string
  readonly descriptionKey: string
  readonly defaultLabel: string
  readonly defaultDescription: string
  readonly shortcutHint: string
  readonly snippet: string
  readonly cursorOffset?: number
  readonly aliases: readonly string[]
  readonly keywords: readonly string[]
}

export interface SlashTriggerMatch {
  readonly triggerStart: number
  readonly triggerEnd: number
  readonly query: string
}

export interface SlashApplyResult {
  readonly nextText: string
  readonly nextCursor: number
  readonly insertedCommandId: string
}

export interface SlashMenuState {
  readonly open: boolean
  readonly query: string
  readonly triggerStart: number
  readonly triggerEnd: number
  readonly activeIndex: number
  readonly activeCategory: SlashCommandCategory | "all"
  readonly items: readonly ResolvedSlashCommand[]
}

export interface ResolvedSlashCommand extends SlashCommandItem {
  readonly label: string
  readonly description: string
  readonly score: number
}

export const SLASH_CATEGORY_ORDER: readonly SlashCommandCategory[] = [
  "structure",
  "narrative",
  "worldbuilding",
  "formatting",
  "review",
] as const

const SLASH_COMMAND_CATALOG: readonly SlashCommandItem[] = [
  {
    id: "heading-1",
    category: "structure",
    label: "一级标题",
    labelKey: "editor.slashPalette.cmdHeading1",
    descriptionKey: "editor.slashPalette.cmdHeading1Desc",
    defaultLabel: "一级标题",
    defaultDescription: "插入章节或卷名主标题 (# )",
    shortcutHint: "# ",
    snippet: "# ",
    aliases: ["h1", "title", "biaoti", "yiji"],
    keywords: ["heading", "chapter", "标题", "章节"],
  },
  {
    id: "heading-2",
    category: "structure",
    label: "二级标题",
    labelKey: "editor.slashPalette.cmdHeading2",
    descriptionKey: "editor.slashPalette.cmdHeading2Desc",
    defaultLabel: "二级标题",
    defaultDescription: "插入场景小节标题 (## )",
    shortcutHint: "## ",
    snippet: "## ",
    aliases: ["h2", "section", "erji"],
    keywords: ["heading", "subtitle", "小节", "场景"],
  },
  {
    id: "heading-3",
    category: "structure",
    label: "三级标题",
    labelKey: "editor.slashPalette.cmdHeading3",
    descriptionKey: "editor.slashPalette.cmdHeading3Desc",
    defaultLabel: "三级标题",
    defaultDescription: "插入子条目或设定分节 (### )",
    shortcutHint: "### ",
    snippet: "### ",
    aliases: ["h3", "sanji"],
    keywords: ["heading", "subsection", "子节"],
  },
  {
    id: "scene-break",
    category: "structure",
    label: "场景分隔线",
    labelKey: "editor.slashPalette.cmdSceneBreak",
    descriptionKey: "editor.slashPalette.cmdSceneBreakDesc",
    defaultLabel: "场景分隔线",
    defaultDescription: "插入空行与水平场景切换分隔线",
    shortcutHint: "---",
    snippet: "\n---\n\n",
    aliases: ["hr", "divider", "changjing", "fenge"],
    keywords: ["scene", "break", "分隔", "转场"],
  },
  {
    id: "chapter-header-template",
    category: "structure",
    label: "标准章节头模板",
    labelKey: "editor.slashPalette.cmdChapterHeader",
    descriptionKey: "editor.slashPalette.cmdChapterHeaderDesc",
    defaultLabel: "标准章节头模板",
    defaultDescription: "插入含时间/地点/POV 锚点的章节起手模板",
    shortcutHint: "ch-tpl",
    snippet: "# 第  章 \n\n> 时间：｜地点：｜POV：\n\n",
    cursorOffset: 4,
    aliases: ["chapter", "zhangjie", "moban"],
    keywords: ["template", "pov", "章节模板", "开头"],
  },
  {
    id: "dialogue-exchange",
    category: "narrative",
    label: "双人对手戏对白",
    labelKey: "editor.slashPalette.cmdDialogue",
    descriptionKey: "editor.slashPalette.cmdDialogueDesc",
    defaultLabel: "双人对手戏对白",
    defaultDescription: "插入标准中文双引号对话与动作锚点结构",
    shortcutHint: "“”",
    snippet: "“”\n\n“”",
    cursorOffset: 1,
    aliases: ["duibai", "dialogue", "talk", "say"],
    keywords: ["speech", "quote", "对白", "台词"],
  },
  {
    id: "inner-monologue",
    category: "narrative",
    label: "心理独白块",
    labelKey: "editor.slashPalette.cmdMonologue",
    descriptionKey: "editor.slashPalette.cmdMonologueDesc",
    defaultLabel: "心理独白块",
    defaultDescription: "插入克制的内心观察与潜台词段落框架",
    shortcutHint: "inner",
    snippet: "> *内心潜台词：*\n\n",
    cursorOffset: 9,
    aliases: ["xinli", "dubai", "thought", "monologue"],
    keywords: ["psychology", "inner", "心理", "潜台词"],
  },
  {
    id: "action-closeup",
    category: "narrative",
    label: "动作与感官特写",
    labelKey: "editor.slashPalette.cmdActionCloseup",
    descriptionKey: "editor.slashPalette.cmdActionCloseupDesc",
    defaultLabel: "动作与感官特写",
    defaultDescription: "插入以具体动词和五感细节驱动的短句群锚点",
    shortcutHint: "action",
    snippet: "<!-- 感官特写：聚焦动作/触觉/声音，避免抽象总结 -->\n",
    aliases: ["dongzuo", "texie", "sensory", "action"],
    keywords: ["show-dont-tell", "动作", "五感", "特写"],
  },
  {
    id: "chapter-hook",
    category: "narrative",
    label: "章末追读钩子",
    labelKey: "editor.slashPalette.cmdChapterHook",
    descriptionKey: "editor.slashPalette.cmdChapterHookDesc",
    defaultLabel: "章末追读钩子",
    defaultDescription: "插入章末悬念或信息翻转锚点注释",
    shortcutHint: "hook",
    snippet: "\n<!-- HOOK: 悬念/反转/追读牵引点 -->\n",
    aliases: ["gouzi", "hook", "cliffhanger", "xuannian"],
    keywords: ["ending", "suspense", "钩子", "悬念"],
  },
  {
    id: "scene-beat-card",
    category: "narrative",
    label: "场景节拍卡",
    labelKey: "editor.slashPalette.cmdSceneBeat",
    descriptionKey: "editor.slashPalette.cmdSceneBeatDesc",
    defaultLabel: "场景节拍卡",
    defaultDescription: "插入目标-阻碍-转折-代价四拍结构草稿",
    shortcutHint: "beat",
    snippet: "### 场景节拍\n- **目标**：\n- **阻碍**：\n- **转折**：\n- **代价/后果**：\n\n",
    cursorOffset: 17,
    aliases: ["jiepai", "beat", "scene-beat"],
    keywords: ["conflict", "pacing", "节拍", "冲突"],
  },
  {
    id: "wikilink-ref",
    category: "worldbuilding",
    label: "双链实体引用",
    labelKey: "editor.slashPalette.cmdWikilink",
    descriptionKey: "editor.slashPalette.cmdWikilinkDesc",
    defaultLabel: "双链实体引用",
    defaultDescription: "插入 [[实体名]] 双向图谱链接",
    shortcutHint: "[[]]",
    snippet: "[[]]",
    cursorOffset: 2,
    aliases: ["link", "shuanglian", "wiki", "entity"],
    keywords: ["wikilink", "graph", "双链", "引用"],
  },
  {
    id: "foreshadow-plant",
    category: "worldbuilding",
    label: "伏笔埋设标记",
    labelKey: "editor.slashPalette.cmdForeshadowPlant",
    descriptionKey: "editor.slashPalette.cmdForeshadowPlantDesc",
    defaultLabel: "伏笔埋设标记",
    defaultDescription: "插入可被扫描器追踪的伏笔埋设注释",
    shortcutHint: "f-plant",
    snippet: "<!-- FORESHADOW:PLANT | 线索名 | 预计回收章节 -->\n",
    cursorOffset: 24,
    aliases: ["fubi", "plant", "foreshadow", "maishe"],
    keywords: ["clue", "setup", "伏笔", "埋设"],
  },
  {
    id: "foreshadow-payoff",
    category: "worldbuilding",
    label: "伏笔回收标记",
    labelKey: "editor.slashPalette.cmdForeshadowPayoff",
    descriptionKey: "editor.slashPalette.cmdForeshadowPayoffDesc",
    defaultLabel: "伏笔回收标记",
    defaultDescription: "标记前文伏笔在本章完成回收与结算",
    shortcutHint: "f-payoff",
    snippet: "<!-- FORESHADOW:PAYOFF | 线索名 | 呼应第X章 -->\n",
    cursorOffset: 25,
    aliases: ["huishou", "payoff", "resolve"],
    keywords: ["clue", "closure", "伏笔", "回收"],
  },
  {
    id: "pov-knowledge-fence",
    category: "worldbuilding",
    label: "POV 认知边界标注",
    labelKey: "editor.slashPalette.cmdPovFence",
    descriptionKey: "editor.slashPalette.cmdPovFenceDesc",
    defaultLabel: "POV 认知边界标注",
    defaultDescription: "记录当前视角角色已知/未知信息防止上帝视角泄密",
    shortcutHint: "pov",
    snippet: "<!-- POV_FENCE: 视角=｜已知=｜未知= -->\n",
    cursorOffset: 19,
    aliases: ["shijiao", "pov", "renzhi", "spoiler"],
    keywords: ["epistemic", "视角", "防剧透"],
  },
  {
    id: "timeline-anchor",
    category: "worldbuilding",
    label: "时间线锚点",
    labelKey: "editor.slashPalette.cmdTimelineAnchor",
    descriptionKey: "editor.slashPalette.cmdTimelineAnchorDesc",
    defaultLabel: "时间线锚点",
    defaultDescription: "标注精确故事内时间以校验双时态一致性",
    shortcutHint: "time",
    snippet: "<!-- TIMELINE: 纪元/日期 | 距上一幕间隔 -->\n",
    cursorOffset: 15,
    aliases: ["shijian", "timeline", "chronology"],
    keywords: ["time", "date", "时间线", "纪元"],
  },
  {
    id: "math-block",
    category: "formatting",
    label: "KaTeX 数学公式块",
    labelKey: "editor.slashPalette.cmdMathBlock",
    descriptionKey: "editor.slashPalette.cmdMathBlockDesc",
    defaultLabel: "KaTeX 数学公式块",
    defaultDescription: "插入 $$ ... $$ 块级 LaTeX 公式",
    shortcutHint: "$$",
    snippet: "$$\nE = mc^2\n$$\n",
    cursorOffset: 3,
    aliases: ["math", "latex", "katex", "gongshi"],
    keywords: ["formula", "equation", "数学", "公式"],
  },
  {
    id: "math-inline",
    category: "formatting",
    label: "行内公式",
    labelKey: "editor.slashPalette.cmdMathInline",
    descriptionKey: "editor.slashPalette.cmdMathInlineDesc",
    defaultLabel: "行内公式",
    defaultDescription: "插入 $...$ 行内 LaTeX 数学表达式",
    shortcutHint: "$x$",
    snippet: "$x$",
    cursorOffset: 1,
    aliases: ["inline-math", "hangnei", "formula"],
    keywords: ["latex", "katex", "行内公式"],
  },
  {
    id: "blockquote",
    category: "formatting",
    label: "引文 / 书信碑文",
    labelKey: "editor.slashPalette.cmdQuote",
    descriptionKey: "editor.slashPalette.cmdQuoteDesc",
    defaultLabel: "引文 / 书信碑文",
    defaultDescription: "插入 Markdown 引用块用于书信、古籍或电报摘录",
    shortcutHint: "> ",
    snippet: "> ",
    aliases: ["quote", "yinwen", "shuxin", "letter"],
    keywords: ["blockquote", "excerpt", "引用", "书信"],
  },
  {
    id: "bullet-list",
    category: "formatting",
    label: "无序列表",
    labelKey: "editor.slashPalette.cmdBulletList",
    descriptionKey: "editor.slashPalette.cmdBulletListDesc",
    defaultLabel: "无序列表",
    defaultDescription: "插入项目符号列表 (- )",
    shortcutHint: "- ",
    snippet: "- ",
    aliases: ["ul", "list", "liebiao"],
    keywords: ["bullet", "items", "列表"],
  },
  {
    id: "task-checklist",
    category: "formatting",
    label: "待办检查清单",
    labelKey: "editor.slashPalette.cmdChecklist",
    descriptionKey: "editor.slashPalette.cmdChecklistDesc",
    defaultLabel: "待办检查清单",
    defaultDescription: "插入 GFM 复选框待办清单 (- [ ] )",
    shortcutHint: "[ ]",
    snippet: "- [ ] ",
    aliases: ["todo", "check", "daiban", "qingdan"],
    keywords: ["task", "checkbox", "待办", "清单"],
  },
  {
    id: "markdown-table",
    category: "formatting",
    label: "设定对照表格",
    labelKey: "editor.slashPalette.cmdTable",
    descriptionKey: "editor.slashPalette.cmdTableDesc",
    defaultLabel: "设定对照表格",
    defaultDescription: "插入 3 列 GFM 表格用于人物/势力/境界对照",
    shortcutHint: "| |",
    snippet: "| 条目 | 状态 | 备注 |\n| --- | --- | --- |\n|  |  |  |\n",
    cursorOffset: 38,
    aliases: ["table", "biaoge", "grid"],
    keywords: ["gfm", "matrix", "表格", "对照"],
  },
  {
    id: "code-fence",
    category: "formatting",
    label: "代码块 / 系统日志",
    labelKey: "editor.slashPalette.cmdCodeBlock",
    descriptionKey: "editor.slashPalette.cmdCodeBlockDesc",
    defaultLabel: "代码块 / 系统日志",
    defaultDescription: "插入围栏代码块（适用于科幻终端/系统面板文本）",
    shortcutHint: "```",
    snippet: "```text\n\n```\n",
    cursorOffset: 8,
    aliases: ["code", "daima", "terminal", "system"],
    keywords: ["fence", "log", "代码", "系统面板"],
  },
  {
    id: "de-ai-polish-note",
    category: "review",
    label: "去 AI 润色待修批注",
    labelKey: "editor.slashPalette.cmdDeAiNote",
    descriptionKey: "editor.slashPalette.cmdDeAiNoteDesc",
    defaultLabel: "去 AI 润色待修批注",
    defaultDescription: "标记疑似机械腔或翻译腔段落以便二轮精修",
    shortcutHint: "de-ai",
    snippet: "<!-- DE_AI_REWRITE: 替换抽象比喻/套话为具体动作与感官细节 -->\n",
    aliases: ["quai", "deai", "slop", "runse"],
    keywords: ["polish", "anti-ai", "去AI", "润色"],
  },
  {
    id: "continuity-check-note",
    category: "review",
    label: "一致性核查批注",
    labelKey: "editor.slashPalette.cmdContinuityNote",
    descriptionKey: "editor.slashPalette.cmdContinuityNoteDesc",
    defaultLabel: "一致性核查批注",
    defaultDescription: "插入待审校员复核的设定/道具/伤势一致性批注",
    shortcutHint: "verify",
    snippet: "<!-- REVIEW_VERIFY: 核查角色位置/持有物/伤势与前章一致 -->\n",
    aliases: ["hecha", "verify", "review", "shenxiao"],
    keywords: ["consistency", "audit", "一致性", "审校"],
  },
]

function detectSlashTrigger(text: string, cursorOffset: number): SlashTriggerMatch | null {
  const safeCursor = Math.max(0, Math.min(cursorOffset, text.length))
  const lineStart = text.lastIndexOf("\n", safeCursor - 1) + 1
  const linePrefix = text.slice(lineStart, safeCursor)

  const slashPosInLine = linePrefix.lastIndexOf("/")
  if (slashPosInLine < 0) return null

  if (slashPosInLine > 0) {
    const prevChar = linePrefix[slashPosInLine - 1]
    if (!/\s/.test(prevChar)) return null
  }

  const query = linePrefix.slice(slashPosInLine + 1)
  if (query.length > 32 || /\s/.test(query)) return null

  return {
    triggerStart: lineStart + slashPosInLine,
    triggerEnd: safeCursor,
    query,
  }
}

export function filterSlashCommands(
  query: string,
  category: SlashCommandCategory | "all" = "all",
  limit = 12,
): ResolvedSlashCommand[] {
  const localized = SLASH_COMMAND_CATALOG.filter(
    (cmd) => category === "all" || cmd.category === category,
  ).map((cmd) => ({
    ...cmd,
    label: i18n.t(cmd.labelKey, { defaultValue: cmd.defaultLabel }),
    description: i18n.t(cmd.descriptionKey, { defaultValue: cmd.defaultDescription }),
  }))

  const matches = filterByPinyin(localized, query, limit)
  return matches.map((m) => ({
    ...m.item,
    score: m.score,
  }))
}

export function applySlashCommand(
  text: string,
  trigger: SlashTriggerMatch,
  command: SlashCommandItem,
): SlashApplyResult {
  const before = text.slice(0, trigger.triggerStart)
  const after = text.slice(trigger.triggerEnd)
  const nextText = `${before}${command.snippet}${after}`
  const relativeCursor =
    typeof command.cursorOffset === "number"
      ? Math.max(0, Math.min(command.snippet.length, command.cursorOffset))
      : command.snippet.length
  return {
    nextText,
    nextCursor: before.length + relativeCursor,
    insertedCommandId: command.id,
  }
}

export function createClosedSlashMenuState(): SlashMenuState {
  return {
    open: false,
    query: "",
    triggerStart: 0,
    triggerEnd: 0,
    activeIndex: 0,
    activeCategory: "all",
    items: [],
  }
}

export function computeSlashMenuState(
  text: string,
  cursorOffset: number,
  activeCategory: SlashCommandCategory | "all" = "all",
): SlashMenuState {
  const match = detectSlashTrigger(text, cursorOffset)
  if (!match) return createClosedSlashMenuState()
  const items = filterSlashCommands(match.query, activeCategory, 14)
  return {
    open: true,
    query: match.query,
    triggerStart: match.triggerStart,
    triggerEnd: match.triggerEnd,
    activeIndex: 0,
    activeCategory,
    items,
  }
}

export function moveSlashMenuIndex(
  currentIndex: number,
  delta: number,
  total: number,
): number {
  if (total <= 0) return 0
  return ((currentIndex + delta) % total + total) % total
}
