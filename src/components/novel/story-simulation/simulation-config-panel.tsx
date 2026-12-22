import { useTranslation } from "react-i18next"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import { WORD_BUDGET_PRESETS, MODE_VISUAL_INFO } from "@/lib/novel/director"
import type { SimulationMode } from "@/lib/novel/director"
import { useStorySimulationStore } from "@/stores/story-simulation-store"
import { cn } from "@/lib/utils"
import { Info } from "lucide-react"

const MODES: { mode: SimulationMode }[] = [
  { mode: "event-driven" },
  { mode: "free-emergence" },
  { mode: "decision-tree" },
  { mode: "hybrid" },
]

const CHAPTER_OPTIONS = [5, 10, 20, 30, 50]
const ROUND_OPTIONS = [
  { value: 0, label: "storySimulation.roundAuto" },
  { value: 2, label: "storySimulation.roundFast" },
  { value: 3, label: "storySimulation.roundStandard" },
  { value: 5, label: "storySimulation.roundDeep" },
  { value: 8, label: "storySimulation.roundThorough" },
]

const WORD_LABEL_KEYS: Record<number, string> = {
  10000: "storySimulation.words10k",
  30000: "storySimulation.words30k",
  50000: "storySimulation.words50k",
}

const MODE_FEATURE_KEYS = ["feature0", "feature1", "feature2", "feature3"] as const

interface SimulationConfigPanelProps {
  onStart: () => void
}

export function SimulationConfigPanel({ onStart }: SimulationConfigPanelProps) {
  const { t } = useTranslation()
  const mode = useStorySimulationStore((s) => s.mode)
  const userIdea = useStorySimulationStore((s) => s.userIdea)
  const targetWords = useStorySimulationStore((s) => s.targetWords)
  const sourceChapters = useStorySimulationStore((s) => s.sourceChapters)
  const simulationRounds = useStorySimulationStore((s) => s.simulationRounds)
  const directorEnabled = useStorySimulationStore((s) => s.directorEnabled)
  const setMode = useStorySimulationStore((s) => s.setMode)
  const setUserIdea = useStorySimulationStore((s) => s.setUserIdea)
  const setTargetWords = useStorySimulationStore((s) => s.setTargetWords)
  const setSourceChapters = useStorySimulationStore((s) => s.setSourceChapters)
  const setSimulationRounds = useStorySimulationStore((s) => s.setSimulationRounds)
  const setDirectorEnabled = useStorySimulationStore((s) => s.setDirectorEnabled)

  const selectedModeInfo = MODE_VISUAL_INFO[mode]

  return (
    <div className="@container/sim flex w-full min-w-0 flex-col gap-6 p-6 pb-0">
      {/* 1. 仿真模式选择 */}
      <section className="flex flex-col gap-3">
        <h3 className="flex items-center gap-1.5 text-sm font-medium">
          {t("storySimulation.selectMode")}
          <Info className="h-3.5 w-3.5 text-muted-foreground" />
        </h3>
        <div className="grid grid-cols-1 gap-3 @[520px]/sim:grid-cols-2">
          {MODES.map((m) => {
            const info = MODE_VISUAL_INFO[m.mode]
            const isSelected = mode === m.mode
            const modePrefix = `components.novelFinal.runtimeLabels.storySimulationModes.${m.mode}`
            return (
              <button
                key={m.mode}
                type="button"
                aria-pressed={isSelected}
                onClick={() => setMode(m.mode)}
                className={cn(
                  "flex flex-col items-start gap-2 rounded-lg border p-3 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  isSelected
                    ? "border-primary bg-primary/5 ring-2 ring-primary/20"
                    : "border-border hover:border-primary/50 hover:bg-accent/30"
                )}
              >
                <div className="flex w-full items-center justify-between">
                  <span className="text-sm font-medium">{t(`${modePrefix}.name`)}</span>
                  <span className={cn("rounded-full px-2 py-0.5 text-xs font-medium", info.color)}>
                    {t(`${modePrefix}.freedomLabel`)}
                  </span>
                </div>
                <span className="text-xs leading-relaxed text-muted-foreground">{t(`${modePrefix}.shortDesc`)}</span>
              </button>
            )
          })}
        </div>

        {/* 选中模式的详细说明 */}
        {selectedModeInfo && (
          <SelectedModeDetailCard mode={mode} color={selectedModeInfo.color} />
        )}
      </section>
      <div className="grid grid-cols-1 gap-6 @[960px]/sim:grid-cols-2">
        {/* 2. 用户思路 */}
        <section className="flex flex-col gap-3">
          <h3 id="sim-idea-heading" className="text-sm font-medium">{t("storySimulation.yourIdea")}</h3>
          <Textarea
            aria-labelledby="sim-idea-heading" value={userIdea}
            onChange={(e) => setUserIdea(e.target.value)}
            placeholder={t("storySimulation.yourIdeaPlaceholder")}
            rows={4}
          />
        </section>
        {/* 3. 目标字数 */}
        <section className="flex flex-col gap-3">
          <h3 className="text-sm font-medium">{t("storySimulation.targetWords")}</h3>
          <div className="flex flex-wrap items-center gap-2">
            {WORD_BUDGET_PRESETS.map((preset) => (
              <Button
                key={preset}
                variant={targetWords === preset ? "default" : "outline"}
                size="sm"
                onClick={() => setTargetWords(preset)}
              >
                {t(WORD_LABEL_KEYS[preset])}
              </Button>
            ))}
            <span className="text-sm text-muted-foreground">{t("storySimulation.wordsCustom")}</span>
            <Input
              type="number" aria-label={t("storySimulation.wordsCustom")}
              className="w-28"
              value={targetWords}
              min={1}
              onChange={(e) => {
                const val = parseInt(e.target.value, 10)
                if (!isNaN(val) && val > 0) {
                  setTargetWords(val)
                }
              }}
            />
          </div>
        </section>
      </div>
      <div className="grid gap-6 md:grid-cols-2 lg:grid-cols-3">
        {/* 4. 提取章节数量 */}
        <section className="flex flex-col gap-3">
          <h3 className="text-sm font-medium">{t("storySimulation.sourceChapters")}</h3>
          <select
            aria-label={t("storySimulation.sourceChapters")} value={sourceChapters}
            onChange={(e) => setSourceChapters(Number(e.target.value))}
            className="h-8 w-40 rounded-lg border border-input bg-transparent px-2.5 text-sm outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring"
          >
            {CHAPTER_OPTIONS.map((n) => (
              <option key={n} value={n}>
                {t("storySimulation.recentChapters")} {n} {t("storySimulation.chapters")}
              </option>
            ))}
          </select>
        </section>

        {/* 5. 仿真轮次 */}
        <section className="flex flex-col gap-3">
          <h3 className="text-sm font-medium">{t("storySimulation.simulationDepth")}</h3>
          <div className="flex flex-wrap items-center gap-2">
            {ROUND_OPTIONS.map((opt) => (
              <Button
                key={opt.value}
                variant={simulationRounds === opt.value ? "default" : "outline"}
                size="sm"
                onClick={() => setSimulationRounds(opt.value)}
              >
                {t(opt.label)}
              </Button>
            ))}
          </div>
          <p className="text-xs text-muted-foreground">
            {t("storySimulation.roundsHint")}
          </p>
        </section>

        {/* 6. 高级设置 */}
        <section className="flex flex-col gap-3">
          <h3 className="text-sm font-medium">{t("storySimulation.advancedSettings")}</h3>
          <div className="flex min-h-6 items-center gap-2">
            <input
              type="checkbox"
              id="director-enabled"
              checked={directorEnabled}
              onChange={(e) => setDirectorEnabled(e.target.checked)}
              className="h-4 w-4 cursor-pointer rounded border-input"
            />
            <label
              htmlFor="director-enabled"
              className="inline-flex min-h-6 cursor-pointer items-center text-sm font-medium"
            >
              {t("storySimulation.directorEnabled")}
            </label>
          </div>
          <p className="text-xs text-muted-foreground pl-6">
            {t("storySimulation.directorHint")}
          </p>
        </section>
      </div>

      {/* 7. 开始按钮（粘底可见） */}
      <div className="sticky bottom-0 -mx-6 flex justify-end border-t bg-background px-6 py-3 elevation-1">
        <Button onClick={onStart} size="lg">{t("storySimulation.startExtract")}</Button>
      </div>
    </div>
  )
}

