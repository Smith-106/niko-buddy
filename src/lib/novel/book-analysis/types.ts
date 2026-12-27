/**
 * 拆书分析系统 - 类型定义（精简版，聚焦角色提取）
 */
import type { LlmConfig } from "@/types/app-config"
import type { DualModeExemplarPair, StyleDimensions24Report } from "../de-ai/style-dual-mode"

/** 6 维度分析深度档位（feature/book-analysis-6d-skill） */
export type AnalysisDepth = "fast" | "standard" | "deep"

/** 角色名称归一表（feature/book-analysis-6d-skill） */
export interface NameAliasMap {
  canonical: string
  aliases: string[]
}

/** 6 维度研究结果（feature/book-analysis-6d-skill） */
export interface SixDimensionResearch {
  publicMaterial: string
  speechStyle: string
  expressionDna: string
  externalViews: string
  decisionLog: string
  timeline: string
}

/** 6 维度元数据（feature/book-analysis-6d-skill） */
export interface SixDimensionMeta {
  depth: AnalysisDepth
  schemaVersion: 1
  generatedAt: number
  webSearchUsed: boolean
  llmFallbackUsed: boolean
  sourceNote: string
}

export type SixDimensionKey =
  | "publicMaterial"
  | "speechStyle"
  | "expressionDna"
  | "externalViews"
  | "decisionLog"
  | "timeline"

export type SixDimensionStatus = "pending" | "running" | "done" | "failed"

export interface SixDimensionProgressItem {
  key: SixDimensionKey
  label: string
  status: SixDimensionStatus
}

export type BookAnalysisStage =
  | "idle"
  | "reading_file"
  | "splitting_chapters"
  | "extracting_characters"
  | "analyzing_six_dimension"  // 6 维度细粒度进度（feature/book-analysis-6d-skill）
  | "generating_skills"
  | "extracting_style"
  | "analyzing_structure"
  | "completed"
  | "error"

export interface BookAnalysisConfig {
  sourceType: "file"
  sourcePath: string
  selectedChapters: string[]
}

export interface BookAnalysisMetadata {
  title: string
  author?: string
  totalChapters: number
  totalWords: number
  sourceType: "file"
  createdAt: number
  updatedAt: number
  /** feature/network-error-resume：断网续传——失败角色名清单（运行时附加） */
  failedCharacterNames?: string[]
  /** feature/network-error-resume：断网续传是否为网络失败 */
  networkFailure?: boolean
  /** 角色重提/继续生成：源书目录绝对路径（运行时附加） */
  sourceBook?: string
}

export interface BookAnalysisProgress {
  stage: BookAnalysisStage
  stageLabel: string
  completed: number
  total: number
  percentage: number
  currentItem?: string
  estimatedTimeMs?: number
  /** 6 维度分析时（feature/book-analysis-6d-skill）：当前正在处理的角色名 */
  currentCharacter?: string
  /** 6 维度分析时：当前正在处理的维度 key */
  currentDimension?: SixDimensionKey
  /** 6 维度分析时：6 个维度的完整状态清单（UI 可直接渲染） */
  dimensions?: SixDimensionProgressItem[]
  /** 角色识别阶段状态（feature/character-recognition-and-simple-mode） */
  recognitionStatus?: "idle" | "heuristic" | "llm_recognizing" | "llm_scoring" | "done" | "error"
  recognizedCharactersCount?: number
  /** 简单提取进度（feature/character-recognition-and-simple-mode） */
  simpleExtractionStatus?: "idle" | "running" | "done" | "error" | "partial"
  simpleExtractionCompleted?: number
  simpleExtractionTotal?: number
}

export interface BookAnalysisCheckpoint {
  version: 1
  taskId: string
  projectPath: string
  stage: BookAnalysisStage
  completedStages: string[]
  currentStage: string
  lastUpdateTime: number
  progress: {
    splitChapters: number
    extractedCharacters: number
    generatedSkills: number
  }
  createdAt: number
  updatedAt: number
}

// 章节选择状态
export interface ChapterSelectionState {
  chapterId: string
  title: string
  order: number
  wordCount: number
  selected: boolean
  analyzed: boolean
}

