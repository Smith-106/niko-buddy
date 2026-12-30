// SPDX-License-Identifier: GPL-3.0-only
// 独立纸面排版持久化 Store：完全解耦全局 UI 缩放（interface-section.tsx / rem），
// 仅作用于正文写作纸面，绝不触碰 settings-view.tsx 或 wiki-store.ts。

import { create } from "zustand"

export type EditorFontFamily = "sans" | "serif" | "kai" | "mono"

export type EditorTypographyPresetId =
  | "default"
  | "web-novel"
  | "print-book"
  | "eye-comfort"
  | "custom"

export interface EditorTypographyConfig {
  fontFamily: EditorFontFamily
  fontSizePx: number
  lineHeight: number
  paragraphSpacingEm: number
  firstLineIndentEm: number
  maxWidthPx: number
  typewriterMode: boolean
  presetId: EditorTypographyPresetId
}

export interface EditorTypographyState extends EditorTypographyConfig {
  setTypography: (patch: Partial<Omit<EditorTypographyConfig, "presetId">>) => void
  applyPreset: (presetId: Exclude<EditorTypographyPresetId, "custom">) => void
  setTypewriterMode: (enabled: boolean) => void
  resetTypography: () => void
  hydrateFromStorage: () => void
}

interface TypographyBoundSpec {
  readonly min: number
  readonly max: number
  readonly step: number
  readonly decimals: number
}

const STORAGE_KEY = "niko-buddy-editor-typography-v1"

const FONT_STACK_MAP: Readonly<Record<EditorFontFamily, string>> = {
  sans: '"Microsoft YaHei UI", "PingFang SC", "Noto Sans SC", "Segoe UI", sans-serif',
  serif: '"Source Han Serif SC", "Noto Serif SC", "Songti SC", "SimSun", Georgia, serif',
  kai: '"Kaiti SC", "STKaiti", "KaiTi", "FangSong", serif',
  mono: '"JetBrains Mono", "Cascadia Code", "Noto Sans Mono CJK SC", Consolas, monospace',
}

export const EDITOR_FONT_OPTIONS: ReadonlyArray<{
  readonly id: EditorFontFamily
  readonly labelKey: string
  readonly defaultLabel: string
}> = [
  { id: "sans", labelKey: "editor.paperTypography.fonts.sans", defaultLabel: "Sans-Serif" },
  { id: "serif", labelKey: "editor.paperTypography.fonts.serif", defaultLabel: "Book Serif" },
  { id: "kai", labelKey: "editor.paperTypography.fonts.kai", defaultLabel: "Calligraphy Kai" },
  { id: "mono", labelKey: "editor.paperTypography.fonts.mono", defaultLabel: "Monospace Proof" },
]

export const EDITOR_TYPOGRAPHY_BOUNDS: Readonly<{
  fontSizePx: TypographyBoundSpec
  lineHeight: TypographyBoundSpec
  paragraphSpacingEm: TypographyBoundSpec
  firstLineIndentEm: TypographyBoundSpec
  maxWidthPx: TypographyBoundSpec
}> = {
  fontSizePx: { min: 14, max: 28, step: 1, decimals: 0 },
  lineHeight: { min: 1.4, max: 2.6, step: 0.05, decimals: 2 },
  paragraphSpacingEm: { min: 0, max: 2, step: 0.1, decimals: 1 },
  firstLineIndentEm: { min: 0, max: 4, step: 0.5, decimals: 1 },
  maxWidthPx: { min: 520, max: 1200, step: 20, decimals: 0 },
}

type PresetCoreValues = Omit<EditorTypographyConfig, "presetId" | "typewriterMode">

