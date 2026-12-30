import { useState, useMemo, useRef, useEffect, useId, useCallback } from "react"
import { useTranslation } from "react-i18next"
import { ChevronDown, Check, Settings2 } from "lucide-react"
import { createPortal } from "react-dom"
import { Button } from "@/components/ui/button"
import { useWikiStore, type SavedModel } from "@/stores/wiki-store"
import { LLM_PRESETS } from "@/lib/llm-config/llm-presets"
import { isImeComposing } from "@/lib/keyboard-utils"

interface ChatModelSelectorProps {
  value: string
  onChange: (model: string) => void
  disabled?: boolean
}

interface ModelGroup {
  id: string
  label: string
  models: SavedModel[]
}

interface FlatModelOption {
  key: string
  groupId: string
  model: SavedModel
}

interface DropdownStyle {
  left: number
  top?: number
  bottom?: number
  width: number
  maxHeight: number
}

const DROPDOWN_MAX_HEIGHT = 400
const DROPDOWN_GAP = 6
const VIEWPORT_PADDING = 4

function computeModelPopoverPosition(rect: DOMRect): DropdownStyle {
  const width = Math.min(Math.max(rect.width, 300), Math.max(200, window.innerWidth - VIEWPORT_PADDING * 2))
  const left = Math.max(VIEWPORT_PADDING, Math.min(rect.left, window.innerWidth - width - VIEWPORT_PADDING))
  const availableAbove = rect.top
  const availableBelow = window.innerHeight - rect.bottom
  if (availableAbove >= DROPDOWN_MAX_HEIGHT + DROPDOWN_GAP || (availableAbove >= availableBelow && availableAbove > 0)) {
    return {
      left,
      bottom: Math.max(VIEWPORT_PADDING, window.innerHeight - rect.top + DROPDOWN_GAP),
      width,
      maxHeight: Math.min(DROPDOWN_MAX_HEIGHT, Math.max(120, rect.top - DROPDOWN_GAP - VIEWPORT_PADDING)),
    }
  }
  return {
    left,
    top: rect.bottom + DROPDOWN_GAP,
    width,
    maxHeight: Math.min(DROPDOWN_MAX_HEIGHT, Math.max(120, availableBelow - DROPDOWN_GAP - VIEWPORT_PADDING)),
  }
}

function buildModelGroups(
  providerConfigs: ReturnType<typeof useWikiStore.getState>["providerConfigs"],
  customFallbackLabel: string,
): ModelGroup[] {
  const groups: ModelGroup[] = []
  const builtinKeys = Object.keys(providerConfigs).filter((k) => !k.startsWith("custom-"))
  for (const key of builtinKeys) {
    const config = providerConfigs[key]
    if (config.enabled !== true) continue
    const models =
      config.savedModels && config.savedModels.length > 0
        ? config.savedModels
        : config.model?.trim()
          ? [{ id: `${key}-default`, name: config.model.trim(), model: config.model.trim(), createdAt: 0 }]
          : []
    if (models.length > 0) {
      const preset = LLM_PRESETS.find((p) => p.id === key)
      groups.push({ id: key, label: preset?.label || config.label || key, models })
    }
  }
  const customKeys = Object.keys(providerConfigs).filter((k) => k.startsWith("custom-"))
  for (const key of customKeys) {
    const config = providerConfigs[key]
    if (config.enabled === false) continue
    const models =
      config.savedModels && config.savedModels.length > 0
        ? config.savedModels
        : config.model?.trim()
          ? [{ id: `${key}-default`, name: config.model.trim(), model: config.model.trim(), createdAt: 0 }]
          : []
    if (models.length > 0) {
      groups.push({ id: key, label: config.label || customFallbackLabel, models })
    }
  }
  return groups
}

function resolveSelectedModel(value: string, modelGroups: ModelGroup[]): SavedModel | null {
  if (!value) return null
  const slashIdx = value.indexOf("/")
  if (slashIdx > 0) {
    const providerId = value.slice(0, slashIdx)
    const modelId = value.slice(slashIdx + 1)
    const group = modelGroups.find((g) => g.id === providerId)
    const found = group?.models.find((m) => m.model === modelId)
    if (found) return found
  }
  for (const group of modelGroups) {
    const found = group.models.find((m) => m.model === value)
    if (found) return found
  }
  return null
}