// 提取的角色（核心数据结构）
export interface ExtractedCharacter {
  id: string
  name: string
  aliases: string[]
  importance: number
  category: "protagonist" | "antagonist" | "supporting" | "minor"
  firstAppearance: number
  lastAppearance: number
  appearanceCount: number
  description: string
  personality: string
  speechStyle: string
  relationships: Array<{
    target: string
    relation: string
    description?: string
  }>
  keyEvents: Array<{
    chapterId: string
    description: string
  }>
  corpus?: string
  aliasMap?: NameAliasMap
  sixDimensionResearch?: SixDimensionResearch
  sixDimensionMeta?: SixDimensionMeta
  /** 简单提取结果（feature/character-recognition-and-simple-mode） */
  personalityProfile?: PersonalityProfile
  simpleExtractionMeta?: SimpleExtractionMeta
}

// 角色 Skill
export interface CharacterSkill {
  id: string
  characterId: string
  characterName: string
  skillContent: string
  sourceBook: string
  chapterRange: string[]
  createdAt: number
  filePath?: string
  depth?: AnalysisDepth
  sixDimensionMeta?: SixDimensionMeta
}

// 分析结果（用于查看器）
export interface BookAnalysisResult {
  metadata: BookAnalysisMetadata
  characters: ExtractedCharacter[]
  skills: CharacterSkill[]
  bookId?: string
  /** 作品级写作文风画像（feature/book-style-extraction），未提取时为 undefined。 */
  styleProfile?: BookStyleProfile
  /** 商业网文结构与节奏拆解画像（Issue #56），未提取时为 undefined。 */
  structureProfile?: BookStructureProfile
}

// 分析任务状态
export interface BookAnalysisTask {
  id: string
  projectPath: string
  bookId: string
  /** 拆书作品目录绝对路径（projectPath/book-analysis/bookId）。
   *  仅在拆书完成后由 updateTaskBookData 写入；用于"现在处理"重建章节选择面板。 */
  bookPath?: string
  config: BookAnalysisConfig
  metadata?: BookAnalysisMetadata
  progress: BookAnalysisProgress
  status: "running" | "paused" | "completed" | "error"
  error?: string
  startedAt: number
  updatedAt: number
  completedAt?: number
  abortController?: AbortController
  chapters?: Array<{
    id: string
    title: string
    order: number
    wordCount: number
    path: string
  }>
  characters?: ExtractedCharacter[]
  skills?: CharacterSkill[]
  /** 作品级写作文风画像（feature/book-style-extraction）。 */
  styleProfile?: BookStyleProfile
  /** 商业网文结构与节奏拆解画像（Issue #56）。 */
  structureProfile?: BookStructureProfile
}

// === 角色识别（feature/character-recognition-and-simple-mode）===
export type CharacterCategory = "主角" | "配角" | "次要"

export interface RecognizedCharacter {
  id: string                       // 稳定 id：name + sourceBook 的 hash
  name: string
  aliases: string[]
  appearances: number              // 出场次数（启发式）
  chapterIndices: number[]         // 出场章节索引
  importanceScore: number          // 0-100（LLM 评分）
  category: CharacterCategory      // 按 score 自动分类
  sourceBook: string               // 用于 id 稳定性
}

// === 简单提取（feature/character-recognition-and-simple-mode）===
export interface PersonalityProfile {
  personality: string         // 性格：核心性格特征 + 优缺点
  motivation: string          // 动机：核心目标、欲望、恐惧
  speechStyle: string         // 说话风格：语言习惯、用词偏好、语气
  behaviorPatterns: string    // 行为模式：决策倾向、面对冲突的方式、社交风格
  quotes: string[]            // 代表性台词 3-5 句
}

export interface SimpleExtractionMeta {
  generatedAt: number
  schemaVersion: 1
}

// === 作品级写作文风（feature/book-style-extraction）===
/**
 * 从一本拆书作品提取的"作品级叙事文风"画像。
 * 区别于角色灵魂（人物的说话方式），这是作者的整体叙事风格：
 * 叙事密度、描写克制度、句式、比喻频率、过渡方式等。
 * constitution 是注入生成用的硬约束；samples 是 few-shot 代表原文片段。
 */