export const EDITOR_TYPOGRAPHY_PRESETS: ReadonlyArray<{
  readonly id: Exclude<EditorTypographyPresetId, "custom">
  readonly labelKey: string
  readonly defaultLabel: string
  readonly values: PresetCoreValues
}> = [
  {
    id: "default",
    labelKey: "editor.paperTypography.presets.default",
    defaultLabel: "Balanced Default",
    values: {
      fontFamily: "sans",
      fontSizePx: 17,
      lineHeight: 1.95,
      paragraphSpacingEm: 0.8,
      firstLineIndentEm: 0,
      maxWidthPx: 840,
    },
  },
  {
    id: "web-novel",
    labelKey: "editor.paperTypography.presets.webNovel",
    defaultLabel: "Web-Novel Flow",
    values: {
      fontFamily: "sans",
      fontSizePx: 18,
      lineHeight: 1.85,
      paragraphSpacingEm: 0.6,
      firstLineIndentEm: 2,
      maxWidthPx: 760,
    },
  },
  {
    id: "print-book",
    labelKey: "editor.paperTypography.presets.printBook",
    defaultLabel: "Print Book",
    values: {
      fontFamily: "serif",
      fontSizePx: 18,
      lineHeight: 2.0,
      paragraphSpacingEm: 0.9,
      firstLineIndentEm: 2,
      maxWidthPx: 720,
    },
  },
  {
    id: "eye-comfort",
    labelKey: "editor.paperTypography.presets.eyeComfort",
    defaultLabel: "Eye Comfort",
    values: {
      fontFamily: "kai",
      fontSizePx: 20,
      lineHeight: 2.15,
      paragraphSpacingEm: 1.0,
      firstLineIndentEm: 2,
      maxWidthPx: 780,
    },
  },
]

const DEFAULT_TYPOGRAPHY_CONFIG: EditorTypographyConfig = {
  ...EDITOR_TYPOGRAPHY_PRESETS[0]!.values,
  typewriterMode: false,
  presetId: "default",
}

function clampBound(value: unknown, fallback: number, spec: TypographyBoundSpec): number {
  const numeric = typeof value === "number" ? value : Number(value)
  if (!Number.isFinite(numeric)) return fallback
  const clamped = Math.max(spec.min, Math.min(spec.max, numeric))
  return Number(clamped.toFixed(spec.decimals))
}

function normalizeFontFamily(value: unknown): EditorFontFamily {
  if (value === "sans" || value === "serif" || value === "kai" || value === "mono") {
    return value
  }
  return DEFAULT_TYPOGRAPHY_CONFIG.fontFamily
}

function detectMatchingPresetId(core: PresetCoreValues): EditorTypographyPresetId {
  for (const preset of EDITOR_TYPOGRAPHY_PRESETS) {
    const v = preset.values
    if (
      v.fontFamily === core.fontFamily
      && v.fontSizePx === core.fontSizePx
      && v.lineHeight === core.lineHeight
      && v.paragraphSpacingEm === core.paragraphSpacingEm
      && v.firstLineIndentEm === core.firstLineIndentEm
      && v.maxWidthPx === core.maxWidthPx
    ) {
      return preset.id
    }
  }
  return "custom"
}

function sanitizeConfig(raw: Partial<EditorTypographyConfig> | null | undefined): EditorTypographyConfig {
  const core: PresetCoreValues = {
    fontFamily: normalizeFontFamily(raw?.fontFamily),
    fontSizePx: clampBound(raw?.fontSizePx, DEFAULT_TYPOGRAPHY_CONFIG.fontSizePx, EDITOR_TYPOGRAPHY_BOUNDS.fontSizePx),
    lineHeight: clampBound(raw?.lineHeight, DEFAULT_TYPOGRAPHY_CONFIG.lineHeight, EDITOR_TYPOGRAPHY_BOUNDS.lineHeight),
    paragraphSpacingEm: clampBound(
      raw?.paragraphSpacingEm,
      DEFAULT_TYPOGRAPHY_CONFIG.paragraphSpacingEm,
      EDITOR_TYPOGRAPHY_BOUNDS.paragraphSpacingEm,
    ),
    firstLineIndentEm: clampBound(
      raw?.firstLineIndentEm,
      DEFAULT_TYPOGRAPHY_CONFIG.firstLineIndentEm,
      EDITOR_TYPOGRAPHY_BOUNDS.firstLineIndentEm,
    ),
    maxWidthPx: clampBound(raw?.maxWidthPx, DEFAULT_TYPOGRAPHY_CONFIG.maxWidthPx, EDITOR_TYPOGRAPHY_BOUNDS.maxWidthPx),
  }
  return {
    ...core,
    typewriterMode: Boolean(raw?.typewriterMode),
    presetId: detectMatchingPresetId(core),
  }
}

