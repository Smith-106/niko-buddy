import type { AgentMessage, Tool, ToolParameter } from "./types"
import { resolveWireToolsWithDeferredDiscovery } from "./tool-defer-search"

export interface OpenAIFunctionDef {
  type: "function"
  function: {
    name: string
    description: string
    parameters: {
      type: "object"
      properties: Record<string, unknown>
      required?: string[]
    }
  }
}

function convertParameter(param: ToolParameter): Record<string, unknown> {
  const schema: Record<string, unknown> = {
    type: param.type,
    description: param.description,
  }
  if (param.enum && param.enum.length > 0) {
    schema.enum = param.enum
  }
  return schema
}

export function toOpenAITools(tools: Tool[]): OpenAIFunctionDef[] {
  return tools
    .filter((tool) => tool.category !== "virtual")
    .map((tool) => {
    const properties: Record<string, unknown> = {}
    const required: string[] = []
    for (const [key, param] of Object.entries(tool.parameters)) {
      properties[key] = convertParameter(param)
      if (param.required) required.push(key)
    }
    return {
      type: "function",
      function: {
        name: tool.name,
        description: tool.description,
        parameters: {
          type: "object",
          properties,
          ...(required.length > 0 ? { required } : {}),
        },
      },
    }
  })
}

/**
 * W2-3: Prompt Cache 友好的延迟工具序列化：固定核心工具常驻头部，
 * 经 `tool_search` 发现的长尾工具严格按发现顺序 append-only 追加在尾部。
 */
export function toOpenAIToolsWithDeferred(
  pinnedTools: readonly Tool[],
  deferredTools: readonly Tool[],
  messages: readonly AgentMessage[],
): OpenAIFunctionDef[] {
  return toOpenAITools(resolveWireToolsWithDeferredDiscovery(pinnedTools, deferredTools, messages))
}