export interface BookStyleProfile {
  schemaVersion: 1
  generatedAt: number
  sampledChapterIds: string[]
  narrativeDensity: string
  descriptionWeight: string
  emotionRendering: string
  sentenceStyle: string
  rhetoricDensity: string
  transitionStyle: string
  narrativeVoice: string
  dialogueStyle: string
  thematicHabits: string
  /** 5~8 条注入用"风格宪法"硬约束（由上面维度合成）。 */
  constitution: string
  /** 3~6 段代表原文片段，作为模仿锚点（few-shot）。 */
  samples: string[]
  /**
   * F-011: Voice Preservation 第二层 — 文风蒸馏 voiceStyleGuide。
   * 从 book-analysis 提取的语音风格指导（对话标点风格/段落缩进/引号规范等），
   * 复用 style-extraction-engine 输出，无需额外 LLM 调用。
   */
  voiceStyleGuide?: {
    punctuationStyle: string
    paragraphStyle: string
    dialogueTagStyle: string
  }
  /** 24 维确定性文风指纹报告（零 LLM，可用于写作漂移基线与多书横向对比）。 */
  dimensions24?: StyleDimensions24Report
  /** 双态原文样本对（口语短节拍 + 叙述长句，可用于上下文自动回落锚点）。 */
  dualModeSamples?: DualModeExemplarPair
}

// === 商业网文结构与留存拆解（Issue #56）===
export type StoryHookType =
  | "crisis_imminent"
  | "info_gap_reveal"
  | "faction_pressure"
  | "emotional_break"
  | "profit_reversal"
  | "mystery_seed"
  | "other"

export type PayoffType =
  | "face_slap"
  | "upgrade"
  | "harvest"
  | "reversal"
  | "comedy"
  | "angst"
  | "mystery_reveal"
  | "none"

export interface GoldenThreeHookItem {
  chapterNumber: number
  hookType: StoryHookType
  hookExcerpt: string
}

export interface GoldenThreeAnalysis {
  /** 首冲突出现字符偏移（距第 1 章开头字数）。 */
  firstConflictCharOffset: number
  /** 主角核心困境确立章号。 */
  protagonistDilemmaChapter: number
  /** 金手指 / 核心反差登场章号。 */
  goldfingerOrHookChapter: number
  /** 首轮爽点 / 破局落点章号。 */
  firstPayoffChapter: number
  /** 开篇前 3–10 章留存节奏总结。 */
  openingRetentionSummary: string
  /** 黄金三章章末钩子摘录与类型。 */
  openingHooks: GoldenThreeHookItem[]
}

export interface ChapterMicroRhythm {
  chapterNumber: number
  chapterId?: string
  title: string
  charCount: number
  dialogueRatio: number
  conflict: string
  infoGap: string
  payoffType: PayoffType
  /** 情绪张力分（1-10）。 */
  tensionScore: number
  hookType: StoryHookType
  hookExcerpt: string
}

export interface WorldviewGoldfingerMechanism {
  highConceptPitch: string
  goldfingerCoreRule: string
  costOrCooldown: string
  upgradeLoop: string
  volumeArcPattern: string
}

export interface DesensitizedStructureTemplate {
  schemaVersion: 1
  generatedAt: number
  openingBeatPattern: string[]
  chapterMicroBeatCycle: string[]
  volumeArcTemplate: string
  hookDistributionGuide: string
  antiPlagiarismNotice: string
}

export interface BookStructureProfile {
  schemaVersion: 1
  generatedAt: number
  analyzedChapterRange: {
    start: number
    end: number
  }
  goldenThree: GoldenThreeAnalysis
  chapterBeats: ChapterMicroRhythm[]
  hookCounts: Record<StoryHookType, number>
  payoffCounts: Record<PayoffType, number>
  worldviewGoldfinger: WorldviewGoldfingerMechanism
  desensitizedTemplate: DesensitizedStructureTemplate
  llmEnhanced: boolean
}

// 作品库信息
export interface BookAnalysisLibrary {
  version: 1
  books: Array<{
    id: string
    title: string
    author?: string
    totalChapters: number
    totalWords: number
    createdAt: number
    updatedAt: number
    charactersCount: number
    skillsCount: number
  }>
}

// === 作品库索引（feature/book-analysis-reuse）===
export interface BookLibraryEntry {
  bookId: string
  sourcePath: string         // 标准化路径
  contentHash: string        // fingerprintFileSample 结果
  title: string
  author?: string
  totalChapters: number
  totalWords: number
  charactersCount: number
  skillsCount: number
  status: "completed" | "error" | "partial"
  createdAt: number
  updatedAt: number
}

export interface BookLibrary {
  version: 1
  entries: BookLibraryEntry[]
}

// === 单角色重新提取选项（feature/book-analysis-reuse）===
export type SingleCharacterReextractMode = "simple" | "six-dimension"

export interface SingleCharacterReextractOptions {
  bookPath: string
  bookId: string
  character: ExtractedCharacter
  mode: SingleCharacterReextractMode
  depth?: AnalysisDepth
  llmConfig: LlmConfig
  signal?: AbortSignal
}