function SelectedModeDetailCard({ mode, color }: { mode: SimulationMode; color: string }) {
  const { t } = useTranslation()
  const prefix = `components.novelFinal.runtimeLabels.storySimulationModes.${mode}`
  return (
    <div className="rounded-lg border bg-muted/30 p-4">
      <div className="mb-3 flex items-center gap-2">
        <span className="font-medium">{t("storySimulation.modeTitle", { name: t(`${prefix}.name`) })}</span>
        <span className={cn("ml-auto rounded-full px-2 py-0.5 text-xs", color)}>{t("storySimulation.recommended")}</span>
      </div>
      <div className="mb-3 grid grid-cols-3 gap-2 text-center text-xs">
        <div className="rounded-md bg-background p-2">
          <div className="text-muted-foreground">{t("storySimulation.statRounds")}</div>
          <div className="mt-0.5 font-medium">{t(`${prefix}.roundsLabel`)}</div>
        </div>
        <div className="rounded-md bg-background p-2">
          <div className="text-muted-foreground">{t("storySimulation.statRandomness")}</div>
          <div className="mt-0.5 font-medium">{t(`${prefix}.randomnessLabel`)}</div>
        </div>
        <div className="rounded-md bg-background p-2">
          <div className="text-muted-foreground">{t("storySimulation.statFreedom")}</div>
          <div className="mt-0.5 font-medium">{t(`${prefix}.freedomLabel`)}</div>
        </div>
      </div>
      <div className="mb-2">
        <p className="mb-1.5 text-xs font-medium text-muted-foreground">{t("storySimulation.modeFeatures")}</p>
        <ul className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
          {MODE_FEATURE_KEYS.map((featureKey) => (
            <li key={featureKey} className="flex items-start gap-1.5 text-xs">
              <span className="text-primary">•</span>
              <span>{t(`${prefix}.${featureKey}`)}</span>
            </li>
          ))}
        </ul>
      </div>
      <div className="rounded-md bg-primary/5 p-2 text-xs">
        <span className="font-medium text-primary">{t("storySimulation.bestFor")}</span>
        <span className="text-foreground"> {t(`${prefix}.bestFor`)}</span>
      </div>
    </div>
  )
}