function readStoredTypography(): EditorTypographyConfig {
  if (typeof localStorage === "undefined") {
    return { ...DEFAULT_TYPOGRAPHY_CONFIG }
  }
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return { ...DEFAULT_TYPOGRAPHY_CONFIG }
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ...DEFAULT_TYPOGRAPHY_CONFIG }
    }
    return sanitizeConfig(parsed as Partial<EditorTypographyConfig>)
  } catch (error) {
    console.warn("[editor-typography] Failed to read typography settings from localStorage:", error)
    return { ...DEFAULT_TYPOGRAPHY_CONFIG }
  }
}

function writeStoredTypography(config: EditorTypographyConfig): void {
  if (typeof localStorage === "undefined") return
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(config))
  } catch (error) {
    console.warn("[editor-typography] Failed to persist typography settings to localStorage:", error)
  }
}

function extractConfigSlice(state: EditorTypographyState): EditorTypographyConfig {
  return {
    fontFamily: state.fontFamily,
    fontSizePx: state.fontSizePx,
    lineHeight: state.lineHeight,
    paragraphSpacingEm: state.paragraphSpacingEm,
    firstLineIndentEm: state.firstLineIndentEm,
    maxWidthPx: state.maxWidthPx,
    typewriterMode: state.typewriterMode,
    presetId: state.presetId,
  }
}

/**
 * 将纸面排版配置转换为独立 CSS 自定义属性。
 * 字号与版心严格使用 `px`、段距与首行缩进使用相对正文字号的 `em`，
 * 与全局 UI 缩放（根 `html` `rem`）彻底解耦。
 */
export function typographyToCssVars(config: EditorTypographyConfig): Record<string, string> {
  const safe = sanitizeConfig(config)
  return {
    "--paper-font-family": FONT_STACK_MAP[safe.fontFamily],
    "--paper-font-size": `${safe.fontSizePx}px`,
    "--paper-line-height": `${safe.lineHeight}`,
    "--paper-paragraph-spacing": `${safe.paragraphSpacingEm}em`,
    "--paper-first-line-indent": `${safe.firstLineIndentEm}em`,
    "--paper-max-width": `${safe.maxWidthPx}px`,
  }
}

export const useEditorTypographyStore = create<EditorTypographyState>((set, get) => ({
  ...readStoredTypography(),

  setTypography: (patch) => {
    const current = extractConfigSlice(get())
    const next = sanitizeConfig({ ...current, ...patch })
    writeStoredTypography(next)
    set(next)
  },

  applyPreset: (presetId) => {
    const found = EDITOR_TYPOGRAPHY_PRESETS.find((item) => item.id === presetId)
    if (!found) return
    const next = sanitizeConfig({
      ...found.values,
      typewriterMode: get().typewriterMode,
    })
    writeStoredTypography(next)
    set(next)
  },

  setTypewriterMode: (enabled) => {
    const current = extractConfigSlice(get())
    const next = sanitizeConfig({ ...current, typewriterMode: Boolean(enabled) })
    writeStoredTypography(next)
    set(next)
  },

  resetTypography: () => {
    const next = { ...DEFAULT_TYPOGRAPHY_CONFIG }
    writeStoredTypography(next)
    set(next)
  },

  hydrateFromStorage: () => {
    set(readStoredTypography())
  },
}))
