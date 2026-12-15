import { useTranslation } from "react-i18next"
import { Label } from "@/components/ui/label"
import { cn } from "@/lib/utils"
import {
  OUT_OF_BOX_WRITING_PRESETS,
  type CuratedWritingPresetId,
  type OutOfBoxWritingPresetId,
} from "@/lib/novel/skills"

export interface CreateProjectWritingPresetPickerProps {
  selected: OutOfBoxWritingPresetId
  recommendedId: CuratedWritingPresetId
  onSelect: (presetId: OutOfBoxWritingPresetId) => void
  disabled?: boolean
}

/** P1-D：新建小说项目开箱写作预设选择器（仅 novelMode 开启时渲染）。 */
export function CreateProjectWritingPresetPicker({
  selected,
  recommendedId,
  onSelect,
  disabled = false,
}: CreateProjectWritingPresetPickerProps) {
  const { t } = useTranslation()
  const isNoneSelected = selected === "none"

  return (
    <div data-testid="create-project-writing-preset-picker" className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <Label>{t("project.writingPresetLabel", { defaultValue: "开箱写作预设" })}</Label>
        <button
          type="button"
          disabled={disabled}
          data-testid="writing-preset-option-none"
          aria-pressed={isNoneSelected}
          onClick={() => onSelect("none")}
          className={cn(
            "rounded border px-2 py-0.5 text-xs transition-colors hover:bg-accent disabled:pointer-events-none disabled:opacity-50",
            isNoneSelected
              ? "border-primary bg-accent font-medium text-foreground ring-1 ring-primary"
              : "border-border text-muted-foreground",
          )}
        >
          {t("project.writingPresetNone", { defaultValue: "暂不应用预设" })}
        </button>
      </div>
      <p className="text-xs text-muted-foreground">
        {t("project.writingPresetHint", {
          defaultValue: "建项后自动配置对应流派的技法技能与提示词，后续可随时在设置中切换或回滚。",
        })}
      </p>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        {OUT_OF_BOX_WRITING_PRESETS.map((preset) => {
          const isSelected = selected === preset.id
          const isRecommended = preset.id === recommendedId
          const label = t(`project.writingPreset.${preset.id}.label`, { defaultValue: preset.label })
          const description = t(`project.writingPreset.${preset.id}.description`, {
            defaultValue: preset.description,
          })

          return (
            <button
              key={preset.id}
              type="button"
              disabled={disabled}
              data-testid={`writing-preset-option-${preset.id}`}
              aria-pressed={isSelected}
              onClick={() => onSelect(preset.id)}
              className={cn(
                "flex flex-col gap-1 rounded-md border p-2.5 text-left transition-colors hover:bg-accent disabled:pointer-events-none disabled:opacity-50",
                isSelected
                  ? "border-primary bg-accent ring-1 ring-primary"
                  : "border-border bg-background",
              )}
            >
              <span className="flex items-center justify-between gap-1.5">
                <span className="text-sm font-medium leading-tight">{label}</span>
                {isRecommended ? (
                  <span
                    data-testid={`writing-preset-recommended-${preset.id}`}
                    className="shrink-0 rounded bg-primary/15 px-1.5 py-0.5 text-[10px] font-medium text-primary"
                  >
                    {t("project.writingPresetRecommended", { defaultValue: "推荐" })}
                  </span>
                ) : null}
              </span>
              <span className="text-xs leading-snug text-muted-foreground">{description}</span>
              <span className="flex flex-wrap gap-1 pt-0.5">
                {preset.genreTagKeys.map((tagKey, index) => (
                  <span
                    key={tagKey}
                    data-testid={`writing-preset-tag-${preset.id}-${tagKey}`}
                    className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground"
                  >
                    {t(`project.writingPreset.${preset.id}.tags.${tagKey}`, {
                      defaultValue: preset.genreTags[index],
                    })}
                  </span>
                ))}
              </span>
            </button>
          )
        })}
      </div>
    </div>
  )
}
