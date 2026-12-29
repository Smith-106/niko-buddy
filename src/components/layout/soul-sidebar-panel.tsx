// SPDX-License-Identifier: GPL-3.0-only

import { useTranslation } from "react-i18next"
import { useWikiStore } from "@/stores/wiki-store"
import { Sparkles, Plus } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Pagination, PAGINATION_PAGE_SIZE } from "@/components/ui/pagination"
import { PanelHeaderWithHelp } from "@/components/layout/panel-header-with-help"
import { bindCharacterAura, BUILT_IN_CHARACTER_AURAS, getCharacterAuraBindings, listCharacterAuras, unbindCharacterAura } from "@/lib/novel/character"
import type { CharacterAura, CharacterAuraBinding } from "@/lib/novel/character"
import { useEffect, useMemo, useRef, useState } from "react"
import { toErrorMessage } from "@/lib/utils"

function SoulCharacterListBody({
  selectedSoulSection,
  setSelectedSoulSection,
  selectedSoulId,
  setSelectedSoulId,
  visibleAuraPageItems,
  visibleAurasCount,
  auraPage,
  auraPageCount,
  setAuraPage,
}: {
  selectedSoulSection: "builtIn" | "custom"
  setSelectedSoulSection: (section: "builtIn" | "custom") => void
  selectedSoulId: string | null
  setSelectedSoulId: (id: string | null) => void
  visibleAuraPageItems: CharacterAura[]
  visibleAurasCount: number
  auraPage: number
  auraPageCount: number
  setAuraPage: (updater: (p: number) => number) => void
}) {
  const { t } = useTranslation()
  return (
    <>
      <div className="flex border-b text-xs mb-2">
        <button
          type="button"
          onClick={() => setSelectedSoulSection("builtIn")}
          className={`flex-1 px-3 py-1.5 ${selectedSoulSection === "builtIn" ? "border-b-2 border-primary font-medium" : "text-muted-foreground"}`}
        >
          {t("novel.soul.builtInSoul")}
        </button>
        <button
          type="button"
          onClick={() => setSelectedSoulSection("custom")}
          className={`flex-1 px-3 py-1.5 ${selectedSoulSection === "custom" ? "border-b-2 border-primary font-medium" : "text-muted-foreground"}`}
        >
          {t("novel.soul.customSoul")}
        </button>
      </div>

      {selectedSoulSection === "custom" && (
        <div className="mb-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="w-full justify-start"
            onClick={() => setSelectedSoulId("new-custom-soul")}
          >
            <Plus className="mr-2 h-4 w-4" />
            {t("novel.soul.newCustomSoul")}
          </Button>
        </div>
      )}

      {visibleAuraPageItems.map((aura) => (
        <button
          key={aura.id}
          type="button"
          onClick={() => setSelectedSoulId(aura.id)}
          className={`mb-1 w-full rounded-md px-3 py-2 text-left text-sm transition-colors ${
            selectedSoulId === aura.id ? "qm-selected" : "text-muted-foreground qm-hover"
          }`}
        >
          <div className="font-medium">{aura.name}</div>
          <div className={`mt-1 text-xs ${selectedSoulId === aura.id ? "qm-selected-muted" : ""}`}>
            {aura.category ?? (aura.builtIn ? t("novel.soul.builtInSoul") : t("novel.soul.customSoul"))}
          </div>
        </button>
      ))}

      <Pagination
        page={auraPage + 1}
        pageCount={auraPageCount}
        total={visibleAurasCount}
        onPrev={() => setAuraPage((p) => Math.max(0, p - 1))}
        onNext={() => setAuraPage((p) => Math.min(auraPageCount - 1, p + 1))}
      />

      {selectedSoulSection === "custom" && visibleAurasCount === 0 && (
        <div className="rounded-md border border-dashed px-3 py-4 text-sm text-muted-foreground">
          {t("novel.soul.noCustomSoul")}
        </div>
      )}
    </>
  )
}

