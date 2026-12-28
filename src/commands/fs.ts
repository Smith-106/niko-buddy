import {
  invokeTyped,
  type TauriIpcCommandName,
} from "@/lib/tauri-ipc-contracts.generated"
import type { FileNode, WikiProject } from "@/types/wiki"
import { ensureProjectId, upsertProjectInfo } from "@/lib/project-identity"
import { withFileLockRetry } from "./file-lock-guard"

/**
 * ipcContract 标准错误信封（ledger-d）：所有 fs.ts 导出统一经 invokeFs，
 * 后端 panic/异常的拒绝值被归一化为 FsError { code, command, message, details }。
 * message 保持后端原文（不加前缀，调用方展示零变化）；command/code/details 供定位与重试。
 * Cancel Token：@tauri-apps/api v2 的 InvokeOptions 仅含 headers（无 signal），
 * 跨 IPC 取消在平台层不可实现——本项记账降级，不做假取消。
 */
export class FsError extends Error {
  readonly code: string
  readonly command: string
  readonly details: unknown
  constructor(command: string, message: string, details: unknown) {
    super(message)
    this.name = "FsError"
    this.code = `fs/${command}`
    this.command = command
    this.details = details
  }
}

export function toFsError(command: string, err: unknown): FsError {
  if (err instanceof FsError) return err
  let message: string
  if (err instanceof Error) {
    message = err.message || String(err)
  } else if (typeof err === "string") {
    message = err
  } else {
    try {
      message = JSON.stringify(err) ?? String(err)
    } catch {
      message = String(err)
    }
  }
  return new FsError(command, message, err)
}

async function wrapFsError<T>(command: TauriIpcCommandName, task: Promise<T>): Promise<T> {
  try {
    return await task
  } catch (err) {
    throw toFsError(command, err)
  }
}

interface RawProject {
  name: string
  path: string
}

export async function readFile(path: string, options?: { exactUtf8?: boolean }): Promise<string> {
  return wrapFsError(
    "read_file",
    invokeTyped("read_file", { path, ...(options?.exactUtf8 ? { exactUtf8: true } : {}) }),
  )
}

export async function writeFile(path: string, contents: string): Promise<void> {
  return wrapFsError("write_file", invokeTyped("write_file", { path, contents }))
}

export async function appendFile(path: string, contents: string): Promise<void> {
  return withFileLockRetry(() =>
    wrapFsError("append_file", invokeTyped("append_file", { path, contents })),
  )
}

export async function writeFileAtomic(path: string, contents: string): Promise<void> {
  // Windows 并发 rename 瞬态错误（sharing violation/EBUSY）：TS 侧 choke point 重试。
  return withFileLockRetry(() =>
    wrapFsError("write_file_atomic", invokeTyped("write_file_atomic", { path, contents })),
  )
}

export async function listDirectory(
  path: string,
  options?: { maxDepth?: number },
): Promise<FileNode[]> {
  return wrapFsError(
    "list_directory",
    invokeTyped("list_directory", {
      path,
      ...(options?.maxDepth === undefined ? {} : { maxDepth: options.maxDepth }),
    }) as unknown as Promise<FileNode[]>,
  )
}

export async function copyFile(
  source: string,
  destination: string,
  options?: { exclusive?: boolean }
): Promise<void> {
  return wrapFsError(
    "copy_file",
    invokeTyped("copy_file", {
      source,
      destination,
      ...(options?.exclusive ? { exclusive: true } : {}),
    }),
  )
}

export async function copyDirectory(
  source: string,
  destination: string
): Promise<string[]> {
  return wrapFsError("copy_directory", invokeTyped("copy_directory", { source, destination }))
}

export async function preprocessFile(path: string): Promise<string> {
  return wrapFsError("preprocess_file", invokeTyped("preprocess_file", { path }))
}

export async function deleteFile(path: string, expectedContent?: string): Promise<void> {
  return wrapFsError(
    "delete_file",
    invokeTyped("delete_file", { path, ...(expectedContent === undefined ? {} : { expectedContent }) }),
  )
}

export async function archiveAndRemoveEntityPage(
  sourcePath: string,
  archivePath: string,
  reason: string,
): Promise<void> {
  return wrapFsError(
    "archive_and_remove_entity_page",
    invokeTyped("archive_and_remove_entity_page", { sourcePath, archivePath, reason }),
  )
}

export async function findRelatedWikiPages(
  projectPath: string,
  sourceName: string
): Promise<string[]> {
  return wrapFsError(
    "find_related_wiki_pages",
    invokeTyped("find_related_wiki_pages", { projectPath, sourceName }),
  )
}

