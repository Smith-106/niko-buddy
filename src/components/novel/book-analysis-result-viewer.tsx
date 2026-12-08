/**
 * 拆书分析结果查看器（重构版）
 * 显示提取的角色列表和生成的 Skills
 */

import { useState, useEffect, useMemo, useRef, type Dispatch, type SetStateAction } from "react"
import { useTranslation } from "react-i18next"
import type { TFunction } from "i18next"
import { Root as DialogRoot, Content as DialogContent, Title as DialogTitle } from "@radix-ui/react-dialog"
import { Button } from "@/components/ui/button"
import { User, X, Plus, Feather } from "lucide-react"
import { useBookAnalysisStore } from "@/stores/book-analysis-store"
import { useWikiStore } from "@/stores/wiki-store"
import { bindCharacterAura, listBindableNovelCharacters, importBookAnalysisSkillsAsAuras, extractSingleCharacter, analyzeWritingStyle, STYLE_DIMENSIONS, upsertWritingStylePreset, setEnabledWritingStyle, getEnabledWritingStyle, resolveModelConfig, loadDepthPreference } from "@/lib/novel"
import type { ImportedBookAnalysisAura, BookAnalysisResult, BookAnalysisMetadata, ExtractedCharacter, CharacterSkill, BookStyleProfile } from "@/lib/novel/character"
import { SimpleProfileCard } from "./book-analysis-simple-profile-card"
import { joinPath } from "@/lib/path-utils"
import { toast } from "@/lib/toast"
import { refreshProjectState } from "@/lib/project-refresh"
import { toErrorMessage } from "@/lib/utils"

type EffectiveBookAnalysisResult =
  | BookAnalysisResult
  | {
      metadata?: BookAnalysisMetadata
      characters: ExtractedCharacter[]
      skills: CharacterSkill[]
      styleProfile?: BookStyleProfile
    }

interface BookAnalysisResultViewerProps {
  projectPath: string
  result?: BookAnalysisResult | null
  onClose: () => void
}

function getCategoryLabel(category: string): string {
  const labels: Record<string, string> = { protagonist: "主角", antagonist: "反派", supporting: "配角", minor: "龙套" }
  return labels[category] || category
}

function getCategoryColor(category: string): string {
  const colors: Record<string, string> = {
    protagonist: "bg-info/10 text-info border-info/20",
    antagonist: "bg-destructive/10 text-destructive border-destructive/20",
    supporting: "bg-success/10 text-success-foreground border-success/20",
    minor: "bg-muted text-muted-foreground border-border",
  }
  return colors[category] || "bg-muted text-muted-foreground border-border"
}

function resolveViewerLlmConfig() {
  const state = useWikiStore.getState()
  return state.aiChatModel
    ? resolveModelConfig(state.aiChatModel, state.llmConfig, state.providerConfigs)
    : state.llmConfig
}

async function runBatchCharacterReextract(params: {
  projectPath?: string
  effectiveResult: EffectiveBookAnalysisResult | null | undefined
  reextractRunning: boolean
  normalizedProjectPath: string
  bookId?: string
  characters: ExtractedCharacter[]
  reextractDepth: "simple" | "six-dimension"
  setReextractRunning: (v: boolean) => void
  setReextractOpen: (v: boolean) => void
}) {
  const { projectPath, effectiveResult, reextractRunning, normalizedProjectPath, bookId, characters, reextractDepth } = params
  if (!projectPath || !effectiveResult || reextractRunning) return
  params.setReextractRunning(true)
  try {
    const llmConfig = resolveViewerLlmConfig()
    const bookPath = joinPath(projectPath, "book-analysis", bookId ?? "unknown")
    const preferredDepth = loadDepthPreference() ?? "standard"
    const updated: ExtractedCharacter[] = []
    for (const c of characters) {
      const { character: fresh } = await extractSingleCharacter({
        bookPath, bookId: bookId ?? "", character: c,
        mode: reextractDepth === "simple" ? "simple" : "six-dimension",
        depth: preferredDepth, llmConfig, signal: undefined,
      })
      updated.push(fresh)
    }
    const storeState = useBookAnalysisStore.getState()
    if (storeState.currentResult) storeState.setCurrentResult({ ...storeState.currentResult, characters: updated })
    useBookAnalysisStore.setState((s) => ({
      tasks: s.tasks.map((t) =>
        t.projectPath === normalizedProjectPath && t.status === "completed" ? { ...t, characters: updated, updatedAt: Date.now() } : t,
      ),
    }))
    toast.success(`已重新提取 ${updated.length} 个角色`)
    params.setReextractOpen(false)
  } catch (err) {
    toast.error(`重新提取失败：${toErrorMessage(err)}`)
  } finally {
    params.setReextractRunning(false)
  }
}

