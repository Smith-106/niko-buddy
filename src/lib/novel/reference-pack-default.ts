import { logger, toErrorMessage } from "@/lib/utils"

/** 为 context-engine 构建阶段解析参考包路径：显式参数优先，缺省回退默认离线包探测，异常降级 undefined。 */
export async function resolveBuildReferencePackPath(
  projectPath: string,
  explicit: string | undefined,
): Promise<string | undefined> {
  if (explicit !== undefined) return explicit
  try {
    const { resolveReferencePackPath } = await import("./reference-pack-reader")
    const resolved = await resolveReferencePackPath({ projectPath })
    return resolved ?? undefined
  } catch (err) {
    logger.warn("Novel Context", "[resolveBuildReferencePackPath] 默认参考包解析失败，降级为空", {
      error: toErrorMessage(err),
    })
    return undefined
  }
}
