import { toErrorMessage } from "@/lib/utils"

type WikiFtsSyncOp = "upsertWikiFtsNative" | "deleteWikiFtsNative"

async function syncWikiFtsBatch(
  projectPath: string | null | undefined,
  filePaths: readonly string[],
  op: WikiFtsSyncOp,
  warnMessage: string,
): Promise<void> {
  if (!projectPath || !projectPath.trim() || filePaths.length === 0) return

  let handler: ((pp: string, fp: string) => Promise<unknown>) | undefined
  try {
    const mod = await import("@/lib/novel/wiki-fts-native")
    handler = mod[op]
  } catch (err) {
    console.warn(warnMessage, toErrorMessage(err))
    return
  }

  for (const filePath of filePaths) {
    if (!filePath || !filePath.trim()) continue
    try {
      await handler(projectPath, filePath)
    } catch (err) {
      console.warn(warnMessage, toErrorMessage(err))
    }
  }
}

/** 在 Wiki Markdown 文件落盘后增量同步原生 FTS5 索引；失败仅记日志告警，绝不阻断保存流程。 */
export async function syncWikiFtsAfterWrite(
  projectPath: string | null | undefined,
  filePaths: readonly string[],
): Promise<void> {
  await syncWikiFtsBatch(projectPath, filePaths, "upsertWikiFtsNative", "[wiki-fts] 增量索引同步失败（不阻断保存）:")
}

/** 在 Wiki Markdown 文件删除/移出后增量清理原生 FTS5 索引；失败仅记日志告警，绝不阻断删除流程。 */
export async function syncWikiFtsAfterDelete(
  projectPath: string | null | undefined,
  filePaths: readonly string[],
): Promise<void> {
  await syncWikiFtsBatch(projectPath, filePaths, "deleteWikiFtsNative", "[wiki-fts] 增量索引删除失败（不阻断删除）:")
}
