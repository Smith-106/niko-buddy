import { invoke } from "@tauri-apps/api/core"
import type { LlmConfig } from "@/stores/wiki-store"
import { isTauri } from "@/lib/platform"

export interface LocalCliDetectResult {
  installed: boolean
  version: string | null
  path: string | null
  /** Antigravity：内核降级候选（gemini binary）路径。 */
  fallback_path?: string | null
  model?: string | null
  error: string | null
}

export const LOCAL_CLI_DETECT_TTL_MS = 45_000

interface CachedDetectEntry {
  value: LocalCliDetectResult
  expiresAt: number
}

const detectCache = new Map<string, CachedDetectEntry>()
const inFlightDetect = new Map<string, Promise<LocalCliDetectResult>>()
let cacheGeneration = 0

function detectCommand(provider: LlmConfig["provider"]): "claude_cli_detect" | "codex_cli_detect" | "cursor_cli_detect" | "antigravity_cli_detect" | null {
  if (provider === "claude-code") return "claude_cli_detect"
  if (provider === "codex-cli") return "codex_cli_detect"
  if (provider === "cursor-cli") return "cursor_cli_detect"
  if (provider === "antigravity-cli") return "antigravity_cli_detect"
  return null
}

/** 清空本地 CLI 检测短时内存缓存（可按 provider 精准失效，缺省清空全部）。 */
export function invalidateLocalCliDetectCache(provider?: LlmConfig["provider"]): void {
  if (!provider) {
    detectCache.clear()
    inFlightDetect.clear()
    cacheGeneration += 1
    return
  }
  const command = detectCommand(provider)
  if (command) {
    detectCache.delete(command)
    inFlightDetect.delete(command)
    cacheGeneration += 1
  }
}

export async function detectLocalCliConfig(
  provider: LlmConfig["provider"],
  options?: { forceRefresh?: boolean },
): Promise<LocalCliDetectResult | null> {
  const command = detectCommand(provider)
  if (!command) return null
  if (!isTauri()) {
    return { installed: false, version: null, path: null, error: "仅桌面端支持本地 CLI 检测" }
  }
  const now = Date.now()
  if (!options?.forceRefresh) {
    const cached = detectCache.get(command)
    if (cached && now < cached.expiresAt) {
      return cached.value
    }
    const existing = inFlightDetect.get(command)
    if (existing) {
      return existing
    }
  }
  const generation = cacheGeneration
  const pending = invoke<LocalCliDetectResult>(command).then(
    (result) => {
      if (inFlightDetect.get(command) === pending) {
        inFlightDetect.delete(command)
      }
      if (generation === cacheGeneration && result && typeof result === "object") {
        detectCache.set(command, {
          value: result,
          expiresAt: Date.now() + LOCAL_CLI_DETECT_TTL_MS,
        })
      }
      return result
    },
    (err) => {
      if (inFlightDetect.get(command) === pending) {
        inFlightDetect.delete(command)
      }
      throw err
    },
  )
  inFlightDetect.set(command, pending)
  return pending
}

export async function resolveRuntimeLocalCliConfig(config: LlmConfig): Promise<LlmConfig> {
  if (config.provider !== "claude-code" && config.provider !== "codex-cli") {
    return config
  }

  try {
    const detected = await detectLocalCliConfig(config.provider)
    const detectedModel = detected?.model?.trim() ?? ""
    if (!detectedModel) return config
    return { ...config, model: detectedModel }
  } catch {
    return config
  }
}
