import type { streamChat } from "@/lib/llm-client"
import { createManagedStreamChat } from "@/lib/llm-stream"
import {
  buildMarkdownFormatRepairMessages,
  buildMarkdownRepairRequestOverrides,
} from "./markdown-quality-finalizer"

const defaultStreamChat = createManagedStreamChat("MarkdownQualityAiRepair")

interface RepairMarkdownFormatWithAiOptions {
  content: string
  llmConfig: Parameters<typeof streamChat>[0]
  signal: AbortSignal
  maxTokens: number
  stream?: typeof streamChat
}

export async function repairMarkdownFormatWithAi(
  options: RepairMarkdownFormatWithAiOptions,
): Promise<string> {
  const stream = options.stream ?? defaultStreamChat
  let result = ""
  let repairError: Error | null = null
  await stream(
    options.llmConfig,
    buildMarkdownFormatRepairMessages(options.content),
    {
      onToken: (token) => {
        result += token
      },
      onDone: () => {},
      onError: (error) => {
        repairError = error
      },
    },
    options.signal,
    buildMarkdownRepairRequestOverrides(options.maxTokens),
  )
  if (repairError) throw repairError
  return result.trim()
}
