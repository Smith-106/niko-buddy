import type { Dispatch, ReactNode, SetStateAction } from "react"
import type { TFunction } from "i18next"
import { AlertTriangle, Link2, Plus, Sparkles, Trash2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import { EditorialEmptyState } from "@/components/ui/editorial-empty-state"
import { Label } from "@/components/ui/label"
import { Pagination } from "@/components/ui/pagination"
import { WikiReader } from "@/components/editor/wiki-reader"
import type { CharacterAura, CharacterAuraBinding, CharacterAuraGenerationProgress } from "@/lib/novel/character"
import {
  AuraDetails,
  CustomAuraForm,
  EMPTY_AURA_PREVIEW_MESSAGE,
  type AuraFormState,
} from "./character-aura-panels"

export interface CharacterAuraViewLabels {
  sidebarTitle: string
  sidebarHint: string
  builtInTab: string
  customTab: string
  newCustomBtn: string
  customCategoryFallback: string
  noCustomYet: string
  bindHeading: string
  bindAriaFallback: string
  bindBtn: string
  aliasPrefix: string
  aliasSuffix: string
  aliasJoiner: string
  safetyNotice: string
  previewBtn: string
  customBadge: string
  builtInBadge: string
  emptyCustomMainHint: string
}

/** 渲染项目灵魂与角色灵魂顶部切换标签栏。 */
export function CharacterAuraTabBar({
  soulTab,
  t,
  onSelectTab,
}: {
  soulTab: "project" | "character"
  t: TFunction
  onSelectTab: (tab: "project" | "character") => void
}) {
  return (
    <div className="flex border-b shrink-0">
      <button
        role="tab"
        aria-selected={soulTab === "project"}
        className={`flex-1 py-3 text-sm font-medium border-b-2 transition-colors ${
          soulTab === "project"
            ? "border-primary text-primary"
            : "border-transparent text-muted-foreground hover:text-foreground"
        }`}
        onClick={() => onSelectTab("project")}
      >
        {t("novel.soul.projectSoul")}
      </button>
      <button
        role="tab"
        aria-selected={soulTab === "character"}
        className={`flex-1 py-3 text-sm font-medium border-b-2 transition-colors ${
          soulTab === "character"
            ? "border-primary text-primary"
            : "border-transparent text-muted-foreground hover:text-foreground"
        }`}
        onClick={() => onSelectTab("character")}
      >
        {t("novel.soul.characterSoul")}
      </button>
    </div>
  )
}

interface CharacterAuraSidebarProps {
  section: "builtIn" | "custom"
  effectiveSection: "builtIn" | "custom"
  visibleAurasCount: number
  pageItems: CharacterAura[]
  selectedId: string | undefined
  auraPage: number
  auraPageCount: number
  isGenerating: boolean
  labels: CharacterAuraViewLabels
  t: TFunction
  onSelectBuiltIn: () => void
  onSelectCustom: () => void
  onStartCreate: () => void
  onSelectAura: (aura: CharacterAura) => void
  onPrevPage: () => void
  onNextPage: () => void
}

/** 渲染角色灵魂左侧分节与分页列表栏。 */
export function CharacterAuraSidebar({
  section,
  effectiveSection,
  visibleAurasCount,
  pageItems,
  selectedId,
  auraPage,
  auraPageCount,
  isGenerating,
  labels,
  t,
  onSelectBuiltIn,
  onSelectCustom,
  onStartCreate,
  onSelectAura,
  onPrevPage,
  onNextPage,
}: CharacterAuraSidebarProps) {
  return (
    <aside className="flex w-72 shrink-0 flex-col border-r bg-muted/30">
      <div className="border-b p-4">
        <h1 className="flex items-center gap-2 text-lg font-semibold">
          <Sparkles className="h-5 w-5 shrink-0 text-primary" />
          {labels.sidebarTitle}
        </h1>
        <p className="mt-2 text-xs leading-5 text-muted-foreground">{labels.sidebarHint}</p>
      </div>

      <div className="flex border-b text-sm">
        <button
          type="button"
          onClick={onSelectBuiltIn}
          disabled={isGenerating}
          className={`flex-1 px-3 py-2 ${section === "builtIn" ? "border-b-2 border-primary font-medium" : "text-muted-foreground"} ${isGenerating ? "cursor-not-allowed opacity-60" : ""}`}
        >
          {labels.builtInTab}
        </button>
        <button
          type="button"
          onClick={onSelectCustom}
          disabled={isGenerating}
          className={`flex-1 px-3 py-2 ${section === "custom" ? "border-b-2 border-primary font-medium" : "text-muted-foreground"} ${isGenerating ? "cursor-not-allowed opacity-60" : ""}`}
        >
          {labels.customTab}
        </button>
      </div>

      {effectiveSection === "custom" && (
        <div className="border-b p-2">
          <Button
            type="button"
            variant="outline"
            className="w-full justify-start"
            onClick={onStartCreate}
            disabled={isGenerating}
          >
            <Plus className="mr-2 h-4 w-4 shrink-0" />
            {labels.newCustomBtn}
          </Button>
        </div>
      )}

      <div className="flex-1 overflow-y-auto p-2">
        {pageItems.map((aura) => (
          <button
            key={aura.id}
            type="button"
            disabled={isGenerating}
            onClick={() => onSelectAura(aura)}
            className={`mb-1 w-full rounded-md px-3 py-2 text-left text-sm transition-colors ${selectedId === aura.id ? "qm-selected" : "text-muted-foreground qm-hover"} ${isGenerating ? "cursor-not-allowed opacity-60" : ""}`}
          >
            <div className="font-medium">{aura.name}</div>
            <div className={`mt-1 text-xs ${selectedId === aura.id ? "qm-selected-muted" : ""}`}>
              {aura.category ?? labels.customCategoryFallback}
            </div>
            <div className={`mt-1 line-clamp-2 text-xs ${selectedId === aura.id ? "qm-selected-muted" : ""}`}>
              {aura.styleDescription}
            </div>
          </button>
        ))}

        <Pagination
          page={auraPage + 1}
          pageCount={auraPageCount}
          total={visibleAurasCount}
          onPrev={onPrevPage}
          onNext={onNextPage}
        />

        {effectiveSection === "custom" && visibleAurasCount === 0 && (
          <div className="rounded-md border border-dashed px-3 py-4 text-sm text-muted-foreground">
            <div>{labels.noCustomYet}</div>
            <div className="mt-2 text-xs">{t("novel.soul.createFirstHint")}</div>
          </div>
        )}
      </div>
    </aside>
  )
}

interface CharacterAuraBindingCardProps {
  fieldIdPrefix: string
  hasSelected: boolean
  characterName: string
  characterAliases: string
  characterOptions: string[]
  selectedBindings: CharacterAuraBinding[]
  isGenerating: boolean
  message: string
  labels: CharacterAuraViewLabels
  t: TFunction
  onChangeCharacterName: (name: string) => void
  onChangeCharacterAliases: (aliases: string) => void
  onBind: () => void
  onUnbind: (characterName: string) => void
}

/** 渲染小说人物绑定、别名输入与当前已绑定标签卡片。 */
export function CharacterAuraBindingCard({
  fieldIdPrefix,
  hasSelected,
  characterName,
  characterAliases,
  characterOptions,
  selectedBindings,
  isGenerating,
  message,
  labels,
  t,
  onChangeCharacterName,
  onChangeCharacterAliases,
  onBind,
  onUnbind,
}: CharacterAuraBindingCardProps) {
  return (
    <div className="rounded-lg border bg-card p-4">
      <h3 className="mb-2 font-semibold">{labels.bindHeading}</h3>
      <p className="mb-3 text-sm text-muted-foreground">{t("novel.soul.bindHint")}</p>
      <div className="flex gap-2">
        <select
          aria-label={t("novel.soul.bindCharacterLabel", labels.bindAriaFallback)}
          value={characterName}
          onChange={(event) => onChangeCharacterName(event.target.value)}
          className="flex-1 rounded-md border bg-background px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-ring"
          disabled={characterOptions.length === 0 || isGenerating}
        >
          {characterOptions.length === 0 ? (
            <option value="">{t("novel.soul.addCharacterFirst")}</option>
          ) : (
            characterOptions.map((option) => (
              <option key={option} value={option}>{option}</option>
            ))
          )}
        </select>
        <Button onClick={onBind} disabled={!hasSelected || !characterName.trim() || isGenerating || characterOptions.length === 0}>
          <Link2 className="mr-2 h-4 w-4 shrink-0" />
          {labels.bindBtn}
        </Button>
      </div>
      <div className="mt-3">
        <Label htmlFor={`${fieldIdPrefix}-alias`}>{t("novel.soul.aliasLabel")}</Label>
        <input
          id={`${fieldIdPrefix}-alias`}
          type="text"
          className="mt-1 w-full rounded-md border bg-background px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-ring"
          value={characterAliases}
          onChange={(event) => onChangeCharacterAliases(event.target.value)}
          placeholder={t("novel.soul.aliasPlaceholder")}
          disabled={characterOptions.length === 0 || isGenerating}
        />
        <p className="mt-1 text-xs text-muted-foreground">{t("novel.soul.aliasHint")}</p>
      </div>
      <div className="mt-3 rounded-md border bg-muted/20 p-3">
        <div className="text-xs font-medium text-muted-foreground">{t("novel.soul.currentBound")}</div>
        {selectedBindings.length > 0 ? (
          <div className="mt-2 flex flex-wrap gap-2">
            {selectedBindings.map((binding) => (
              <button
                key={`${binding.auraId}:${binding.characterName}`}
                type="button"
                onClick={() => onUnbind(binding.characterName)}
                className="inline-flex max-w-full items-center gap-1 rounded-full border border-border/70 bg-background px-3 py-1 text-xs qm-hover"
              >
                <span className="min-w-0 truncate">
                  {binding.characterName}
                  {binding.aliases?.length ? (
                    <>
                      <span aria-hidden="true">{labels.aliasPrefix}</span>
                      <span className="inline-flex items-center gap-1">
                        {binding.aliases.map((a, i) => (
                          <span
                            key={`${a}-${i}`}
                            className="inline-flex items-center rounded-full border border-border/50 bg-muted/40 px-1.5 py-px text-xs"
                          >
                            {a}
                          </span>
                        ))}
                      </span>
                      <span aria-hidden="true">{labels.aliasSuffix}</span>
                      <span className="sr-only">{`${labels.aliasPrefix}${binding.aliases.join(labels.aliasJoiner)}${labels.aliasSuffix}`}</span>
                    </>
                  ) : (
                    ""
                  )}
                </span>
                <Trash2 className="h-3 w-3 shrink-0 text-destructive" />
              </button>
            ))}
          </div>
        ) : (
          <div className="mt-2 text-xs text-muted-foreground">{t("novel.soul.currentUnbound")}</div>
        )}
      </div>
      {message && <div role="status" className="mt-3 text-sm text-muted-foreground">{message}</div>}
    </div>
  )
}

/** 渲染合规提示与灵魂注入预览卡片。 */
export function CharacterAuraPreviewSection({
  fieldIdPrefix,
  hasProject,
  auraPreviewTask,
  auraPreview,
  auraPreviewLoading,
  labels,
  t,
  onChangeTask,
  onPreview,
}: {
  fieldIdPrefix: string
  hasProject: boolean
  auraPreviewTask: string
  auraPreview: string
  auraPreviewLoading: boolean
  labels: CharacterAuraViewLabels
  t: TFunction
  onChangeTask: (value: string) => void
  onPreview: () => void
}) {
  return (
    <>
      <div className="rounded-lg border bg-card p-4">
        <div className="flex items-start gap-3">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
          <div className="text-sm leading-6 text-muted-foreground">{labels.safetyNotice}</div>
        </div>
      </div>

      <div className="rounded-lg border bg-card p-4">
        <h3 className="mb-2 font-semibold">{t("novel.soul.injectPreview")}</h3>
        <p className="mb-3 text-sm text-muted-foreground">{t("novel.soul.previewHint")}</p>
        <Label htmlFor={`${fieldIdPrefix}-task`}>{t("novel.soul.taskLabel")}</Label>
        <textarea
          id={`${fieldIdPrefix}-task`}
          className="mt-1 min-h-20 w-full rounded-md border bg-background px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-ring"
          value={auraPreviewTask}
          onChange={(event) => onChangeTask(event.target.value)}
          placeholder={t("novel.soul.taskPlaceholder")}
        />
        <div className="mt-3 flex items-center gap-2">
          <Button onClick={onPreview} disabled={!hasProject || !auraPreviewTask.trim() || auraPreviewLoading}>
            {labels.previewBtn}
          </Button>
          {auraPreviewLoading && <span className="text-sm text-muted-foreground">{t("novel.soul.building")}</span>}
        </div>
        <div className="mt-3 rounded-md border bg-muted/20 p-3 text-sm leading-6 text-muted-foreground">
          {auraPreview ? <WikiReader body={auraPreview} /> : EMPTY_AURA_PREVIEW_MESSAGE}
        </div>
      </div>
    </>
  )
}

/** 角色灵魂主工作区双栏网格：宽屏左栏承载绑定与预览，右栏承载详情/表单。 */
export function CharacterAuraWorkspaceGrid({
  left,
  right,
}: {
  left: ReactNode
  right: ReactNode
}) {
  return (
    <div className="flex w-full min-w-0 flex-col gap-6 @[1024px]/aura:grid @[1024px]/aura:grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)] @[1024px]/aura:items-start">
      <div className="flex min-w-0 flex-col gap-6">{left}</div>
      <div className="min-w-0">{right}</div>
    </div>
  )
}

/** 渲染自定义灵魂表单、详情页、空提示或内置灵魂详情页。 */
export function CharacterAuraDetailSection({
  effectiveSection,
  showCustomEditor,
  selected,
  form,
  setForm,
  mode,
  isGenerating,
  generationProgress,
  canFork,
  labels,
  onCreate,
  onUpdate,
  onDelete,
  onCancel,
  onEdit,
  onFork,
}: {
  effectiveSection: "builtIn" | "custom"
  showCustomEditor: boolean
  selected: CharacterAura | null
  form: AuraFormState
  setForm: Dispatch<SetStateAction<AuraFormState>>
  mode: "create" | "edit"
  isGenerating: boolean
  generationProgress: CharacterAuraGenerationProgress | null
  canFork: boolean
  labels: CharacterAuraViewLabels
  onCreate: () => void
  onUpdate: () => void
  onDelete: () => void
  onCancel: () => void
  onEdit: (aura: CharacterAura) => void
  onFork: (aura: CharacterAura) => void
}) {
  if (effectiveSection === "custom") {
    if (showCustomEditor) {
      return (
        <CustomAuraForm
          form={form}
          setForm={setForm}
          onCreate={onCreate}
          onUpdate={onUpdate}
          onDelete={onDelete}
          onCancel={onCancel}
          mode={mode}
          editing={Boolean(selected && !selected.builtIn)}
          isGenerating={isGenerating}
          generationProgress={generationProgress}
        />
      )
    }
    if (selected) {
      return (
        <AuraDetails
          aura={selected}
          badgeLabel={labels.customBadge}
          onEdit={() => onEdit(selected)}
          onDelete={onDelete}
          actionsDisabled={isGenerating}
        />
      )
    }
    return (
      <EditorialEmptyState
        surface="plain"
        icon={<Sparkles className="h-5 w-5" />}
        title={labels.emptyCustomMainHint}
      />
    )
  }

  if (selected && selected.builtIn) {
    return (
      <AuraDetails
        aura={selected}
        badgeLabel={labels.builtInBadge}
        onFork={canFork ? () => onFork(selected) : undefined}
        actionsDisabled={isGenerating}
      />
    )
  }

  return null
}
