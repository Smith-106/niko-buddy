// MIT License - Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

/**
 * 设置页共享控件。各 section 的开关、数字框统一从这里取，
 * 保证 role/aria、点击区（≥24px）与提交时机一致。
 */
import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from "react"
import { Input } from "@/components/ui/input"
import { isImeComposing } from "@/lib/keyboard-utils"
import { exceedsMax, parseClampedNumber } from "./settings-number-helpers"

export { parseClampedInt } from "./settings-number-helpers"

interface SettingsSwitchProps {
  checked: boolean
  onCheckedChange: (next: boolean) => void
  /** 固定名称（描述「这是什么」），状态由 aria-checked 表达，不随开/关改写。 */
  label?: string
  /** 已有可见标题时优先用 aria-labelledby 指向它。 */
  labelledBy?: string
  describedBy?: string
  id?: string
  disabled?: boolean
  title?: string
  "data-testid"?: string
}

/** 统一开关：role=switch + aria-checked，视觉 44×24，满足 24px 最小点击区。 */
export function SettingsSwitch({
  checked,
  onCheckedChange,
  label,
  labelledBy,
  describedBy,
  id,
  disabled,
  title,
  "data-testid": testId,
}: SettingsSwitchProps) {
  return (
    <button
      type="button"
      role="switch"
      id={id}
      aria-checked={checked}
      aria-label={labelledBy ? undefined : label}
      aria-labelledby={labelledBy}
      aria-describedby={describedBy}
      disabled={disabled}
      title={title}
      data-testid={testId}
      onClick={() => onCheckedChange(!checked)}
      className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full border-2 border-transparent transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:cursor-not-allowed disabled:opacity-50 ${
        checked ? "bg-primary" : "bg-input"
      }`}
    >
      <span
        aria-hidden="true"
        className={`pointer-events-none inline-block h-5 w-5 rounded-full bg-background elevation-3 ring-0 transition-transform motion-reduce:transition-none ${
          checked ? "translate-x-5" : "translate-x-0"
        }`}
      />
    </button>
  )
}

interface CommitNumberInputProps {
  /** undefined 表示未设置（输入框显示空，用 placeholder 提示默认值）。 */
  value: number | undefined
  min: number
  max: number
  onCommit: (next: number) => void
  /** 提供时，清空后提交会调用它（可选字段回到默认）；不提供时清空还原为原值。 */
  onClear?: () => void
  /** 允许小数（权重类字段）；默认只收整数。 */
  decimal?: boolean
  id?: string
  className?: string
  describedBy?: string
  step?: number
  placeholder?: string
  "aria-label"?: string
  "data-testid"?: string
}

/**
 * 失焦或回车才提交的数字框。输入过程中不夹值、不落盘，
 * 避免「清空即变 1、想输 5 得到 15」；越界值在提交时夹到范围内。
 * 聚焦编辑期间外部 value 变化不覆盖正在输入的文本。
 * 标红只在超过上限时出现（见 exceedsMax），低于下限按"还没输完"处理。
 */
export function CommitNumberInput({
  value,
  min,
  max,
  onCommit,
  onClear,
  decimal = false,
  id,
  className,
  describedBy,
  step,
  placeholder,
  "aria-label": ariaLabel,
  "data-testid": testId,
}: CommitNumberInputProps) {
  const shown = value === undefined ? "" : String(value)
  const [text, setText] = useState(shown)
  const focusedRef = useRef(false)
  useEffect(() => {
    if (!focusedRef.current) setText(shown)
  }, [shown])
  const parse = (raw: string) => parseClampedNumber(raw, min, max, !decimal)
  const invalid = exceedsMax(text, max)
  const commit = () => {
    if (text.trim() === "" && onClear) {
      if (value !== undefined) onClear()
      return
    }
    const next = parse(text)
    if (next === null) {
      setText(shown)
      return
    }
    setText(String(next))
    if (next !== value) onCommit(next)
  }
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (isImeComposing(e)) return
    if (e.key === "Enter") commit()
    if (e.key === "Escape") setText(shown)
  }
  return (
    <Input
      id={id}
      type="number"
      inputMode={decimal ? "decimal" : "numeric"}
      min={min}
      max={max}
      step={step}
      placeholder={placeholder}
      value={text}
      aria-label={ariaLabel}
      aria-invalid={invalid || undefined}
      aria-describedby={describedBy}
      data-testid={testId}
      className={className}
      onChange={(e) => setText(e.target.value)}
      onFocus={() => {
        focusedRef.current = true
      }}
      onBlur={() => {
        focusedRef.current = false
        commit()
      }}
      onKeyDown={onKeyDown}
    />
  )
}

interface CommitTextInputProps {
  value: string
  onCommit: (next: string) => void
  debounceMs?: number
  id?: string
  className?: string
  placeholder?: string
  "aria-label"?: string
  "data-testid"?: string
}

/**
 * 本地缓冲文本输入框：输入过程保留草稿、支持短防抖与失焦/回车立即提交，
 * 避免每击键触发并发落盘与标点回弹。
 */
export function CommitTextInput({
  value,
  onCommit,
  debounceMs = 350,
  id,
  className,
  placeholder,
  "aria-label": ariaLabel,
  "data-testid": testId,
}: CommitTextInputProps) {
  const [text, setText] = useState(value)
  const focusedRef = useRef(false)
  const lastCommittedRef = useRef(value)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const onCommitRef = useRef(onCommit)
  onCommitRef.current = onCommit

  useEffect(() => {
    lastCommittedRef.current = value
    if (!focusedRef.current) setText(value)
  }, [value])

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
  }, [])

  useEffect(() => () => clearTimer(), [clearTimer])

  const commitNow = useCallback((nextText: string) => {
    clearTimer()
    if (nextText !== lastCommittedRef.current) {
      lastCommittedRef.current = nextText
      onCommitRef.current(nextText)
    }
  }, [clearTimer])

  return (
    <Input
      id={id}
      type="text"
      value={text}
      placeholder={placeholder}
      aria-label={ariaLabel}
      data-testid={testId}
      className={className}
      onChange={(e) => {
        const next = e.target.value
        setText(next)
        clearTimer()
        if (debounceMs > 0) {
          timerRef.current = setTimeout(() => {
            timerRef.current = null
            commitNow(next)
          }, debounceMs)
        }
      }}
      onFocus={() => { focusedRef.current = true }}
      onBlur={() => {
        focusedRef.current = false
        commitNow(text)
      }}
      onKeyDown={(e) => {
        if (isImeComposing(e)) return
        if (e.key === "Enter") commitNow(text)
        if (e.key === "Escape") {
          clearTimer()
          setText(value)
        }
      }}
    />
  )
}

interface CommitCsvInputProps {
  values: readonly string[]
  onCommit: (next: string[]) => void
  debounceMs?: number
  id?: string
  className?: string
  placeholder?: string
  "aria-label"?: string
  "data-testid"?: string
}

function csvEqual(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i])
}

function parseCsvList(raw: string): string[] {
  return raw.split(/[,，]/).map((s) => s.trim()).filter(Boolean)
}

/**
 * 逗号分隔列表输入框：聚焦编辑期间保留用户原样文本（如末尾 ", "），
 * 仅在短防抖、失焦或回车时解析并提交数组。
 */
export function CommitCsvInput({
  values,
  onCommit,
  debounceMs = 350,
  id,
  className,
  placeholder,
  "aria-label": ariaLabel,
  "data-testid": testId,
}: CommitCsvInputProps) {
  const shown = values.join(", ")
  const [text, setText] = useState(shown)
  const focusedRef = useRef(false)
  const lastCommittedRef = useRef<readonly string[]>(values)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const onCommitRef = useRef(onCommit)
  onCommitRef.current = onCommit

  useEffect(() => {
    lastCommittedRef.current = values
    if (!focusedRef.current) setText(values.join(", "))
  }, [values])

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
  }, [])

  useEffect(() => () => clearTimer(), [clearTimer])

  const commitNow = useCallback((rawText: string, normalizeDisplay: boolean) => {
    clearTimer()
    const parsed = parseCsvList(rawText)
    if (normalizeDisplay) setText(parsed.join(", "))
    if (!csvEqual(parsed, lastCommittedRef.current)) {
      lastCommittedRef.current = parsed
      onCommitRef.current(parsed)
    }
  }, [clearTimer])

  return (
    <input
      id={id}
      type="text"
      value={text}
      placeholder={placeholder}
      aria-label={ariaLabel}
      data-testid={testId}
      className={className}
      onChange={(e) => {
        const next = e.target.value
        setText(next)
        clearTimer()
        if (debounceMs > 0) {
          timerRef.current = setTimeout(() => {
            timerRef.current = null
            commitNow(next, false)
          }, debounceMs)
        }
      }}
      onFocus={() => { focusedRef.current = true }}
      onBlur={() => {
        focusedRef.current = false
        commitNow(text, true)
      }}
      onKeyDown={(e) => {
        if (isImeComposing(e)) return
        if (e.key === "Enter") commitNow(text, true)
        if (e.key === "Escape") {
          clearTimer()
          setText(shown)
        }
      }}
    />
  )
}

interface CommitTextareaProps {
  value: string
  onCommit: (next: string) => void
  debounceMs?: number
  rows?: number
  id?: string
  className?: string
  placeholder?: string
  "aria-label"?: string
  "data-testid"?: string
}

/** 本地缓冲多行输入框：输入不抖动，防抖或失焦提交。 */
export function CommitTextarea({
  value,
  onCommit,
  debounceMs = 350,
  rows = 2,
  id,
  className,
  placeholder,
  "aria-label": ariaLabel,
  "data-testid": testId,
}: CommitTextareaProps) {
  const [text, setText] = useState(value)
  const focusedRef = useRef(false)
  const lastCommittedRef = useRef(value)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const onCommitRef = useRef(onCommit)
  onCommitRef.current = onCommit

  useEffect(() => {
    lastCommittedRef.current = value
    if (!focusedRef.current) setText(value)
  }, [value])

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
  }, [])

  useEffect(() => () => clearTimer(), [clearTimer])

  const commitNow = useCallback((nextText: string) => {
    clearTimer()
    if (nextText !== lastCommittedRef.current) {
      lastCommittedRef.current = nextText
      onCommitRef.current(nextText)
    }
  }, [clearTimer])

  return (
    <textarea
      id={id}
      rows={rows}
      value={text}
      placeholder={placeholder}
      aria-label={ariaLabel}
      data-testid={testId}
      className={className}
      onChange={(e) => {
        const next = e.target.value
        setText(next)
        clearTimer()
        if (debounceMs > 0) {
          timerRef.current = setTimeout(() => {
            timerRef.current = null
            commitNow(next)
          }, debounceMs)
        }
      }}
      onFocus={() => { focusedRef.current = true }}
      onBlur={() => {
        focusedRef.current = false
        commitNow(text)
      }}
    />
  )
}