async function runWorkStyleExtraction(params: {
  projectPath?: string
  styleExtracting: boolean
  taskId?: string
  bookId?: string
  setStyleExtracting: (v: boolean) => void
}) {
  const { projectPath, styleExtracting, taskId, bookId } = params
  if (!projectPath || styleExtracting) return
  if (!bookId) { toast.error("未找到作品标识"); return }
  const storeState = useWikiStore.getState()
  if (!storeState.llmConfig) { toast.error("未配置 LLM，请先在设置中配置"); return }
  const llmConfig = resolveViewerLlmConfig()
  const bookPath = joinPath(projectPath, "book-analysis", bookId)
  params.setStyleExtracting(true)
  try {
    const profile = await analyzeWritingStyle(bookPath, llmConfig)
    if (taskId) useBookAnalysisStore.getState().updateTaskStyleProfile(taskId, profile)
    const cur = useBookAnalysisStore.getState().currentResult
    if (cur) useBookAnalysisStore.getState().setCurrentResult({ ...cur, styleProfile: profile })
    toast.success("已提取作品文风")
  } catch (err) {
    toast.error(`提取文风失败：${toErrorMessage(err)}`)
  } finally {
    params.setStyleExtracting(false)
  }
}

async function runToggleWorkStyle(params: {
  projectPath?: string
  styleProfile?: BookStyleProfile
  styleEnabled: boolean
  bookTitle: string
  setStyleEnabledSourceBook: (v: string | null) => void
}) {
  const { projectPath, styleProfile, styleEnabled, bookTitle, setStyleEnabledSourceBook } = params
  if (!projectPath || !styleProfile) return
  try {
    if (styleEnabled) {
      await setEnabledWritingStyle(projectPath, null)
      setStyleEnabledSourceBook(null)
      toast.success("已取消启用该文风")
    } else {
      const preset = await upsertWritingStylePreset(projectPath, { name: `${bookTitle} · 文风`, sourceBook: bookTitle, profile: styleProfile })
      await setEnabledWritingStyle(projectPath, preset.id)
      setStyleEnabledSourceBook(bookTitle)
      toast.success("已启用该文风，生成时会按此文风写作")
    }
  } catch (err) {
    toast.error(`操作失败：${toErrorMessage(err)}`)
  }
}

