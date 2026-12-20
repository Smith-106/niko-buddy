import { streamChat } from "@/lib/llm-client"
import { resolveNovelModel } from "@/lib/novel/tools/model-resolver"
import type { LlmConfig, NovelConfig } from "@/types/app-config"

export type TestableNovelModelTask =
  | "writing"
  | "review"
  | "summary"
  | "extract"
  | "planner"
  | "polish"
  | "canon_audit"

export interface NovelModelTestResult {
  model: string
  content: string
  usedFallbackModel: boolean
}

const TEST_PROMPTS: Record<TestableNovelModelTask, string> = {
  writing: "你正在执行小说写作模型测试。请只回复“写作模型测试成功”。",
  review: "你正在执行小说审稿模型测试。请只回复“审稿模型测试成功”。",
  summary: "你正在执行小说摘要模型测试。请只回复“摘要模型测试成功”。",
  extract: "你正在执行小说资料提取模型测试。请只回复“提取模型测试成功”。",
  planner: "你正在执行小说规划模型测试。请只回复“规划模型测试成功”。",
  polish: "你正在执行小说润色模型测试。请只回复“润色模型测试成功”。",
  canon_audit: "你正在执行小说正典审计模型测试。请只回复“正典审计模型测试成功”。",
}

const HAS_DEDICATED_TASK_MODEL: Record<TestableNovelModelTask, (cfg: NovelConfig) => boolean> = {
  writing: () => false,
  review: (cfg) => Boolean(cfg.reviewModel?.trim()),
  summary: (cfg) => Boolean(cfg.summaryModel?.trim()),
  extract: (cfg) => Boolean(cfg.extractModel?.trim()),
  planner: (cfg) => Boolean(cfg.plannerModel?.trim()),
  polish: (cfg) => Boolean(cfg.polishModel?.trim()),
  canon_audit: (cfg) => Boolean(cfg.canonAuditModel?.trim()),
}

export async function testNovelModel(
  llmConfig: LlmConfig,
  novelConfig: NovelConfig,
  taskType: TestableNovelModelTask,
): Promise<NovelModelTestResult> {
  const effectiveConfig = resolveNovelModel(llmConfig, novelConfig, taskType)
  const model = effectiveConfig.model.trim()
  if (!model) {
    throw new Error("请先配置主模型或当前小说专用模型后再测试。")
  }

  let content = ""
  let streamError: Error | null = null

  // stream-chat-allow-raw: 写作角色模型连通性探测，禁止 failover 掩盖目标模型故障
  await streamChat(
    effectiveConfig,
    [{ role: "user", content: TEST_PROMPTS[taskType] }],
    {
      onToken: (token) => {
        content += token
      },
      onDone: () => undefined,
      onError: (error) => {
        streamError = error
      },
    },
    AbortSignal.timeout(30000),
    { temperature: 0 },
  )

  if (streamError) {
    throw streamError
  }

  const trimmed = content.trim()
  if (!trimmed) {
    throw new Error("模型已连接，但没有返回可用内容。")
  }

  // writing 任务没有独立模型字段（`writingModel` 已从 NovelConfig 删除），始终视为回退到 AI 会话模型；
  // 其余任务类型按显式字段映射表判定对应专用槽位是否已配置（canon_audit → canonAuditModel）。
  const usedFallbackModel = !HAS_DEDICATED_TASK_MODEL[taskType](novelConfig)

  return {
    model,
    content: trimmed,
    usedFallbackModel,
  }
}
