import { toErrorMessage } from "@/lib/utils"

/** 在 Wiki Markdown 文件落盘后增量同步原生 FTS5 索引；失败仅记日志告警，绝不阻断保存流程。 */
export async function syncWikiFtsAfterWrite(
  projectPath: string | null | undefined,
  filePaths: readonly string[],
): Promise<void> {
  if (!projectPath || !projectPath.trim() || filePaths.length === 0) return

  let upsertWikiFtsNative: ((pp: string, fp: string) => Promise<unknown>) | undefined
  try {
    ;({ upsertWikiFtsNative } = await import("@/lib/novel/wiki-fts-native"))
  } catch (err) {
    console.warn("[wiki-fts] 增量索引同步失败（不阻断保存）:", toErrorMessage(err))
    return
  }

  for (const filePath of filePaths) {
    if (!filePath || !filePath.trim()) continue
    try {
      await upsertWikiFtsNative(projectPath, filePath)
    } catch (err) {
      console.warn("[wiki-fts] 增量索引同步失败（不阻断保存）:", toErrorMessage(err))
    }
  }
}