export async function createDirectory(path: string): Promise<void> {
  return wrapFsError("create_directory", invokeTyped("create_directory", { path }))
}

export async function fileExists(path: string): Promise<boolean> {
  return wrapFsError("file_exists", invokeTyped("file_exists", { path }))
}

/** 目录判定（DI-1）：必须走 Rust `metadata.file_type().is_dir()`，
 *  不得用 getFileSize 推断（Windows 上目录 len()=Ok(0) 可被误判为文件）。 */
export async function pathIsDirectory(path: string): Promise<boolean> {
  return wrapFsError("path_is_directory", invokeTyped("path_is_directory", { path }))
}

export async function getFileModifiedTime(path: string): Promise<number> {
  return wrapFsError("get_file_modified_time", invokeTyped("get_file_modified_time", { path }))
}

export async function getFileSize(path: string): Promise<number> {
  return wrapFsError("get_file_size", invokeTyped("get_file_size", { path }))
}

export async function getFileMd5(path: string): Promise<string> {
  return wrapFsError("get_file_md5", invokeTyped("get_file_md5", { path }))
}

export interface FileBase64 {
  base64: string
  mimeType: string
}

export async function readFileAsBase64(path: string): Promise<FileBase64> {
  return wrapFsError("read_file_as_base64", invokeTyped("read_file_as_base64", { path }))
}

export async function createProject(
  name: string,
  path: string,
): Promise<WikiProject> {
  const raw: RawProject = await wrapFsError(
    "create_project",
    invokeTyped("create_project", { name, path }),
  )
  const id = await ensureProjectId(raw.path)
  await upsertProjectInfo(id, raw.path, raw.name)
  return { id, name: raw.name, path: raw.path }
}

export async function openProject(path: string): Promise<WikiProject> {
  const raw: RawProject = await wrapFsError(
    "open_project",
    invokeTyped("open_project", { path }),
  )
  const id = await ensureProjectId(raw.path)
  await upsertProjectInfo(id, raw.path, raw.name)
  return { id, name: raw.name, path: raw.path }
}

export async function openProjectFolder(path: string): Promise<void> {
  return wrapFsError("open_project_folder", invokeTyped("open_project_folder", { path }))
}

export async function openFileLocation(path: string): Promise<void> {
  return wrapFsError("open_file_location", invokeTyped("open_file_location", { path }))
}

export async function getExecutableDir(): Promise<string> {
  return wrapFsError("get_executable_dir", invokeTyped("get_executable_dir"))
}

export async function getResourceDir(): Promise<string> {
  return wrapFsError("get_resource_dir", invokeTyped("get_resource_dir"))
}

/**
 * 文件集写入：Rust 暂存后逐个替换、精确回读，失败时有条件地补偿已提交的文件。
 * 不承诺跨进程或崩溃原子性。空数组为 no-op 成功。
 */
export async function writeFilesAtomic(
  files: Array<[string, string]>,
  expectedContents?: readonly (string | null)[],
): Promise<void> {
  if (files.length === 0) return
  // 不能自动重放：错误可能包含补偿冲突，重试会把之后的修改当成新基线。
  return wrapFsError(
    "write_files_atomic",
    invokeTyped("write_files_atomic", {
      files,
      ...(expectedContents === undefined ? {} : { expectedContents: [...expectedContents] }),
    }),
  )
}

export interface PickDialogFilter {
  name: string
  extensions: string[]
}

export interface PickOpenOptions {
  title?: string
  defaultPath?: string
  filters?: PickDialogFilter[]
  directory?: boolean
  multiple?: boolean
}

export interface PickSaveOptions {
  title?: string
  defaultPath?: string
  filters?: PickDialogFilter[]
}

export async function pickOpen(options: PickOpenOptions & { multiple: true }): Promise<string[] | null>
export async function pickOpen(options?: PickOpenOptions & { multiple?: false }): Promise<string | null>
export async function pickOpen(options?: PickOpenOptions): Promise<string | string[] | null>
export async function pickOpen(options?: PickOpenOptions): Promise<string | string[] | null> {
  return wrapFsError(
    "fs_pick_open",
    invokeTyped("fs_pick_open", { options: options ?? null }) as unknown as Promise<string | string[] | null>,
  )
}

export async function pickSave(options?: PickSaveOptions): Promise<string | null> {
  return wrapFsError("fs_pick_save", invokeTyped("fs_pick_save", { options: options ?? null }))
}
