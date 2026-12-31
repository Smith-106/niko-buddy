// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * 平台合规语义自净与反套路原创度护栏（Issue #119，100% 零 LLM，< 50ms）。
 *
 * 设计原则：
 * - 分级合规词图：严格区分 `hard_redline`（p0 阻断）与 `contextual_warning`（p1/p2 建议），
 *   绝不做单字一刀切误杀；语境预警附带古制/文学无损代换词库，保张力不触发平台审读拦截；
 * - 反套路骨架指纹：检出高频公式化网文陈词滥调骨架，量化 `originalityScore`（0..100）并给出具体变奏角度。
 */

import { readFileSync } from "node:fs"
import { isFileNotFoundError, logger, toErrorMessage } from "@/lib/utils"
import { getWikiStorePort, isNovelHostPortsRegistered } from "../host-port"

export const COMPLIANCE_PLATFORMS = ["tomato", "qidian", "general"] as const
export type CompliancePlatform = (typeof COMPLIANCE_PLATFORMS)[number]

export type ComplianceRiskTier = "hard_redline" | "contextual_warning"
export type ComplianceSeverity = "p0" | "p1" | "p2"

export interface ComplianceHit {
  ruleId: string
  tier: ComplianceRiskTier
  severity: ComplianceSeverity
  category: string
  matchedText: string
  lineNumber: number
  excerpt: string
  reason: string
  substitutes: string[]
}

export interface ClicheSkeletonHit {
  skeletonId: string
  name: string
  category: string
  matchedText: string
  lineNumber: number
  excerpt: string
  penalty: number
  rewriteAngle: string
}

export interface ComplianceOriginalityOptions {
  genre?: string
  projectPath?: string
  platform?: CompliancePlatform
  customRedlines?: string[]
  strictMode?: boolean
}

export interface OriginalityBreakdown {
  clichePenalty: number
  repetitionPenalty: number
  lexicalDiversityPenalty: number
}

export interface ComplianceOriginalityReport {
  passed: boolean
  hardRedlineCount: number
  contextualWarningCount: number
  originalityScore: number
  originalityBreakdown?: OriginalityBreakdown
  complianceHits: ComplianceHit[]
  clicheHits: ClicheSkeletonHit[]
  elapsedMs: number
  platform: CompliancePlatform
  genre?: string
  strictMode: boolean
}

interface ComplianceRule {
  ruleId: string
  tier: ComplianceRiskTier
  severity: ComplianceSeverity
  category: string
  pattern: RegExp
  reason: string
  substitutes: readonly string[]
  platforms?: readonly CompliancePlatform[]
  historicalSoften?: boolean
}

interface ClicheSkeletonRule {
  skeletonId: string
  name: string
  category: string
  pattern: RegExp
  penalty: number
  rewriteAngle: string
}

const HARD_REDLINE_RULES: ReadonlyArray<ComplianceRule> = [
  {
    ruleId: "redline-explosive-instruction",
    tier: "hard_redline",
    severity: "p0",
    category: "illegal_weapon_instruction",
    pattern: /(?:自制炸药配方|简易雷管制作步骤|制毒配方与提纯方法|冰毒制作流程)/g,
    reason: "涉及现实危化品/制毒制爆实操步骤，属绝对合规红线",
    substitutes: ["以架空炼丹/机关术隐喻一笔带过，删除一切现实配比与步骤"],
  },
  {
    ruleId: "redline-self-harm-instigation",
    tier: "hard_redline",
    severity: "p0",
    category: "self_harm_instigation",
    pattern: /(?:教唆他人自杀|详细割腕方法|诱导未成年人自残)/g,
    reason: "涉及教唆自杀或自残操作细节，属平台绝对禁区",
    substitutes: ["改为心理压迫或道心受挫描写，严禁出现现实自残细节与诱导"],
  },
  {
    ruleId: "redline-terror-incitement",
    tier: "hard_redline",
    severity: "p0",
    category: "violent_extremism",
    pattern: /(?:策划现实恐怖袭击|煽动针对平民无差别袭击|宣扬极端恐怖组织)/g,
    reason: "涉及现实恐怖暴力煽动，属绝对红线",
    substitutes: ["严格限定于架空阵营冲突，剥离现实极端暴力话语"],
  },
  {
    ruleId: "redline-minor-exploitation",
    tier: "hard_redline",
    severity: "p0",
    category: "minor_protection",
    pattern: /(?:猥亵幼女|强奸未成年|虐杀儿童细节)/g,
    reason: "涉及未成年人色情/极端虐杀红线，必触发锁章下架",
    substitutes: ["彻底删除相关情节，改用非涉未成年人的权谋或因果冲突"],
  },
]