function ModelSelectorPopover({
  listboxId,
  listboxRef,
  ariaLabel,
  dropdownStyle,
  modelGroups,
  flatOptions,
  value,
  activeIndex,
  optionRefs,
  onHoverIndex,
  onSelect,
  onDismiss,
}: {
  listboxId: string
  listboxRef: React.RefObject<HTMLDivElement | null>
  ariaLabel: string
  dropdownStyle: DropdownStyle
  modelGroups: ModelGroup[]
  flatOptions: FlatModelOption[]
  value: string
  activeIndex: number
  optionRefs: React.MutableRefObject<Array<HTMLButtonElement | null>>
  onHoverIndex: (idx: number) => void
  onSelect: (modelKey: string) => void
  onDismiss: () => void
}) {
  let runningIndex = 0
  return createPortal(
    <>
      <div className="fixed inset-0 z-40" onClick={onDismiss} />
      <div
        ref={listboxRef}
        id={listboxId}
        role="listbox"
        aria-label={ariaLabel}
        aria-activedescendant={flatOptions[activeIndex] ? `${listboxId}-opt-${activeIndex}` : undefined}
        className="fixed z-50 rounded-md border bg-popover p-1 elevation-2"
        style={{
          left: dropdownStyle.left,
          ...(dropdownStyle.top !== undefined ? { top: dropdownStyle.top } : {}),
          ...(dropdownStyle.bottom !== undefined ? { bottom: dropdownStyle.bottom } : {}),
          width: dropdownStyle.width,
          maxHeight: dropdownStyle.maxHeight,
          overflowY: "auto",
        }}
      >
        {modelGroups.map((group, groupIdx) => (
          <div key={group.id} role="group" aria-label={group.label}>
            {groupIdx > 0 && <div className="my-1 h-px bg-border" />}
            <div className="px-3 py-1.5 text-xs font-medium uppercase tracking-wider text-muted-foreground">
              {group.label}
            </div>
            {group.models.map((model) => {
              const modelKey = `${group.id}/${model.model}`
              const optIndex = runningIndex++
              const isSelected = value === modelKey
              const isActive = activeIndex === optIndex
              return (
                <button
                  key={model.id}
                  ref={(el) => { optionRefs.current[optIndex] = el }}
                  id={`${listboxId}-opt-${optIndex}`}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  onMouseEnter={() => onHoverIndex(optIndex)}
                  onClick={() => onSelect(modelKey)}
                  className={`flex w-full items-start gap-2 rounded-sm px-3 py-1.5 text-left text-sm transition-colors ${
                    isActive ? "bg-accent text-accent-foreground" : "hover:bg-accent"
                  }`}
                >
                  <Check className={`mt-0.5 h-4 w-4 shrink-0 ${isSelected ? "opacity-100" : "opacity-0"}`} />
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-medium">{model.name}</div>
                    <code className="mt-0.5 block truncate text-xs text-muted-foreground">{model.model}</code>
                  </div>
                </button>
              )
            })}
          </div>
        ))}
      </div>
    </>,
    document.body,
  )
}

function useModelSelectorKeyAndPosition(params: {
  open: boolean
  flatOptions: FlatModelOption[]
  triggerRef: React.RefObject<HTMLButtonElement | null>
  listboxRef: React.RefObject<HTMLDivElement | null>
  activeIndexRef: React.MutableRefObject<number>
  setActiveIndex: React.Dispatch<React.SetStateAction<number>>
  setDropdownStyle: React.Dispatch<React.SetStateAction<DropdownStyle | null>>
  setOpen: React.Dispatch<React.SetStateAction<boolean>>
  onChange: (model: string) => void
  closeAndReturnFocus: () => void
}) {
  const {
    open, flatOptions, triggerRef, listboxRef, activeIndexRef,
    setActiveIndex, setDropdownStyle, setOpen, onChange, closeAndReturnFocus,
  } = params

  useEffect(() => {
    if (!open || flatOptions.length === 0) {
      setDropdownStyle(null)
      return
    }
    const updatePosition = () => {
      const rect = triggerRef.current?.getBoundingClientRect()
      if (!rect) return
      setDropdownStyle(computeModelPopoverPosition(rect))
    }
    const handleKeyDown = (e: KeyboardEvent) => {
      if (isImeComposing(e)) return
      if (e.key === "Escape") {
        e.preventDefault()
        e.stopPropagation()
        closeAndReturnFocus()
        return
      }
      const target = e.target
      if (
        target instanceof Node &&
        target !== document.body &&
        target !== document.documentElement &&
        !triggerRef.current?.contains(target) &&
        !listboxRef.current?.contains(target)
      ) {
        return
      }
      if (e.key === "Tab") {
        setOpen(false)
      } else if (e.key === "ArrowDown") {
        e.preventDefault()
        setActiveIndex((idx) => {
          const next = (idx + 1) % flatOptions.length
          activeIndexRef.current = next
          return next
        })
      } else if (e.key === "ArrowUp") {
        e.preventDefault()
        setActiveIndex((idx) => {
          const next = (idx - 1 + flatOptions.length) % flatOptions.length
          activeIndexRef.current = next
          return next
        })
      } else if (e.key === "Home") {
        e.preventDefault()
        activeIndexRef.current = 0
        setActiveIndex(0)
      } else if (e.key === "End") {
        e.preventDefault()
        const last = flatOptions.length - 1
        activeIndexRef.current = last
        setActiveIndex(last)
      } else if (e.key === "Enter" || e.key === " ") {
        const chosen = flatOptions[activeIndexRef.current]
        if (chosen) {
          e.preventDefault()
          onChange(chosen.key)
          closeAndReturnFocus()
        }
      }
    }
    updatePosition()
    window.addEventListener("resize", updatePosition)
    window.addEventListener("keydown", handleKeyDown)
    return () => {
      window.removeEventListener("resize", updatePosition)
      window.removeEventListener("keydown", handleKeyDown)
    }
  }, [open, flatOptions, triggerRef, listboxRef, activeIndexRef, setActiveIndex, setDropdownStyle, setOpen, onChange, closeAndReturnFocus])
}