function useSoulSidebarData(params: {
  projectPath: string | null
  dataVersion: number
  selectedSoulSection: "builtIn" | "custom"
  setSelectedSoulId: (id: string | null) => void
  bumpDataVersion: () => void
  t: ReturnType<typeof useTranslation>["t"]
}) {
  const { projectPath, dataVersion, selectedSoulSection, setSelectedSoulId, bumpDataVersion, t } = params
  const [auras, setAuras] = useState<CharacterAura[]>(BUILT_IN_CHARACTER_AURAS)
  const [bindings, setBindings] = useState<CharacterAuraBinding[]>([])
  const [message, setMessage] = useState("")
  const [auraPage, setAuraPage] = useState(0)

  const activeProjectPathRef = useRef<string | null>(projectPath)
  activeProjectPathRef.current = projectPath
  const prevProjectPathRef = useRef<string | null>(projectPath)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    const prevPath = prevProjectPathRef.current
    const projectChanged = prevPath !== projectPath
    prevProjectPathRef.current = projectPath

    if (!projectPath) {
      setAuras(BUILT_IN_CHARACTER_AURAS)
      setBindings([])
      setMessage("")
      setAuraPage(0)
      if (projectChanged) setSelectedSoulId(null)
      return
    }
    if (projectChanged && prevPath !== null) {
      setAuras(BUILT_IN_CHARACTER_AURAS)
      setBindings([])
      setMessage("")
      setAuraPage(0)
      setSelectedSoulId(null)
    }

    let cancelled = false
    const targetPath = projectPath
    Promise.all([listCharacterAuras(targetPath), getCharacterAuraBindings(targetPath)])
      .then(([loadedAuras, loadedBindings]) => {
        if (cancelled || !mountedRef.current || activeProjectPathRef.current !== targetPath) return
        setAuras(loadedAuras)
        setBindings(loadedBindings)
      })
      .catch((err) => {
        if (cancelled || !mountedRef.current || activeProjectPathRef.current !== targetPath) return
        console.error("[Soul] aura load failed:", toErrorMessage(err))
      })
    return () => {
      cancelled = true
    }
  }, [projectPath, dataVersion, setSelectedSoulId])

  const builtInAuras = useMemo(() => auras.filter((a) => a.builtIn), [auras])
  const customAuras = useMemo(() => auras.filter((a) => !a.builtIn), [auras])
  const visibleAuras = selectedSoulSection === "builtIn" ? builtInAuras : customAuras
  const auraPageCount = Math.max(1, Math.ceil(visibleAuras.length / PAGINATION_PAGE_SIZE))
  const visibleAuraPageItems = visibleAuras.slice(auraPage * PAGINATION_PAGE_SIZE, (auraPage + 1) * PAGINATION_PAGE_SIZE)
  const auraNameById = useMemo(() => new Map(auras.map((aura) => [aura.id, aura.name])), [auras])

  useEffect(() => { setAuraPage(0) }, [selectedSoulSection])
  useEffect(() => { if (auraPage > auraPageCount - 1) setAuraPage(0) }, [auraPage, auraPageCount])

  async function refreshProjectBindings(targetProjectPath: string): Promise<boolean> {
    const [loadedAuras, loadedBindings] = await Promise.all([
      listCharacterAuras(targetProjectPath),
      getCharacterAuraBindings(targetProjectPath),
    ])
    if (!mountedRef.current || activeProjectPathRef.current !== targetProjectPath) return false
    setAuras(loadedAuras)
    setBindings(loadedBindings)
    return true
  }

  async function handleBindingAuraChange(binding: CharacterAuraBinding, auraId: string) {
    if (!projectPath || !auraId || auraId === binding.auraId) return
    const targetProjectPath = projectPath
    const nextAuraName = auraNameById.get(auraId) ?? auraId
    try {
      await bindCharacterAura(targetProjectPath, {
        characterName: binding.characterName,
        auraId,
        aliases: binding.aliases,
      })
      if (!mountedRef.current || activeProjectPathRef.current !== targetProjectPath) return
      if (!(await refreshProjectBindings(targetProjectPath))) return
      bumpDataVersion()
      setMessage(t("components.layout.soulSidebarPanel.reboundMessage", { character: binding.characterName, aura: nextAuraName }))
    } catch (error) {
      if (!mountedRef.current || activeProjectPathRef.current !== targetProjectPath) return
      setMessage(error instanceof Error && error.message ? error.message : t("components.layout.soulSidebarPanel.rebindFailed"))
    }
  }

  async function handleUnbind(binding: CharacterAuraBinding) {
    if (!projectPath) return
    const targetProjectPath = projectPath
    try {
      await unbindCharacterAura(targetProjectPath, binding.characterName, binding.auraId)
      if (!mountedRef.current || activeProjectPathRef.current !== targetProjectPath) return
      if (!(await refreshProjectBindings(targetProjectPath))) return
      bumpDataVersion()
      setMessage(t("components.layout.soulSidebarPanel.unboundMessage", { character: binding.characterName }))
    } catch (error) {
      if (!mountedRef.current || activeProjectPathRef.current !== targetProjectPath) return
      setMessage(error instanceof Error && error.message ? error.message : t("components.layout.soulSidebarPanel.unbindFailed"))
    }
  }

  return {
    auras, bindings, message, auraPage, setAuraPage, auraPageCount,
    visibleAuras, visibleAuraPageItems, handleBindingAuraChange, handleUnbind,
  }
}

