// SPDX-License-Identifier: GPL-3.0-only
import { resolveConfig } from "@/lib/llm-config/preset-resolver"
import { LLM_PRESETS } from "@/lib/llm-config/llm-presets"
import type { LlmConfig, ProviderConfigs } from "@/stores/wiki-store"

/**
 * 解析 AI 会话当前生效的 LLM 配置（chat-panel 拆分 T1）。
 *
 * 原先 `handleSend` 与 `handleContinueUnfinished` 各自内联了逐字相同的解析块，
 * 此处提取为纯函数，行为逐字保留：
 * - `aiChatModel` 为空（含纯空白）时直接返回传入的 `llmConfig`（不克隆）。
 * - `providerId/modelId` 形式优先精确匹配 provider 的 savedModels，命中后按
 *   preset 模板合并 baseUrl/apiKey/apiMode 并覆盖 model。
 * - 否则按纯模型名遍历 providerConfigs（兼容旧数据），命中后 break。
 *
 * 注意：不要改成 `{ ...llmConfig }` 克隆 —— 调用方依赖「空白时原样返回」。
 */
function findMatchedProviderConfig(
  targetModel: string,
  llmConfig: LlmConfig,
  providerConfigs: ProviderConfigs,
): { matched: boolean; config: LlmConfig } {
  for (const [providerId, override] of Object.entries(providerConfigs)) {
    if (override.savedModels?.some((m) => m.model === targetModel) || override.model?.trim() === targetModel) {
      const template =
        LLM_PRESETS.find((p) => p.id === providerId) ??
        LLM_PRESETS.find((p) => p.id === "custom")
      if (template) {
        return { matched: true, config: { ...resolveConfig(template, override, llmConfig), model: targetModel } }
      }
      return { matched: true, config: llmConfig }
    }
  }
  return { matched: false, config: llmConfig }
}

export function resolveEffectiveChatLlmConfig(params: {
  aiChatModel: string
  llmConfig: LlmConfig
  providerConfigs: ProviderConfigs
}): LlmConfig {
  const { aiChatModel, llmConfig, providerConfigs } = params
  const targetModel = aiChatModel.trim()
  if (!targetModel) return llmConfig

  const slashIdx = targetModel.indexOf("/")
  if (slashIdx > 0) {
    const providerId = targetModel.slice(0, slashIdx)
    const modelId = targetModel.slice(slashIdx + 1)
    const override = providerConfigs[providerId]
    const matchesOverride = Boolean(
      override &&
        (override.savedModels?.some((m) => m.model === modelId) ||
          (!override.savedModels?.length && override.model?.trim() === modelId)),
    )
    if (override && matchesOverride) {
      const template =
        LLM_PRESETS.find((p) => p.id === providerId) ??
        LLM_PRESETS.find((p) => p.id === "custom")
      return template ? { ...resolveConfig(template, override, llmConfig), model: modelId } : llmConfig
    }
    const fullMatch = findMatchedProviderConfig(targetModel, llmConfig, providerConfigs)
    if (fullMatch.matched) return fullMatch.config
    // #135.3: 已知 preset 或已有 providerConfigs 覆盖项时保留其 baseUrl/apiKey/apiMode，不得剥离 providerId 错发默认服务商
    const knownPreset = LLM_PRESETS.find((p) => p.id === providerId)
    if (knownPreset || override) {
      const template = knownPreset ?? LLM_PRESETS.find((p) => p.id === "custom")
      if (template) {
        return { ...resolveConfig(template, override, llmConfig), model: modelId }
      }
    }
    if (llmConfig.model === targetModel) return llmConfig
    throw new Error(`Unable to resolve provider "${providerId}" for model "${targetModel}"`)
  }

  const plainMatch = findMatchedProviderConfig(targetModel, llmConfig, providerConfigs)
  return plainMatch.matched ? plainMatch.config : { ...llmConfig, model: targetModel }
}