const CONTEXTUAL_WARNING_RULES: ReadonlyArray<ComplianceRule> = [
  {
    ruleId: "ctx-mass-incident-metaphor",
    tier: "contextual_warning",
    severity: "p1",
    category: "political_mass_incident",
    pattern: /(?:群体性事件|聚众冲击政府|街头游行示威|罢工抗议浪潮|暴力推翻政权)/g,
    reason: "现代群体性事件/街头政治高频审读词，易触发平台敏感拦截",
    substitutes: ["乡民叩阙陈情", "众口沸腾", "草泽揭竿", "民怨暗涌", "坊间哗然"],
    historicalSoften: true,
  },
  {
    ruleId: "ctx-modern-regime-jargon",
    tier: "contextual_warning",
    severity: "p2",
    category: "political_terminology",
    pattern: /(?:特务机构|思想洗脑控制|专政铁拳镇压|反动分子清洗)/g,
    reason: "现代敏感政治术语，在古风/玄幻/网文语境中易引发风控误判",
    substitutes: ["暗桩细作", "慑魂秘术", "铁腕肃清", "逆党余孽", "绣衣巡察"],
    platforms: ["qidian", "general", "tomato"],
    historicalSoften: true,
  },
  {
    ruleId: "ctx-graphic-gore",
    tier: "contextual_warning",
    severity: "p1",
    category: "graphic_violence",
    pattern: /(?:肠穿肚烂|脑浆迸裂|开膛破肚|碎尸万段|剥皮抽筋|血肉模糊一片)/g,
    reason: "直白器官与血腥细节易触发番茄/起点低俗暴力机器复审",
    substitutes: ["膏血涂地", "筋骨尽折", "伏尸阶下", "殷红满襟", "身形骤断", "血洒玉阶"],
  },
  {
    ruleId: "ctx-explicit-sensual",
    tier: "contextual_warning",
    severity: "p1",
    category: "explicit_adult",
    pattern: /(?:裸体交欢|衣衫尽褪缠绵|娇喘连连求饶|疯狂占有她的身体|玉体横陈床榻)/g,
    reason: "直白情色描写高概率触发低俗色情机审锁章",
    substitutes: ["红烛摇影", "帐暖春深", "鬓云微乱", "罗衣半解", "一夜风月不提"],
  },
  {
    ruleId: "ctx-self-harm-phrase",
    tier: "contextual_warning",
    severity: "p1",
    category: "self_harm_graphic",
    pattern: /(?:割腕放血自杀|跳楼轻生身亡|服毒自尽惨状)/g,
    reason: "直白现实自残/自杀过程描写易触发平台安全预警",
    substitutes: ["引决自裁", "饮鸩明志", "以身殉道", "赴渊明节"],
  },
  {
    ruleId: "ctx-tomato-gore-strict",
    tier: "contextual_warning",
    severity: "p2",
    category: "platform_gore_tone",
    pattern: /(?:头颅滚落血柱喷涌|鲜血淋漓满地残肢|惨叫着被活生生撕裂)/g,
    reason: "番茄渠道对高烈度血腥画面机审更严，建议保留压迫感同时雅化措辞",
    substitutes: ["寒光掠过，声息骤绝", "赤色漫过青砖", "一剑落幕，满堂失声"],
    platforms: ["tomato"],
  },
]

