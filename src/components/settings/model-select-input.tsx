// MIT License - Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

import { useMemo } from "react"
import i18n from "@/i18n"
import { Input } from "@/components/ui/input"

interface ModelSelectInputProps {
  value: string
  options: string[]
  selectPlaceholder: string
  inputPlaceholder: string
  onChange: (value: string) => void
  /** 手动输入框的 id，供外部 <Label htmlFor> 关联可访问名。 */
  id?: string
}

interface ModelSelectOption {
  value: string
  label: string
}

export function buildModelSelectOptions(value: string, options: string[]): ModelSelectOption[] {
  const current = value.trim()
  const fetched = Array.from(new Set(options.map((item) => item.trim()).filter(Boolean)))
  const hasFetchedModels = fetched.length > 0
  const hasCurrentInFetched = current ? fetched.includes(current) : false
  const ordered = current && hasCurrentInFetched
    ? [current, ...fetched.filter((model) => model !== current)]
    : fetched

  if (current && hasFetchedModels && !hasCurrentInFetched) {
    return [
      { value: current, label: i18n.t("settings.sections.shared.currentModelNotFetched", { current }) },
      ...ordered.map((model) => ({ value: model, label: model })),
    ]
  }

  if (current && !hasFetchedModels) {
    return [{ value: current, label: current }]
  }

  return ordered.map((model) => ({ value: model, label: model }))
}

export function ModelSelectInput({
  value,
  options,
  selectPlaceholder,
  inputPlaceholder,
  onChange,
  id,
}: ModelSelectInputProps) {
  const selectOptions = useMemo(
    () => buildModelSelectOptions(value, options),
    [options, value],
  )

  const hasFetchedModels = options.length > 0

  return (
    <div className="flex flex-col gap-2">
      <Input
        id={id}
        value={value}
        onChange={(event) => onChange(event.currentTarget.value)}
        placeholder={inputPlaceholder}
        className="w-full"
      />
      {hasFetchedModels && (
        <select
          value={value.trim() || "__empty__"}
          onChange={(event) => {
            const selected = event.target.value
            if (selected !== "__empty__") {
              onChange(selected)
            }
          }}
          aria-label={selectPlaceholder}
          className="h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <option value="__empty__">{selectPlaceholder}</option>
          {selectOptions.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      )}
    </div>
  )
}