export function ChatModelSelector({ value, onChange, disabled }: ChatModelSelectorProps) {
  const { t } = useTranslation()
  const listboxId = useId()
  const [open, setOpen] = useState(false)
  const [activeIndex, setActiveIndex] = useState(0)
  const activeIndexRef = useRef(0)
  activeIndexRef.current = activeIndex
  const triggerRef = useRef<HTMLButtonElement>(null)
  const listboxRef = useRef<HTMLDivElement>(null)
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([])
  const [dropdownStyle, setDropdownStyle] = useState<DropdownStyle | null>(null)
  const providerConfigs = useWikiStore((s) => s.providerConfigs)
  const setActiveSettingsCategory = useWikiStore((s) => s.setActiveSettingsCategory)
  const setActiveView = useWikiStore((s) => s.setActiveView)

  const modelGroups = useMemo<ModelGroup[]>(
    () => buildModelGroups(providerConfigs, t("chat.customModelLabel")),
    [providerConfigs, t],
  )
  const flatOptions = useMemo<FlatModelOption[]>(
    () => modelGroups.flatMap((group) => group.models.map((model) => ({ key: `${group.id}/${model.model}`, groupId: group.id, model }))),
    [modelGroups],
  )
  const selectedModel = useMemo(() => resolveSelectedModel(value, modelGroups), [value, modelGroups])

  const closeAndReturnFocus = useCallback(() => {
    setOpen(false)
    triggerRef.current?.focus()
  }, [])

  useEffect(() => {
    if (!open || flatOptions.length === 0) return
    const selectedIdx = flatOptions.findIndex((opt) => opt.key === value || opt.model.model === value)
    const initial = selectedIdx >= 0 ? selectedIdx : 0
    activeIndexRef.current = initial
    setActiveIndex(initial)
  }, [open, flatOptions, value])

  useModelSelectorKeyAndPosition({
    open, flatOptions, triggerRef, listboxRef, activeIndexRef,
    setActiveIndex, setDropdownStyle, setOpen, onChange, closeAndReturnFocus,
  })

  useEffect(() => {
    if (!open) return
    optionRefs.current[activeIndex]?.scrollIntoView?.({ block: "nearest" })
  }, [open, activeIndex])

  if (modelGroups.length === 0) {
    return (
      <Button
        type="button"
        variant="outline"
        data-testid="chat-configure-model-cta"
        disabled={disabled}
        onClick={() => {
          setActiveSettingsCategory?.("llm")
          setActiveView?.("settings")
        }}
        className="h-8 gap-1.5 px-2.5 text-xs text-muted-foreground hover:text-foreground"
      >
        <Settings2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span>{t("chat.configureModelShort")}</span>
      </Button>
    )
  }

  return (
    <div className="relative">
      <Button
        ref={triggerRef}
        type="button"
        variant="outline"
        onClick={() => !disabled && setOpen(!open)}
        onKeyDown={(e) => {
          if (!disabled && !open && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
            e.preventDefault()
            setOpen(true)
          }
        }}
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listboxId : undefined}
        className="h-8 min-w-[160px] justify-between gap-2 px-3 text-xs"
      >
        <span className="max-w-[200px] truncate">
          {selectedModel?.name ?? (value && value.trim() ? value : t("chat.selectModel"))}
        </span>
        <ChevronDown className={`h-3.5 w-3.5 shrink-0 opacity-60 transition-transform duration-150 ${open ? "rotate-180" : ""}`} />
      </Button>

      {open && dropdownStyle ? (
        <ModelSelectorPopover
          listboxId={listboxId}
          listboxRef={listboxRef}
          ariaLabel={t("chat.selectModel")}
          dropdownStyle={dropdownStyle}
          modelGroups={modelGroups}
          flatOptions={flatOptions}
          value={value}
          activeIndex={activeIndex}
          optionRefs={optionRefs}
          onHoverIndex={setActiveIndex}
          onSelect={(modelKey) => {
            onChange(modelKey)
            closeAndReturnFocus()
          }}
          onDismiss={closeAndReturnFocus}
        />
      ) : null}
    </div>
  )
}
