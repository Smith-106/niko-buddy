import { fileExists } from "@/commands/fs"

/**
 * Resolve a non-colliding outline path under `dir` for the requested `fileName`.
 * If `dir/fileName` is free, return it; otherwise append `-2`, `-3`, … `-99`
 * before the extension, then fall back to a `Date.now()` suffix.
 *
 * Extracted from `@/lib/path-utils` (AUD-A04) so `path-utils` stays pure with
 * zero runtime dependency on `@/commands/fs`.
 */
export async function getUniqueOutlinePath(dir: string, fileName: string): Promise<string> {
  const firstPath = `${dir}/${fileName}`
  if (!(await fileExists(firstPath))) return firstPath

  const extensionIndex = fileName.lastIndexOf(".")
  const stem = extensionIndex > 0 ? fileName.slice(0, extensionIndex) : fileName
  const extension = extensionIndex > 0 ? fileName.slice(extensionIndex) : ""
  for (let index = 2; index <= 99; index += 1) {
    const candidate = `${dir}/${stem}-${index}${extension}`
    if (!(await fileExists(candidate))) return candidate
  }

  return `${dir}/${stem}-${Date.now()}${extension}`
}
