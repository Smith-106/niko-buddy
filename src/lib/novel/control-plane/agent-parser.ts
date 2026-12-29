/**
 * Agent Parser - 解析 LLM 输出中的文件修改指令
 *
 * LLM 输出格式约定：
 * - 普通回复：直接文本
 * - 文件修改：包含 <file_edit> 标签
 *
 * <file_edit path="wiki/chapters/chapter-001.md">
 * <search>
 * 要替换的原文内容（精确匹配）
 * </search>
 * <replace>
 * 替换后的新内容
 * </replace>
 * </file_edit>
 *
 * 支持多个 <file_edit> 块
 */

export interface FileEditAction {
  filePath: string
  search: string
  replace: string
}

export interface ParsedAgentResponse {
  /** 纯文本回复部分（不含 file_edit 标签） */
  textContent: string
  /** 文件修改操作 */
  edits: FileEditAction[]
  /** 是否包含修改操作 */
  hasEdits: boolean
}

/**
 * 解析 LLM 输出，提取文本内容和文件修改指令
 */
export function parseAgentResponse(content: string): ParsedAgentResponse {
  const edits: FileEditAction[] = []

  // 匹配所有 <file_edit> 块
  const editRegex = /<file_edit\s+path="([^"]+)">\s*<search>\s*([\s\S]*?)\s*<\/search>\s*<replace>\s*([\s\S]*?)\s*<\/replace>\s*<\/file_edit>/g

  let match
  while ((match = editRegex.exec(content)) !== null) {
    edits.push({
      filePath: match[1].trim(),
      search: match[2].trim(),
      replace: match[3].trim(),
    })
  }

  // 移除 file_edit 标签后的纯文本
  const textContent = content
    .replace(/<file_edit\s+path="[^"]+">[\s\S]*?<\/file_edit>/g, "")
    .trim()

  return {
    textContent,
    edits,
    hasEdits: edits.length > 0,
  }
}

const PURE_DISCUSSION_OR_ANALYSIS_RE =
  /^(?:\s*)(?:为什么|为何|怎么看|如何看|如何看待|聊聊|讨论一下|讨论|分析一下|分析|评价一下|评价|解释一下|解释|请问|我想问|能否分析|能不能分析|是否需要|要不要|是不是|有没有|what do you think|why\b|how\s+(?:does|did|do|is|are|would|should)\b|explain\b|analyze\b|analyse\b|discuss\b|review\b)/i

const EXPLICIT_IMPERATIVE_EDIT_RE =
  /(?:帮我|请|直接|立刻|马上|动手|执行|把|将).{0,12}(?:修改|更改|替换|改为|改成|换成|删除|去掉|移除|添加|加上|插入|重写|改写|调整|更新|变更)|(?:please\s+)?\b(?:edit|modify|replace|delete|remove|rewrite)\b\s+(?:this|the|that|line|chapter|paragraph|section)/i

const ZH_EDIT_KEYWORDS = [
  "修改", "更改", "替换", "改为", "改成", "换成",
  "删除", "去掉", "移除", "添加", "加上", "插入",
  "重写", "改写", "调整", "更新", "变更",
  "把…改", "将…改", "把…换", "将…换",
] as const

const EN_EDIT_WORD_RE = /\b(?:edit|modify|change|replace|delete|remove|add|update)\b/i

/**
 * 检测用户输入是否包含修改意图（#204.2：排除纯分析/讨论/问答语境，并为英文动词加词界避免子串误触发）
 */
export function detectEditIntent(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed) return false
  if (PURE_DISCUSSION_OR_ANALYSIS_RE.test(trimmed) && !EXPLICIT_IMPERATIVE_EDIT_RE.test(trimmed)) {
    return false
  }
  if (ZH_EDIT_KEYWORDS.some((kw) => trimmed.includes(kw))) return true
  return EN_EDIT_WORD_RE.test(trimmed)
}

/**
 * 构建 Agent 模式的 system prompt 后缀
 * 告诉 LLM 如何输出文件修改指令
 */
export function buildAgentSystemSuffix(scope: "chapters" | "outlines"): string {
  const scopeDesc = scope === "chapters" ? "章节文件（wiki/chapters/）" : "大纲文件（wiki/outlines/）"

  return `

## 文件修改能力

当用户要求你修改${scopeDesc}中的内容时，请使用以下格式输出修改指令：

<file_edit path="文件的相对路径">
<search>
要被替换的原文（必须精确匹配文件中的内容，包括换行和空格）
</search>
<replace>
替换后的新内容
</replace>
</file_edit>

规则：
1. <search> 中的内容必须与文件中的原文完全一致，用于精确定位。
2. 必须列出所有需要修改的位置。如果多个文件中都有需要修改的内容，每个文件都要单独输出 <file_edit> 块。
3. 如果同一个文件有多处需要修改，为每处修改分别输出一个 <file_edit> 块。
4. 在修改指令之外，用自然语言简要说明你做了什么修改。
5. 如果用户只是在聊天讨论（没有要求修改文件），就正常回答，不要输出 <file_edit>。
6. 只能修改${scopeDesc}下的文件，不要尝试修改其他位置的文件。
7. 尽量完整覆盖所有相关修改，不要遗漏。`
}