export function SoulSidebarPanel() {
  const { t } = useTranslation()
  const project = useWikiStore((s) => s.project)
  const dataVersion = useWikiStore((s) => s.dataVersion)
  const bumpDataVersion = useWikiStore((s) => s.bumpDataVersion)
  const selectedSoulId = useWikiStore((s) => s.selectedSoulId)
  const setSelectedSoulId = useWikiStore((s) => s.setSelectedSoulId)
  const selectedSoulTab = useWikiStore((s) => s.selectedSoulTab)
  const setSelectedSoulTab = useWikiStore((s) => s.setSelectedSoulTab)
  const selectedSoulSection = useWikiStore((s) => s.selectedSoulSection)
  const setSelectedSoulSection = useWikiStore((s) => s.setSelectedSoulSection)

  const {
    auras, bindings, message, auraPage, setAuraPage, auraPageCount,
    visibleAuras, visibleAuraPageItems, handleBindingAuraChange, handleUnbind,
  } = useSoulSidebarData({
    projectPath: project?.path ?? null,
    dataVersion,
    selectedSoulSection,
    setSelectedSoulId,
    bumpDataVersion,
    t,
  })

  return (
    <div className="flex h-full flex-col">
      <div className="flex shrink-0 items-center justify-between border-b px-3 py-2">
        <div className="flex items-center gap-2 text-sm font-semibold">
          <Sparkles className="h-4 w-4 text-primary" />
          <PanelHeaderWithHelp title={t("nav.soul")} helpKey="soul" />
        </div>
      </div>

      <div className="flex border-b text-xs shrink-0">
        <button
          type="button"
          className={`flex-1 px-2 py-2 ${selectedSoulTab === "project" ? "border-b-2 border-primary font-medium" : "text-muted-foreground"}`}
          onClick={() => setSelectedSoulTab("project")}
        >
          {t("novel.soul.projectSoul")}
        </button>
        <button
          type="button"
          className={`flex-1 px-2 py-2 ${selectedSoulTab === "character" ? "border-b-2 border-primary font-medium" : "text-muted-foreground"}`}
          onClick={() => setSelectedSoulTab("character")}
        >
          {t("novel.soul.characterSoul")}
        </button>
        <button
          type="button"
          data-testid="soul-tab-workstation"
          className={`flex-1 px-2 py-2 ${selectedSoulTab === "workstation" ? "border-b-2 border-primary font-medium" : "text-muted-foreground"}`}
          onClick={() => setSelectedSoulTab("workstation")}
        >
          {t("novel.soul.characterWorkstationTab")}
        </button>
      </div>

      <div className="scroll-fade-bottom subtle-scroll flex-1 overflow-y-auto p-2 pb-5">
        {selectedSoulTab === "project" ? (
          <>
            <button
              type="button"
              onClick={() => setSelectedSoulId("project-soul")}
              className={`mb-1 w-full rounded-md px-3 py-2 text-left text-sm transition-colors ${
                selectedSoulId === "project-soul" ? "qm-selected" : "text-muted-foreground qm-hover"
              }`}
            >
              <div className="font-medium">{t("novel.soul.projectSoulItem")}</div>
              <div className={`mt-1 text-xs ${selectedSoulId === "project-soul" ? "qm-selected-muted" : ""}`}>{t("novel.soul.projectSoulDesc")}</div>
            </button>

            <button
              type="button"
              onClick={() => setSelectedSoulId("de-ai-skill")}
              className={`mb-1 w-full rounded-md px-3 py-2 text-left text-sm transition-colors ${
                selectedSoulId === "de-ai-skill" ? "qm-selected" : "text-muted-foreground qm-hover"
              }`}
            >
              <div className="font-medium">{t("novel.soul.deaiSkill")}</div>
              <div className={`mt-1 text-xs ${selectedSoulId === "de-ai-skill" ? "qm-selected-muted" : ""}`}>{t("novel.soul.deaiGlobalHint")}</div>
            </button>

            <div className="mt-3 rounded-md border bg-muted/20 p-3">
              <div className="text-xs font-medium text-muted-foreground">{t("novel.soul.boundCharacters")}</div>
              {bindings.length > 0 ? (
                <div className="mt-2 space-y-2">
                  {bindings.map((binding) => (
                    <div key={binding.characterName} className="rounded-md border bg-background/80 p-2">
                      <div className="text-xs font-medium text-muted-foreground">{t("novel.soul.novelCharacters")}</div>
                      <div className="mt-1 truncate text-sm font-medium text-foreground">{binding.characterName}</div>
                      <div className="mt-2 flex items-end gap-2">
                        <div className="min-w-0 flex-1">
                          <div className="text-xs font-medium text-muted-foreground">{t("novel.soul.bindSoul")}</div>
                          <select
                            value={binding.auraId}
                            onChange={(event) => void handleBindingAuraChange(binding, event.target.value)}
                            className="mt-1 w-full rounded-md border bg-background px-2 py-1 text-xs outline-none focus:ring-2 focus:ring-ring"
                          >
                            {auras.map((aura) => (
                              <option key={aura.id} value={aura.id}>{aura.name}</option>
                            ))}
                          </select>
                        </div>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="shrink-0 px-2 text-xs text-muted-foreground"
                          onClick={() => void handleUnbind(binding)}
                        >
                          {t("components.layout.soulSidebarPanel.unbind")}
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="mt-2 text-xs text-muted-foreground">{t("novel.soul.noBoundSoul")}</div>
              )}
              {message && <div className="mt-2 text-xs text-muted-foreground">{message}</div>}
            </div>
          </>
        ) : selectedSoulTab === "workstation" ? (
          <div className="space-y-3 rounded-lg border border-border/75 bg-card/70 p-3 text-xs" data-testid="soul-workstation-sidebar-card">
            <div className="font-medium text-foreground">{t("novel.soul.workstationSidebarTitle")}</div>
            <p className="leading-relaxed text-muted-foreground">{t("novel.soul.workstationSidebarDesc")}</p>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="w-full justify-center text-xs"
              onClick={() =>
                useWikiStore.getState().navigateWithReturn?.("canonEditor", {
                  worldLibraryTarget: { sectionId: "people-relations" },
                })
              }
            >
              {t("novel.soul.openWorldRelations")}
            </Button>
          </div>
        ) : (
          <SoulCharacterListBody
            selectedSoulSection={selectedSoulSection}
            setSelectedSoulSection={setSelectedSoulSection}
            selectedSoulId={selectedSoulId}
            setSelectedSoulId={setSelectedSoulId}
            visibleAuraPageItems={visibleAuraPageItems}
            visibleAurasCount={visibleAuras.length}
            auraPage={auraPage}
            auraPageCount={auraPageCount}
            setAuraPage={setAuraPage}
          />
        )}
      </div>
    </div>
  )
}