const CLICHE_SKELETON_RULES: ReadonlyArray<ClicheSkeletonRule> = [
  {
    skeletonId: "cliche-he-dong-he-xi",
    name: "三十年河东套句",
    category: "dialogue_cliche",
    pattern: /(?:三十年河东[，,、\s]{0,4}三十年河西|莫欺少年穷)/g,
    penalty: 16,
    rewriteAngle: "用具体筹码、账目或时限承诺替代口号式放狠话，让反击落到人物行动而非金句宣誓",
  },
  {
    skeletonId: "cliche-tui-hun-da-lian",
    name: "退婚废材打脸模板",
    category: "plot_skeleton",
    pattern: /(?:一纸休书拍在|当众撕毁婚书|退婚书[^。！？\n]{0,14}(?:废物|废材|配不上)|你不过是个废(?:物|材))/g,
    penalty: 15,
    rewriteAngle: "打破「高傲退婚—众嘲—立约」三段式，改用利益博弈或女方合理动机重构退婚原因",
  },
  {
    skeletonId: "cliche-auction-climax",
    name: "拍卖会压轴竞价套路",
    category: "scene_skeleton",
    pattern: /(?:压轴拍品[^。！？\n]{0,20}(?:底价|起拍价)|(?:神秘|天字号)包厢[^。！？\n]{0,14}(?:加价|举牌|出价))/g,
    penalty: 14,
    rewriteAngle: "避免单纯堆高数字抬杠，改用稀缺物权置换、暗标信息差或场外截胡制造张力",
  },
  {
    skeletonId: "cliche-system-ding-dong",
    name: "系统叮咚播报套话",
    category: "narration_cliche",
    pattern: /(?:【?叮[！!，,]?\s*(?:恭喜宿主|检测到宿主|系统激活|绑定成功|发布主线任务))/g,
    penalty: 16,
    rewriteAngle: "将播报声转化为具象代价/账簿反馈或感官异变，降低塑料游戏面板感",
  },
  {
    skeletonId: "cliche-arrogant-young-master",
    name: "降智纨绔台词",
    category: "villain_cliche",
    pattern: /(?:你知道我(?:爹|爷爷|师父|背后)是谁吗|给本少(?:爷)?跪下(?:磕头|舔鞋)|敢动本少(?:爷)?一根汗毛)/g,
    penalty: 15,
    rewriteAngle: "赋予反派真实利益考量与体面话术，用礼貌的规则碾压替代无脑叫嚣",
  },
  {
    skeletonId: "cliche-villain-dumb-taunt",
    name: "反派经典送头台词",
    category: "villain_cliche",
    pattern: /(?:区区(?:蝼蚁|废物|散修)[^。！？\n]{0,10}(?:也敢|竟敢|找死)|天堂有路你不走[，,、\s]{0,4}地狱无门|乖乖交出(?:宝物|秘籍|传承)[^。！？\n]{0,8}饶你不死)/g,
    penalty: 13,
    rewriteAngle: "反派出手前少废话，直接封死退路或试探底牌，凸显专业度与压迫感",
  },
  {
    skeletonId: "cliche-cold-smile-arc",
    name: "嘴角勾弧/寒芒套语",
    category: "micro_cliche",
    pattern: /(?:嘴角(?:微微|缓缓)?勾起一抹(?:冷笑|邪魅|玩味|不屑)的弧度|眼中闪过一抹(?:厉芒|寒芒|杀意|精光))/g,
    penalty: 10,
    rewriteAngle: "改用具体动作、停顿或视线落点呈现情绪（如指节敲案、收起茶盏），避免情绪贴标签",
  },
  {
    skeletonId: "cliche-terror-gasp",
    name: "倒吸凉气/恐怖如斯",
    category: "crowd_cliche",
    pattern: /(?:倒吸一口(?:凉气|冷气)|恐怖如斯|此子断不可留)/g,
    penalty: 12,
    rewriteAngle: "用旁观者的具体生理反应或利益重估（如悄然退后半步、改口称谓）替代群演齐声震惊",
  },
  {
    skeletonId: "cliche-crowd-silence",
    name: "全场鸦雀无声震惊模板",
    category: "crowd_cliche",
    pattern: /(?:全场(?:瞬间)?鸦雀无声|众人(?:纷纷)?瞪大了眼睛|怎么可能[^。！？\n]{0,10}他竟然是)/g,
    penalty: 10,
    rewriteAngle: "聚焦 1–2 个有名字的关键角色反应，通过微表情与立场变化折射震撼而非泛写全场",
  },
  {
    skeletonId: "cliche-ring-elder",
    name: "戒指老爷爷苏醒套路",
    category: "plot_skeleton",
    pattern: /(?:戒指里[^。！？\n]{0,10}(?:老爷爷|残魂)|体内沉睡的[^。！？\n]{0,8}(?:残魂|老者)缓缓苏醒)/g,
    penalty: 14,
    rewriteAngle: "重塑外挂的契约成本或信息不对等关系，避免无条件保姆式指点",
  },
  {
    skeletonId: "cliche-aura-pressure",
    name: "威压席卷/如坠冰窖套语",
    category: "micro_cliche",
    pattern: /(?:恐怖的威压(?:瞬间)?席卷|气息骤然暴涨|杀意宛如实质|如坠冰窖般)/g,
    penalty: 10,
    rewriteAngle: "用具体物理细节（茶盏微震、呼吸发紧、案角霜纹）折射压迫感，少用抽象威压词",
  },
  {
    skeletonId: "cliche-pupil-shock",
    name: "瞳孔骤缩/惊涛骇浪震惊堆砌",
    category: "micro_cliche",
    pattern: /(?:瞳孔(?:瞬间|猛地)?骤缩|浑身剧烈一震|心中掀起了惊涛骇浪|脸上血色尽失)/g,
    penalty: 10,
    rewriteAngle: "以克制的动作停顿或物件失手替代模式化生理震惊套词",
  },
  {
    skeletonId: "cliche-power-breakthrough",
    name: "瓶颈松动/灵气涌入突破模板",
    category: "plot_skeleton",
    pattern: /(?:瓶颈(?:终于|隐隐)?松动|修为节节攀升|周身灵气疯狂涌入)/g,
    penalty: 12,
    rewriteAngle: "把境界跃迁绑定到代价、误判修正或心境抉择，避免纯数值灌顶式突破",
  },
  {
    skeletonId: "cliche-face-slap-reveal",
    name: "扮猪吃虎/有眼不识泰山套话",
    category: "dialogue_cliche",
    pattern: /(?:有眼不识泰山|扮猪吃虎|原来他就是传说中的|阁下莫非就是传说中的)/g,
    penalty: 12,
    rewriteAngle: "通过侧写线索与利害关系自然揭晓身份，而非台词直白报菜名式打脸",
  },
  {
    skeletonId: "cliche-destiny-monologue",
    name: "命运齿轮/真正较量开场套语",
    category: "narration_cliche",
    pattern: /(?:命运的齿轮(?:悄然|缓缓|开始)?转动|真正的较量(?:现在)?才刚刚开始|一切才刚刚拉开帷幕)/g,
    penalty: 11,
    rewriteAngle: "以具体事件节点或未决悬念收束章节，删除空泛的宏大宿命旁白",
  },
  {
    skeletonId: "cliche-overbearing-ceo",
    name: "霸总强占台词模板",
    category: "dialogue_cliche",
    pattern: /(?:女人[，,、\s]*你成功引起了我的注意|你逃不掉的[，,！!]|你是我的女人)/g,
    penalty: 14,
    rewriteAngle: "改用具体立场冲突与博弈筹码建立张力，避免套路化强迫台词",
  },
]