function runSingleCharacterReextract(params: {
  projectPath?: string
  effectiveResult: EffectiveBookAnalysisResult | null | undefined
  taskBookId?: string
  normalizedProjectPath: string
  character: ExtractedCharacter
  mode: "simple" | "six-dimension"
  setSingleReextractingIds: Dispatch<SetStateAction<Set<string>>>
  setSelectedCharacter: Dispatch<SetStateAction<ExtractedCharacter | null>>
}) {
  const { projectPath, effectiveResult, taskBookId, normalizedProjectPath, character, mode } = params
  if (!projectPath || !effectiveResult) { toast.error("缺少项目信息"); return }
  const baseLlmConfig = useWikiStore.getState().llmConfig
  if (!baseLlmConfig) { toast.error("未配置 LLM，请先在设置中配置"); return }
  const llmConfig = resolveViewerLlmConfig()
  if (!taskBookId) { toast.error("未找到作品标识"); return }

  const bookPath = joinPath(projectPath, "book-analysis", taskBookId)
  const bookTitle = effectiveResult?.metadata?.title
  const bookAuthor = effectiveResult?.metadata?.author
  params.setSingleReextractingIds((prev) => new Set(prev).add(character.id))
  toast.success(`已开始后台${mode === "simple" ? "简单" : "深度"}提取「${character.name}」，可切换到其他角色或关闭此页面`)

  ;(async () => {
    try {
      const { character: fresh } = await extractSingleCharacter({
        bookPath, bookId: taskBookId, character, mode, depth: mode === "simple" ? "fast" : "deep",
        llmConfig, bookTitle, bookAuthor, signal: undefined,
      })
      const storeState = useBookAnalysisStore.getState()
      const currentResult = storeState.currentResult
      if (currentResult) {
        storeState.setCurrentResult({
          ...currentResult,
          characters: (currentResult.characters ?? []).map((c) => (c.id === fresh.id ? fresh : c)),
        })
      }
      useBookAnalysisStore.setState((s) => ({
        tasks: s.tasks.map((t) =>
          t.projectPath === normalizedProjectPath && t.status === "completed"
            ? { ...t, characters: (t.characters ?? []).map((c) => (c.id === fresh.id ? fresh : c)), updatedAt: Date.now() }
            : t,
        ),
      }))
      params.setSelectedCharacter((prev) => (prev?.id === fresh.id ? fresh : prev))
      toast.success(`「${character.name}」${mode === "simple" ? "简单" : "深度"}提取完成`)
    } catch (err) {
      const raw = toErrorMessage(err)
      console.error("[单角色提取] 错误:", raw)
      const safe = raw.replace(/https?:\/\/[^\s"']+/g, "[url]").replace(/(Bearer|Authorization|api[-_]?key)\s*[:=]?\s*[^\s"']+/gi, "[redacted]")
      toast.error(`「${character.name}」${mode === "simple" ? "简单" : "深度"}提取失败：${safe}`)
    } finally {
      params.setSingleReextractingIds((prev) => {
        const next = new Set(prev)
        next.delete(character.id)
        return next
      })
    }
  })()
}

async function runAddSkillsToSoul(params: {
  projectPath?: string
  effectiveResult: EffectiveBookAnalysisResult | null | undefined
  characters: ExtractedCharacter[]
  skills: CharacterSkill[]
  selectedCharacterIds: Set<string>
  setAddingToSoul: (v: boolean) => void
  setImportedAuras: Dispatch<SetStateAction<ImportedBookAnalysisAura[]>>
  setSelectedAuraId: Dispatch<SetStateAction<string>>
  setSelectedCharacterIds: Dispatch<SetStateAction<Set<string>>>
}) {
  const { projectPath, effectiveResult, characters, skills, selectedCharacterIds } = params
  if (!projectPath || !effectiveResult) { toast.error("未找到当前项目或分析结果"); return }
  const selectedSkillIds = skills.filter((skill) => selectedCharacterIds.has(skill.characterId)).map((skill) => skill.id)
  if (selectedSkillIds.length === 0) { toast.info("请先勾选要添加的角色"); return }
  params.setAddingToSoul(true)
  try {
    const imported = await importBookAnalysisSkillsAsAuras(
      projectPath, effectiveResult.metadata as BookAnalysisMetadata, characters, skills, selectedSkillIds,
    )
    params.setImportedAuras((current) => [...current, ...imported])
    params.setSelectedAuraId((current) => current || imported[0]?.auraId || "")
    params.setSelectedCharacterIds(new Set())
    await refreshProjectState(projectPath)
    toast.success(`已添加 ${imported.length} 个角色技能到自定义灵魂`)
  } catch (err) {
    toast.error(`添加失败：${err instanceof Error && err.message ? err.message : "未知错误"}`)
  } finally {
    params.setAddingToSoul(false)
  }
}

async function runBindImportedAura(params: {
  projectPath?: string
  selectedAuraId: string
  selectedNovelCharacterIds: Set<string>
  importedAuras: ImportedBookAnalysisAura[]
  setSelectedNovelCharacterIds: Dispatch<SetStateAction<Set<string>>>
}) {
  const { projectPath, selectedAuraId, selectedNovelCharacterIds, importedAuras } = params
  if (!projectPath || !selectedAuraId || selectedNovelCharacterIds.size === 0) {
    toast.error("请先选择自定义灵魂和至少一个小说人物")
    return
  }
  const names = Array.from(selectedNovelCharacterIds)
  let succeeded = 0
  let failed = 0
  for (const name of names) {
    try {
      await bindCharacterAura(projectPath, { characterName: name, auraId: selectedAuraId })
      succeeded++
    } catch (err) {
      console.error(`[bind] 失败：${name}`, err)
      failed++
    }
  }
  await refreshProjectState(projectPath)
  const auraName = importedAuras.find((item) => item.auraId === selectedAuraId)?.auraName ?? "角色灵魂"
  if (failed === 0) toast.success(`已将「${auraName}」绑定到 ${succeeded} 个小说人物`)
  else toast.info(`绑定完成：成功 ${succeeded}，失败 ${failed}`)
  params.setSelectedNovelCharacterIds(new Set())
}

function useBookAnalysisViewerEffects(params: {
  currentProjectPath?: string
  projectPath: string
  result?: BookAnalysisResult | null
  setError: (v: string) => void
  setBindableCharacters: Dispatch<SetStateAction<string[]>>
  setSelectedNovelCharacterIds: Dispatch<SetStateAction<Set<string>>>
  setStyleEnabledSourceBook: (v: string | null) => void
}) {
  const tasks = useBookAnalysisStore((s) => s.tasks)
  const normalizedProjectPath = params.projectPath.replace(/\\/g, "/")
  const task = tasks.find((item) => item.projectPath === normalizedProjectPath && item.status === "completed")
  const effectiveResult = useMemo(
    () =>
      task
        ? {
            metadata: params.result?.metadata ?? task.metadata,
            characters: task.characters ?? [],
            skills: task.skills ?? [],
            styleProfile: task.styleProfile ?? params.result?.styleProfile,
          }
        : params.result,
    [params.result, task],
  )

  useEffect(() => {
    params.setError(effectiveResult ? "" : "未找到分析结果")
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [effectiveResult])

  useEffect(() => {
    let cancelled = false
    if (!params.currentProjectPath) return
    listBindableNovelCharacters(params.currentProjectPath)
      .then((names) => {
        if (cancelled) return
        params.setBindableCharacters(names)
        params.setSelectedNovelCharacterIds((current) => {
          if (current.size > 0) return current
          return names.length > 0 ? new Set([names[0]]) : new Set()
        })
      })
      .catch(() => {
        if (!cancelled) params.setBindableCharacters([])
      })
    return () => { cancelled = true }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [params.currentProjectPath])

  useEffect(() => {
    let cancelled = false
    if (!params.currentProjectPath) return
    getEnabledWritingStyle(params.currentProjectPath)
      .then((preset) => { if (!cancelled) params.setStyleEnabledSourceBook(preset?.sourceBook ?? null) })
      .catch(() => { if (!cancelled) params.setStyleEnabledSourceBook(null) })
    return () => { cancelled = true }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [params.currentProjectPath])

  const previouslyFocusedRef = useRef<HTMLElement | null>(null)
  if (previouslyFocusedRef.current === null) previouslyFocusedRef.current = document.activeElement as HTMLElement | null
  useEffect(() => {
    return () => {
      /* v8 ignore next -- jsdom 下 activeElement 至少是 body，focus 恒存在 */
      previouslyFocusedRef.current?.focus()
    }
  }, [])

  return { normalizedProjectPath, task, effectiveResult }
}

function ViewerHeaderBar(props: {
  t: TFunction
  bookTitle: string
  charactersCount: number
  reextractOpen: boolean
  setReextractOpen: Dispatch<SetStateAction<boolean>>
  reextractDepth: "simple" | "six-dimension"
  setReextractDepth: (d: "simple" | "six-dimension") => void
  reextractRunning: boolean
  onReextractAll: () => void
  onClose: () => void
}) {
  return (
    <div className="flex items-center justify-between border-b px-6 py-4">
      <div>
        <DialogTitle asChild>
          <h2 className="text-xl font-semibold">{props.t("bookAnalysis.result")}</h2>
        </DialogTitle>
        <p className="text-sm text-muted-foreground mt-1">{props.bookTitle}</p>
      </div>
      <div className="flex items-center gap-2">
        <div className="relative">
          <Button variant="outline" size="sm" onClick={() => props.setReextractOpen((v) => !v)} disabled={props.reextractRunning || props.charactersCount === 0}>
            {props.reextractRunning ? "提取中..." : "重新提取角色"}
          </Button>
          {props.reextractOpen && (
            <div className="absolute right-0 top-full mt-1 z-10 w-56 rounded-md border bg-background p-2 elevation-2 space-y-2">
              <div className="text-xs text-muted-foreground px-1">{props.t("bookAnalysis.extractMethod")}</div>
              <label className="flex items-center gap-2 px-1 text-sm">
                <input type="radio" name="reextract" checked={props.reextractDepth === "simple"} onChange={() => props.setReextractDepth("simple")} />
                简单提取(快速)
              </label>
              <label className="flex items-center gap-2 px-1 text-sm">
                <input type="radio" name="reextract" checked={props.reextractDepth === "six-dimension"} onChange={() => props.setReextractDepth("six-dimension")} />
                深度提取(6 维)
              </label>
              <Button size="sm" className="w-full" onClick={props.onReextractAll} disabled={props.reextractRunning}>开始</Button>
            </div>
          )}
        </div>
        <Button variant="ghost" size="icon" onClick={props.onClose} aria-label="关闭">
          <X className="h-5 w-5 shrink-0" />
        </Button>
      </div>
    </div>
  )
}

function WorkStyleSummarySection(props: {
  t: TFunction
  styleProfile?: BookStyleProfile
  styleEnabled: boolean
  styleExtracting: boolean
  onToggleStyleEnabled: () => void
  onExtractStyle: () => void
}) {
  const { t, styleProfile, styleEnabled, styleExtracting } = props
  return (
    <div className="shrink-0 border-b px-6 py-3">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2 min-w-0">
          <Feather className="h-4 w-4 text-muted-foreground shrink-0" />
          <span className="text-sm font-medium shrink-0">{t("bookAnalysis.workStyle")}</span>
          <span className="text-xs text-muted-foreground truncate">
            {styleProfile ? (styleProfile.narrativeDensity || "已提取") : "尚未提取叙事文风（与角色灵魂相互独立）"}
          </span>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          {styleProfile && (
            <Button variant={styleEnabled ? "default" : "outline"} size="sm" onClick={props.onToggleStyleEnabled}>
              {styleEnabled ? "已启用 ✓" : "启用此文风"}
            </Button>
          )}
          <Button variant="outline" size="sm" onClick={props.onExtractStyle} disabled={styleExtracting}>
            {styleExtracting ? "提取中..." : styleProfile ? "重新提取文风" : "提取文风"}
          </Button>
        </div>
      </div>
      <div className="mt-2 text-xs text-muted-foreground">也可以在拆文库主界面统一管理文风、角色技能和绑定关系。</div>
      {styleProfile && (
        <div className="mt-2 grid grid-cols-2 gap-x-4 gap-y-1 text-xs text-muted-foreground">
          {STYLE_DIMENSIONS.map((d) => (
            <div key={d.key} className="min-w-0">
              <span className="text-foreground">{d.label}：</span>
              <span className="break-all">{(styleProfile[d.key] as string) || "\u2014"}</span>
            </div>
          ))}
        </div>
      )}
      {styleProfile?.constitution && (
        <div className="mt-2 rounded-md bg-muted/40 p-2 text-xs">
          <div className="font-medium">{t("bookAnalysis.styleConstitution")}</div>
          <div className="mt-1 text-muted-foreground whitespace-pre-line leading-5">{styleProfile.constitution}</div>
        </div>
      )}
      {styleProfile?.samples && styleProfile.samples.length > 0 && (
        <div className="mt-2 rounded-md bg-muted/40 p-2 text-xs">
          <div className="font-medium">{t("bookAnalysis.representativeExcerpt")}</div>
          <div className="mt-1 space-y-1">
            {styleProfile.samples.map((sample, i) => (
              <div key={`sample-${sample.slice(0, 32)}-${i}`} className="text-muted-foreground leading-5 border-l-2 border-primary/30 pl-2">{sample}</div>
            ))}
          </div>
        </div>
      )}
      {styleEnabled && (
        <div className="mt-1.5 text-xs text-primary">已启用：生成时会按此文风写作（只模仿写法，不借用样本中的人物 / 剧情 / 设定）</div>
      )}
    </div>
  )
}

function BindImportedAuraBox(props: {
  importedAuras: ImportedBookAnalysisAura[]
  bindableCharacters: string[]
  selectedNovelCharacterIds: Set<string>
  setSelectedNovelCharacterIds: Dispatch<SetStateAction<Set<string>>>
  selectedAuraId: string
  setSelectedAuraId: (id: string) => void
  onBindImportedAura: () => void
}) {
  if (props.importedAuras.length === 0) {
    return (
      <div className="mt-4 rounded-lg border border-dashed bg-muted/10 p-3 text-xs text-muted-foreground">
        先在上方勾选角色并点击「添加所选角色到自定义灵魂」，再回到这里绑定小说人物。
      </div>
    )
  }
  if (props.bindableCharacters.length === 0) return null
  return (
    <div className="mt-4 rounded-lg border bg-muted/10 p-3 space-y-2">
      <div className="flex items-center justify-between">
        <div className="text-xs font-medium text-muted-foreground">绑定小说人物（多选）</div>
        {props.selectedNovelCharacterIds.size > 0 && (
          <span className="text-xs text-muted-foreground">已选 {props.selectedNovelCharacterIds.size}</span>
        )}
      </div>
      <div className="flex flex-col gap-1 max-h-40 overflow-y-auto">
        {props.bindableCharacters.map((name) => {
          const isChecked = props.selectedNovelCharacterIds.has(name)
          return (
            <label key={name} className={`flex items-center gap-2 rounded px-2 py-1 cursor-pointer text-sm hover:bg-muted ${isChecked ? "bg-primary/5" : ""}`}>
              <input
                type="checkbox" checked={isChecked}
                onChange={(e) => {
                  props.setSelectedNovelCharacterIds((prev) => {
                    const next = new Set(prev)
                    if (e.target.checked) next.add(name)
                    else next.delete(name)
                    return next
                  })
                }}
                className="h-3.5 w-3.5 shrink-0 cursor-pointer accent-primary"
              />
              <span className="min-w-0 truncate">{name}</span>
            </label>
          )
        })}
      </div>
      <div className="flex flex-col gap-1.5 pt-1">
        <select value={props.selectedAuraId} onChange={(event) => props.setSelectedAuraId(event.target.value)} className="rounded-md border bg-background px-2 py-1 text-xs">
          {props.importedAuras.map((item) => (<option key={item.auraId} value={item.auraId}>{item.auraName}</option>))}
        </select>
        <Button size="sm" variant="outline" onClick={props.onBindImportedAura} disabled={props.selectedNovelCharacterIds.size === 0 || !props.selectedAuraId}>
          绑定 {props.selectedNovelCharacterIds.size > 0 ? `(${props.selectedNovelCharacterIds.size})` : ""} 并加入灵魂
        </Button>
      </div>
    </div>
  )
}

function CharacterListPanel(props: {
  sortedCharacters: ExtractedCharacter[]
  sortByImportance: boolean
  setSortByImportance: Dispatch<SetStateAction<boolean>>
  selectedCharacterIds: Set<string>
  setSelectedCharacterIds: Dispatch<SetStateAction<Set<string>>>
  onSelectCharacter: (c: ExtractedCharacter) => void
  onSelectAllSkills: () => void
  onClearSkillSelection: () => void
  importedAuras: ImportedBookAnalysisAura[]
  bindableCharacters: string[]
  selectedNovelCharacterIds: Set<string>
  setSelectedNovelCharacterIds: Dispatch<SetStateAction<Set<string>>>
  selectedAuraId: string
  setSelectedAuraId: (id: string) => void
  onBindImportedAura: () => void
}) {
  return (
    <div className="w-1/3 border-r overflow-y-auto min-h-0">
      <div className="p-4 space-y-2">
        {props.sortedCharacters.length === 0 ? (
          <div className="text-center py-8 text-muted-foreground">
            <div>暂无角色数据</div>
            <div className="mt-2 text-xs">拆文完成后，提取到的角色会显示在这里。</div>
          </div>
        ) : (
          <>
            <div className="flex items-center justify-between rounded-md border bg-muted/20 px-3 py-2 text-xs">
              <span className="text-muted-foreground">
                共 {props.sortedCharacters.length} 个角色
                {props.sortByImportance && " · 按重要性排序"}
                {props.selectedCharacterIds.size > 0 && ` · 已选 ${props.selectedCharacterIds.size}`}
              </span>
              <div className="flex gap-1">
                <button type="button" onClick={() => props.setSortByImportance((current) => !current)} className="rounded border px-2 py-0.5 text-foreground hover:bg-muted">
                  {props.sortByImportance ? "恢复原序" : "按重要性排序"}
                </button>
                <button type="button" onClick={props.onSelectAllSkills} className="rounded border px-2 py-0.5 text-foreground hover:bg-muted">全选</button>
                <button type="button" onClick={props.onClearSkillSelection} className="rounded border px-2 py-0.5 text-foreground hover:bg-muted">清空</button>
              </div>
            </div>
            {props.sortedCharacters.map((character) => {
              const isChecked = props.selectedCharacterIds.has(character.id)
              return (
                <div key={character.id} className={`w-full text-left p-4 rounded-lg border transition-colors ${isChecked ? "border-primary bg-primary/5" : "border-border hover:bg-muted"}`}>
                  <div className="flex items-start gap-2">
                    <input
                      type="checkbox" checked={isChecked}
                      onChange={(e) => {
                        props.setSelectedCharacterIds((prev) => {
                          const next = new Set(prev)
                          if (e.target.checked) next.add(character.id)
                          else next.delete(character.id)
                          return next
                        })
                      }}
                      onClick={(e) => e.stopPropagation()}
                      className="mt-1 h-4 w-4 shrink-0 cursor-pointer accent-primary"
                    />
                    <button type="button" className="flex-1 min-w-0 text-left" onClick={() => props.onSelectCharacter(character)}>
                      <div className="flex items-start justify-between gap-2">
                        <div className="flex-1 min-w-0">
                          <div className="font-medium min-w-0 truncate">{character.name}</div>
                          {character.aliases.length > 0 && (
                            <div className="text-xs text-muted-foreground mt-1 min-w-0">
                              <span>别名：</span>
                              <span className="inline-flex flex-wrap items-center gap-1">
                                {character.aliases?.map((a, i) => (
                                  <span key={`${a}-${i}`} className="inline-flex items-center rounded-full border border-border/60 bg-muted/40 px-2 py-0.5 text-xs text-foreground">{a}</span>
                                ))}
                              </span>
                              <span className="sr-only">{`别名：${character.aliases?.join("、")}`}</span>
                            </div>
                          )}
                        </div>
                        <span className={`text-xs px-2 py-0.5 rounded-full border shrink-0 ${getCategoryColor(character.category)}`}>
                          {getCategoryLabel(character.category)}
                        </span>
                      </div>
                      <div className="flex items-center gap-3 mt-2 text-xs text-muted-foreground">
                        <span>重要性: {character.importance}/10</span><span>•</span><span>出现: {character.appearanceCount}次</span>
                      </div>
                    </button>
                  </div>
                </div>
              )
            })}
          </>
        )}
      </div>
      <BindImportedAuraBox
        importedAuras={props.importedAuras} bindableCharacters={props.bindableCharacters}
        selectedNovelCharacterIds={props.selectedNovelCharacterIds} setSelectedNovelCharacterIds={props.setSelectedNovelCharacterIds}
        selectedAuraId={props.selectedAuraId} setSelectedAuraId={props.setSelectedAuraId} onBindImportedAura={props.onBindImportedAura}
      />
    </div>
  )
}

function SingleCharacterReextractSection(props: {
  t: TFunction
  selectedCharacter: ExtractedCharacter
  reextractRunning: boolean
  singleReextractingIds: Set<string>
  onSingleReextract: (character: ExtractedCharacter, mode: "simple" | "six-dimension") => void
}) {
  const { t, selectedCharacter, reextractRunning, singleReextractingIds, onSingleReextract } = props
  return (
    <div className="pt-4 border-t" onClick={(e) => e.stopPropagation()}>
      <div className="text-xs text-muted-foreground mb-2">{t("bookAnalysis.singleCharacterRetry")}</div>
      {singleReextractingIds.has(selectedCharacter.id) && (
        <div className="text-xs text-primary mb-2">
          当前角色「{selectedCharacter.name}」正在后台提取，可切换到其他角色或关闭此页面
        </div>
      )}
      <div className="flex gap-2">
        <Button
          size="sm" variant="outline"
          disabled={reextractRunning || singleReextractingIds.has(selectedCharacter.id)}
          onClick={(e) => {
            e.stopPropagation()
            onSingleReextract(selectedCharacter, "simple")
          }}
        >
          {singleReextractingIds.has(selectedCharacter.id) ? "提取中..." : "再次提取(简单)"}
        </Button>
        <Button
          size="sm" variant="outline"
          disabled={reextractRunning || singleReextractingIds.has(selectedCharacter.id)}
          onClick={(e) => {
            e.stopPropagation()
            onSingleReextract(selectedCharacter, "six-dimension")
          }}
        >
          {singleReextractingIds.has(selectedCharacter.id) ? "提取中..." : "深度提取(6 维)"}
        </Button>
      </div>
    </div>
  )
}

function CharacterDetailPanel(props: {
  t: TFunction
  selectedCharacter: ExtractedCharacter | null
  reextractRunning: boolean
  singleReextractingIds: Set<string>
  onSingleReextract: (character: ExtractedCharacter, mode: "simple" | "six-dimension") => void
}) {
  const { t, selectedCharacter } = props
  return (
    <div className="flex-1 overflow-y-auto min-h-0">
      {selectedCharacter ? (
        <div className="p-6 space-y-6">
          <div>
            <h3 className="text-2xl font-bold">{selectedCharacter.name}</h3>
            {selectedCharacter.aliases.length > 0 && (
              <p className="text-muted-foreground mt-1">
                <span>别名：</span>
                <span className="inline-flex flex-wrap items-center gap-1">
                  {selectedCharacter.aliases?.map((a, i) => (
                    <span key={`${a}-${i}`} className="inline-flex items-center rounded-full border border-border/60 bg-muted/40 px-2 py-0.5 text-xs text-foreground">{a}</span>
                  ))}
                </span>
                <span className="sr-only">{`别名：${selectedCharacter.aliases?.join("、")}`}</span>
              </p>
            )}
          </div>
          <div><h4 className="font-semibold mb-2">{t("bookAnalysis.characterDescription")}</h4><p className="text-sm leading-relaxed">{selectedCharacter.description || "暂无描述"}</p></div>
          <div><h4 className="font-semibold mb-2">{t("bookAnalysis.personalityTraits")}</h4><p className="text-sm leading-relaxed">{selectedCharacter.personality || "暂无"}</p></div>
          <div><h4 className="font-semibold mb-2">{t("bookAnalysis.speakingManner")}</h4><p className="text-sm leading-relaxed">{selectedCharacter.speechStyle || "暂无"}</p></div>
          {selectedCharacter.personalityProfile && !selectedCharacter.sixDimensionResearch && (
            <SimpleProfileCard profile={selectedCharacter.personalityProfile} />
          )}
          {selectedCharacter.relationships.length > 0 && (
            <div>
              <h4 className="font-semibold mb-2">{t("graph.relationNetwork")}</h4>
              <div className="space-y-2">
                {selectedCharacter.relationships.map((rel, idx) => (
                  <div key={`${rel.target}-${idx}`} className="flex items-start gap-2 text-sm">
                    <span className="font-medium">{rel.target}：</span>
                    <span className="text-muted-foreground">{rel.relation}{rel.description && ` - ${rel.description}`}</span>
                  </div>
                ))}
              </div>
            </div>
          )}
          <div className="pt-4 border-t">
            <div className="grid grid-cols-2 gap-4 text-sm">
              <div><span className="text-muted-foreground">{t("bookAnalysis.firstAppearance")}</span><span className="ml-2 font-medium">第 {selectedCharacter.firstAppearance} 章</span></div>
              <div><span className="text-muted-foreground">{t("bookAnalysis.lastAppearance")}</span><span className="ml-2 font-medium">第 {selectedCharacter.lastAppearance} 章</span></div>
              <div><span className="text-muted-foreground">{t("bookAnalysis.appearanceCount")}</span><span className="ml-2 font-medium">{selectedCharacter.appearanceCount} 次</span></div>
              <div><span className="text-muted-foreground">{t("bookAnalysis.importance")}</span><span className="ml-2 font-medium">{selectedCharacter.importance}/10</span></div>
            </div>
          </div>
          <SingleCharacterReextractSection
            t={t} selectedCharacter={selectedCharacter} reextractRunning={props.reextractRunning}
            singleReextractingIds={props.singleReextractingIds} onSingleReextract={props.onSingleReextract}
          />
        </div>
      ) : (
        <div className="flex items-center justify-center h-full text-muted-foreground">请从左侧选择角色查看详情</div>
      )}
    </div>
  )
}

export function BookAnalysisResultViewer({ projectPath, result, onClose }: BookAnalysisResultViewerProps) {
  const { t } = useTranslation()
  const [error, setError] = useState<string>("")
  const [selectedCharacter, setSelectedCharacter] = useState<ExtractedCharacter | null>(null)
  const [sortByImportance, setSortByImportance] = useState(true)
  const [addingToSoul, setAddingToSoul] = useState(false)
  const [selectedCharacterIds, setSelectedCharacterIds] = useState<Set<string>>(new Set())
  const [importedAuras, setImportedAuras] = useState<ImportedBookAnalysisAura[]>([])
  const [bindableCharacters, setBindableCharacters] = useState<string[]>([])
  const [selectedAuraId, setSelectedAuraId] = useState("")
  const [selectedNovelCharacterIds, setSelectedNovelCharacterIds] = useState<Set<string>>(new Set())
  const [reextractOpen, setReextractOpen] = useState(false)
  const [reextractDepth, setReextractDepth] = useState<"simple" | "six-dimension">("simple")
  const [reextractRunning, setReextractRunning] = useState(false)
  const [styleExtracting, setStyleExtracting] = useState(false)
  const [styleEnabledSourceBook, setStyleEnabledSourceBook] = useState<string | null>(null)
  const [singleReextractingIds, setSingleReextractingIds] = useState<Set<string>>(new Set())

  const currentProject = useWikiStore((s) => s.project)
  const { normalizedProjectPath, task, effectiveResult } = useBookAnalysisViewerEffects({
    currentProjectPath: currentProject?.path, projectPath, result,
    setError, setBindableCharacters, setSelectedNovelCharacterIds, setStyleEnabledSourceBook,
  })

  const characters = effectiveResult?.characters || []
  const skills = effectiveResult?.skills || []
  const styleProfile = effectiveResult?.styleProfile
  const bookTitle = effectiveResult?.metadata?.title || "未命名作品"
  const styleEnabled = styleEnabledSourceBook != null && styleEnabledSourceBook === bookTitle
  const sortedCharacters = sortByImportance
    ? [...characters].sort((a, b) => b.importance - a.importance || a.name.localeCompare(b.name, "zh-CN"))
    : characters

  if (error) {
    return (
      <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50" onPointerDown={(e) => { if (e.target === e.currentTarget) onClose() }}>
        <div role="alertdialog" aria-modal="true" aria-label={t("bookAnalysis.resultLoadFailed")} className="bg-background rounded-lg p-6 outline-none">
          <div className="text-center text-destructive">{error}</div>
          <Button onClick={onClose} className="mt-4 w-full">关闭</Button>
        </div>
      </div>
    )
  }

  return (
    <DialogRoot open onOpenChange={(open) => { if (!open) onClose() }}>
      <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50">
        <DialogContent
          asChild aria-describedby={undefined} aria-modal={true}
          onOpenAutoFocus={(event) => {
            event.preventDefault()
            /* v8 ignore next -- 事件派发时 currentTarget 恒为模态容器 */
            ;(event.currentTarget as HTMLElement | null)?.focus()
          }}
          onInteractOutside={(event) => { event.preventDefault() }}
        >
          <div className="w-full max-w-6xl mx-4 bg-background rounded-lg elevation-3 flex flex-col max-h-[90vh] outline-none" tabIndex={-1}>
            <ViewerHeaderBar
              t={t} bookTitle={bookTitle} charactersCount={characters.length}
              reextractOpen={reextractOpen} setReextractOpen={setReextractOpen}
              reextractDepth={reextractDepth} setReextractDepth={setReextractDepth} reextractRunning={reextractRunning}
              onReextractAll={() => void runBatchCharacterReextract({
                projectPath: currentProject?.path, effectiveResult, reextractRunning,
                normalizedProjectPath, bookId: task?.bookId, characters, reextractDepth, setReextractRunning, setReextractOpen,
              })}
              onClose={onClose}
            />
            <div className="flex border-b">
              <div className="flex items-center gap-2 px-6 py-3 border-b-2 border-primary text-foreground font-medium">
                <User className="h-4 w-4 shrink-0" />
                角色列表 ({characters.length})
              </div>
            </div>
            <div className="flex-1 overflow-hidden flex flex-col min-h-0">
              <WorkStyleSummarySection
                t={t} styleProfile={styleProfile} styleEnabled={styleEnabled} styleExtracting={styleExtracting}
                onToggleStyleEnabled={() => void runToggleWorkStyle({
                  projectPath: currentProject?.path, styleProfile, styleEnabled, bookTitle, setStyleEnabledSourceBook,
                })}
                onExtractStyle={() => void runWorkStyleExtraction({
                  projectPath: currentProject?.path, styleExtracting, taskId: task?.id, bookId: task?.bookId, setStyleExtracting,
                })}
              />
              <div className="flex-1 flex min-h-0">
                <CharacterListPanel
                  sortedCharacters={sortedCharacters} sortByImportance={sortByImportance} setSortByImportance={setSortByImportance}
                  selectedCharacterIds={selectedCharacterIds} setSelectedCharacterIds={setSelectedCharacterIds}
                  onSelectCharacter={setSelectedCharacter}
                  onSelectAllSkills={() => setSelectedCharacterIds(new Set(characters.map((c) => c.id)))}
                  onClearSkillSelection={() => setSelectedCharacterIds(new Set())}
                  importedAuras={importedAuras} bindableCharacters={bindableCharacters}
                  selectedNovelCharacterIds={selectedNovelCharacterIds} setSelectedNovelCharacterIds={setSelectedNovelCharacterIds}
                  selectedAuraId={selectedAuraId} setSelectedAuraId={setSelectedAuraId}
                  onBindImportedAura={() => void runBindImportedAura({
                    projectPath: currentProject?.path, selectedAuraId, selectedNovelCharacterIds, importedAuras, setSelectedNovelCharacterIds,
                  })}
                />
                <CharacterDetailPanel
                  t={t} selectedCharacter={selectedCharacter} reextractRunning={reextractRunning}
                  singleReextractingIds={singleReextractingIds}
                  onSingleReextract={(character, mode) => runSingleCharacterReextract({
                    projectPath: currentProject?.path, effectiveResult, taskBookId: task?.bookId,
                    normalizedProjectPath, character, mode, setSingleReextractingIds, setSelectedCharacter,
                  })}
                />
              </div>
            </div>
            <div className="border-t px-6 py-4 flex items-center justify-end gap-2">
              {skills.length > 0 && (
                <Button
                  variant="outline" disabled={addingToSoul || selectedCharacterIds.size === 0}
                  onClick={() => void runAddSkillsToSoul({
                    projectPath: currentProject?.path, effectiveResult, characters, skills, selectedCharacterIds,
                    setAddingToSoul, setImportedAuras, setSelectedAuraId, setSelectedCharacterIds,
                  })}
                >
                  <Plus className="h-4 w-4 mr-2 shrink-0" />
                  {addingToSoul ? "添加中..." : `添加所选角色到自定义灵魂 (${selectedCharacterIds.size})`}
                </Button>
              )}
              <Button onClick={onClose}>关闭</Button>
            </div>
          </div>
        </DialogContent>
      </div>
    </DialogRoot>
  )
}
