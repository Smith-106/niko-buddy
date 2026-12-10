import { Link2, Sparkles } from "lucide-react"
import type { BookAnalysisAuraBindingSummary } from "@/lib/novel/character"
import type { WritingStylePreset } from "@/lib/novel/skills"
import { useTranslation } from "react-i18next"

interface BookAnalysisActiveContextProps {
  enabledStyle: WritingStylePreset | null
  bindings: BookAnalysisAuraBindingSummary[]
}

export function BookAnalysisActiveContext({ enabledStyle, bindings }: BookAnalysisActiveContextProps) {
  const { t } = useTranslation()
  return (
    <aside className="flex max-h-64 min-h-0 w-full shrink-0 flex-col border-t bg-background lg:max-h-none lg:w-80 lg:border-t-0 lg:border-l">
      <div className="border-b px-4 py-3">
        <div className="text-sm font-semibold">{t("bookAnalysis.activeContextTitle")}</div>
        <div className="mt-1 text-xs text-muted-foreground">{t("bookAnalysis.activeContextHint")}</div>
      </div>
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4">
        <section className="rounded-lg border bg-primary/5 p-3">
          <div className="flex items-center gap-2 text-sm font-medium">
            <Sparkles className="h-4 w-4 text-primary" />
            {t("bookAnalysis.activeContext.enabledStyleTitle")}
          </div>
          {enabledStyle ? (
            <>
              <div className="mt-2 text-sm">
                {t("bookAnalysis.activeContext.styleSourceLabel", { book: enabledStyle.sourceBook })}
              </div>
              <p className="mt-2 text-xs leading-5 text-muted-foreground">
                {t("bookAnalysis.activeContext.singleStyleRuleHint")}
              </p>
            </>
          ) : (
            <p className="mt-2 text-xs leading-5 text-muted-foreground">{t("bookAnalysis.noStyleEnabled")}</p>
          )}
        </section>
        <section className="rounded-lg border p-3">
          <div className="flex items-center gap-2 text-sm font-medium">
            <Link2 className="h-4 w-4 text-primary" />
            {t("bookAnalysis.activeContext.characterBindingsTitle")}
          </div>
          <div className="mt-3 space-y-2">
            {bindings.length === 0 ? (
              <p className="text-xs leading-5 text-muted-foreground">{t("bookAnalysis.noCharacterBound")}</p>
            ) : (
              bindings.map((binding) => (
                <div key={`${binding.characterName}-${binding.auraId}`} className="rounded-md bg-muted/40 px-3 py-2 text-xs">
                  {binding.characterName} → {binding.auraName || t("bookAnalysis.activeContext.unknownAuraName")}
                </div>
              ))
            )}
          </div>
        </section>
      </div>
    </aside>
  )
}