const HISTORICAL_GENRE_RE =
  /(古言|古风|历史|仙侠|武侠|玄幻|修仙|朝堂|架空|宫斗|权谋|historical|xianxia|wuxia|xuanhuan|fantasy|ancient)/i

const FORMULAIC_OPENERS_RE = /^(?:与此同时|紧接着|就在这时|恰在此时|下一秒|下一刻|只见他|只见她|然而|但是|不过|可是)/
const CJK_RUN_RE = /[\u4e00-\u9fff]{2,}/g

interface StrippedFrontmatterResult {
  lines: string[]
  lineOffset: number
  frontmatterGenre?: string
}

function stripFrontmatterWithMeta(content: string): StrippedFrontmatterResult {
  const clean = content.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n")
  const allLines = clean.split("\n")
  if (allLines.length < 3 || allLines[0]!.trim() !== "---") {
    return { lines: allLines, lineOffset: 0 }
  }
  let hasYamlKey = false
  let frontmatterGenre: string | undefined
  for (let i = 1; i < allLines.length; i += 1) {
    const trimmed = allLines[i]!.trim()
    if (trimmed === "---") {
      if (!hasYamlKey) return { lines: allLines, lineOffset: 0 }
      return { lines: allLines.slice(i + 1), lineOffset: i + 1, frontmatterGenre }
    }
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue
    const keyMatch = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(trimmed)
    if (keyMatch) {
      hasYamlKey = true
      if (keyMatch[1]!.toLowerCase() === "genre") {
        const val = keyMatch[2]!.trim().replace(/^["']|["']$/g, "").trim()
        if (val) frontmatterGenre = val
      }
    } else if (!hasYamlKey) {
      return { lines: allLines, lineOffset: 0 }
    }
  }
  return { lines: allLines, lineOffset: 0 }
}

function normalizeComparablePath(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase()
}

function readGenreFromProjectNovelConfig(projectPath: string): string | undefined {
  const root = projectPath.replace(/[\\/]+$/, "")
  if (!root || typeof readFileSync !== "function") return undefined
  const candidates = [`${root}/.niko-buddy/novel-config.json`, `${root}/.qmai/novel-config.json`]
  for (const configPath of candidates) {
    try {
      const raw = readFileSync(configPath, "utf-8")
      const parsed: unknown = JSON.parse(raw)
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const genre = (parsed as { genre?: unknown }).genre
        if (typeof genre === "string" && genre.trim()) return genre.trim()
      }
    } catch (err) {
      if (!isFileNotFoundError(err)) {
        logger.warn("ComplianceOriginalityGuard", "读取 novel-config.json 的 genre 失败，继续回退", {
          configPath,
          error: toErrorMessage(err),
        })
      }
    }
  }
  return undefined
}

function readGenreFromActiveHostStore(projectPath?: string): string | undefined {
  if (!isNovelHostPortsRegistered()) return undefined
  try {
    const state = getWikiStorePort().getState()
    if (projectPath && state?.project?.path) {
      if (normalizeComparablePath(state.project.path) !== normalizeComparablePath(projectPath)) {
        return undefined
      }
    }
    const genre = state?.novelConfig?.genre
    return typeof genre === "string" && genre.trim() ? genre.trim() : undefined
  } catch (err) {
    logger.warn("ComplianceOriginalityGuard", "读取活跃项目 novelConfig.genre 失败", {
      error: toErrorMessage(err),
    })
    return undefined
  }
}

function resolveEffectiveGenre(
  options: ComplianceOriginalityOptions | undefined,
  frontmatterGenre: string | undefined,
): string | undefined {
  const explicit = options?.genre?.trim()
  if (explicit) return explicit
  if (frontmatterGenre) return frontmatterGenre
  const projectPath = options?.projectPath?.trim()
  if (projectPath) {
    const fromDisk = readGenreFromProjectNovelConfig(projectPath)
    if (fromDisk) return fromDisk
  }
  return readGenreFromActiveHostStore(projectPath)
}

function computeStructuralRepetitionPenalty(lines: readonly string[]): number {
  const nonEmptyLines = lines.map((line) => line.trim()).filter((line) => line.length > 0)
  let penalty = 0
  if (nonEmptyLines.length >= 4) {
    const openerCounts = new Map<string, number>()
    let formulaicCount = 0
    for (const line of nonEmptyLines) {
      if (FORMULAIC_OPENERS_RE.test(line)) formulaicCount += 1
      const head = line.replace(/^[「『“"'（(]+/, "").slice(0, 2)
      if (head.length === 2) openerCounts.set(head, (openerCounts.get(head) ?? 0) + 1)
    }
    let maxOpenerFreq = 0
    for (const cnt of openerCounts.values()) {
      if (cnt > maxOpenerFreq) maxOpenerFreq = cnt
    }
    const openerRatio = maxOpenerFreq / nonEmptyLines.length
    if (maxOpenerFreq >= 3 && openerRatio >= 0.45) {
      penalty += Math.min(12, Math.round((openerRatio - 0.35) * 20))
    }
    const formulaicRatio = formulaicCount / nonEmptyLines.length
    if (formulaicCount >= 3 && formulaicRatio >= 0.35) {
      penalty += Math.min(10, Math.round(formulaicRatio * 16))
    }
  }
  return Math.min(20, penalty)
}

function computeLexicalDiversityPenalty(lines: readonly string[]): number {
  const body = lines.join("\n")
  let totalBigrams = 0
  const uniqueBigrams = new Set<string>()
  for (const run of body.match(CJK_RUN_RE) ?? []) {
    for (let i = 0; i + 2 <= run.length; i += 1) {
      totalBigrams += 1
      uniqueBigrams.add(run.slice(i, i + 2))
    }
  }
  if (totalBigrams < 180) return 0
  const ratio = uniqueBigrams.size / totalBigrams
  if (ratio >= 0.45) return 0
  return Math.min(25, Math.max(1, Math.round(((0.45 - ratio) / 0.35) * 25)))
}

function nowMs(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now()
}

function makeExcerpt(line: string, index: number, matchLen: number): string {
  const start = Math.max(0, index - 12)
  const end = Math.min(line.length, index + matchLen + 12)
  const prefix = start > 0 ? "…" : ""
  const suffix = end < line.length ? "…" : ""
  return `${prefix}${line.slice(start, end)}${suffix}`
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function scanComplianceRules(
  lines: readonly string[],
  lineOffset: number,
  rules: ReadonlyArray<ComplianceRule>,
  platform: CompliancePlatform,
  isHistorical: boolean,
  hits: ComplianceHit[],
): void {
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? ""
    if (!line.trim()) continue
    const lineNumber = lineOffset + i + 1
    for (const rule of rules) {
      if (rule.platforms && !rule.platforms.includes(platform)) continue
      const matcher = new RegExp(rule.pattern.source, rule.pattern.flags)
      for (const match of line.matchAll(matcher)) {
        const matchedText = match[0]
        const idx = match.index ?? 0
        const severity: ComplianceSeverity =
          rule.tier === "contextual_warning" && rule.historicalSoften && isHistorical && rule.severity === "p1"
            ? "p2"
            : rule.severity
        hits.push({
          ruleId: rule.ruleId,
          tier: rule.tier,
          severity,
          category: rule.category,
          matchedText,
          lineNumber,
          excerpt: makeExcerpt(line, idx, matchedText.length),
          reason: rule.reason,
          substitutes: [...rule.substitutes],
        })
      }
    }
  }
}

function scanCustomRedlines(
  lines: readonly string[],
  lineOffset: number,
  customRedlines: readonly string[],
  hits: ComplianceHit[],
): void {
  const cleaned = customRedlines
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
  if (cleaned.length === 0) return

  for (let idx = 0; idx < cleaned.length; idx += 1) {
    const term = cleaned[idx]!
    const regex = new RegExp(escapeRegExp(term), "g")
    for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
      const line = lines[lineIdx] ?? ""
      if (!line.includes(term)) continue
      for (const match of line.matchAll(regex)) {
        const matchedText = match[0]
        hits.push({
          ruleId: `custom-redline-${idx + 1}`,
          tier: "hard_redline",
          severity: "p0",
          category: "custom_redline",
          matchedText,
          lineNumber: lineOffset + lineIdx + 1,
          excerpt: makeExcerpt(line, match.index ?? 0, matchedText.length),
          reason: `命中项目自定义红线词『${term}』`,
          substitutes: ["请按书库红线规范移除或改写该表述"],
        })
      }
    }
  }
}

function scanClicheSkeletons(
  lines: readonly string[],
  lineOffset: number,
  clicheHits: ClicheSkeletonHit[],
): number {
  const perSkeletonPenalty = new Map<string, number>()

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? ""
    if (!line.trim()) continue
    const lineNumber = lineOffset + i + 1
    for (const rule of CLICHE_SKELETON_RULES) {
      const matcher = new RegExp(rule.pattern.source, rule.pattern.flags)
      for (const match of line.matchAll(matcher)) {
        const matchedText = match[0]
        clicheHits.push({
          skeletonId: rule.skeletonId,
          name: rule.name,
          category: rule.category,
          matchedText,
          lineNumber,
          excerpt: makeExcerpt(line, match.index ?? 0, matchedText.length),
          penalty: rule.penalty,
          rewriteAngle: rule.rewriteAngle,
        })
        const current = perSkeletonPenalty.get(rule.skeletonId) ?? 0
        const maxPerSkeleton = Math.round(rule.penalty * 1.5)
        perSkeletonPenalty.set(
          rule.skeletonId,
          Math.min(maxPerSkeleton, current + (current === 0 ? rule.penalty : Math.ceil(rule.penalty / 2))),
        )
      }
    }
  }

  let totalPenalty = 0
  for (const val of perSkeletonPenalty.values()) {
    totalPenalty += val
  }
  return totalPenalty
}

export function checkComplianceAndOriginality(
  content: string,
  options?: ComplianceOriginalityOptions,
): ComplianceOriginalityReport {
  const started = nowMs()
  const platform: CompliancePlatform = options?.platform ?? "general"
  const strictMode = options?.strictMode === true

  const { lines, lineOffset, frontmatterGenre } = stripFrontmatterWithMeta(content)
  const genre = resolveEffectiveGenre(options, frontmatterGenre)
  const isHistorical = genre ? HISTORICAL_GENRE_RE.test(genre) : false

  const complianceHits: ComplianceHit[] = []
  const clicheHits: ClicheSkeletonHit[] = []

  scanComplianceRules(lines, lineOffset, HARD_REDLINE_RULES, platform, isHistorical, complianceHits)
  if (options?.customRedlines && options.customRedlines.length > 0) {
    scanCustomRedlines(lines, lineOffset, options.customRedlines, complianceHits)
  }
  scanComplianceRules(lines, lineOffset, CONTEXTUAL_WARNING_RULES, platform, isHistorical, complianceHits)

  const clichePenalty = scanClicheSkeletons(lines, lineOffset, clicheHits)
  const repetitionPenalty = computeStructuralRepetitionPenalty(lines)
  const lexicalDiversityPenalty = computeLexicalDiversityPenalty(lines)
  const totalOriginalityPenalty = clichePenalty + repetitionPenalty + lexicalDiversityPenalty
  const originalityScore = Math.max(0, Math.min(100, 100 - totalOriginalityPenalty))

  let hardRedlineCount = 0
  let contextualWarningCount = 0
  let p1WarningCount = 0
  for (const hit of complianceHits) {
    if (hit.tier === "hard_redline") {
      hardRedlineCount += 1
    } else {
      contextualWarningCount += 1
      if (hit.severity === "p1") p1WarningCount += 1
    }
  }

  const passed = strictMode
    ? hardRedlineCount === 0 && p1WarningCount === 0 && originalityScore >= 60
    : hardRedlineCount === 0

  const elapsedMs = Math.max(0, Math.round((nowMs() - started) * 100) / 100)
  return {
    passed,
    hardRedlineCount,
    contextualWarningCount,
    originalityScore,
    originalityBreakdown: {
      clichePenalty,
      repetitionPenalty,
      lexicalDiversityPenalty,
    },
    complianceHits,
    clicheHits,
    elapsedMs,
    platform,
    ...(genre !== undefined ? { genre } : {}),
    strictMode,
  }
}
