import { fileExists } from "@/commands/fs"

/**
 * Normalize a path to use forward slashes (works on both macOS and Windows).
 * Windows APIs accept forward slashes, so normalizing to / is safe everywhere.
 */
export function normalizePath(p: string): string {
  return p.replace(/\\/g, "/")
}

/**
 * Join path segments with forward slashes.
 */
export function joinPath(...segments: string[]): string {
  return segments
    .map((s) => s.replace(/\\/g, "/"))
    .join("/")
    .replace(/\/+/g, "/")
}

/**
 * Get the filename from a path (handles both / and \).
 */
export function getFileName(p: string): string {
  const normalized = p.replace(/\\/g, "/")
  /* v8 ignore next */
  return normalized.split("/").pop() ?? p
}

/**
 * Get the file stem (filename without extension).
 */
export function getFileStem(p: string): string {
  const name = getFileName(p)
  const lastDot = name.lastIndexOf(".")
  return lastDot > 0 ? name.slice(0, lastDot) : name
}

/**
 * Sanitize a user-supplied filename stem into a path-safe slug before it is
 * interpolated into a wiki path such as `wiki/sources/${stem}.md`.
 *
 * PAT-S1 (odyssey sibling of SEC-001): uploaded file names are external input
 * and may carry path separators / parent-dir traversal / control chars that
 * would let a crafted filename escape `wiki/sources/`. `getFileName` already
 * strips directory components, but a bare stem (e.g. `../../etc/passwd`) can
 * still traverse. This strips separators, collapses `..`, drops control chars,
 * and maps an empty result to a stable fallback so the path is always confined
 * to the intended directory.
 */
export function sanitizeFileStem(raw: string): string {
  let stem = (raw ?? "").trim()
  stem = getFileName(stem) // strip any directory component first
  stem = stem.replace(/[\/\\]/g, "").replace(/\.\.+/g, ".").replace(/[\x00-\x1f]/g, "")
  // Strip a leading Windows drive-letter prefix so it cannot anchor an abs path.
  stem = stem.replace(/^[A-Za-z]:/, "")
  // Collapse leading dots/colons that could still be path-meaningful.
  stem = stem.replace(/^[.:]+/, "")
  return stem.length > 0 ? stem : "unnamed-source"
}

/**
 * Get relative path from base.
 */
export function getRelativePath(fullPath: string, basePath: string): string {
  const normalFull = normalizePath(fullPath)
  const normalBase = normalizePath(basePath).replace(/\/$/, "")
  if (normalFull.startsWith(normalBase + "/")) {
    return normalFull.slice(normalBase.length + 1)
  }
  return normalFull
}

/**
 * Cross-platform absolute-path detection.
 *
 * Unix:     "/foo/bar"
 * Windows:  "C:\foo", "C:/foo", "\\server\share", "//server/share"
 *
 * A bare `.startsWith("/")` check wrongly treats Windows paths like
 * "C:/project/file.pdf" as relative, which produced double-joined
 * garbage like "C:/project/C:/project/file.pdf" in the ingest queue.
 */
export function isAbsolutePath(p: string): boolean {
  if (!p) return false
  if (p.startsWith("/")) return true
  if (/^[A-Za-z]:[\\/]/.test(p)) return true
  if (p.startsWith("\\\\") || p.startsWith("//")) return true
  return false
}

/**
 * Resolve a non-colliding outline path under `dir` for the requested `fileName`.
 * If `dir/fileName` is free, return it; otherwise append `-2`, `-3`, … `-99`
 * before the extension, then fall back to a `Date.now()` suffix.
 *
 * Consolidated (ISS-20260712-MAINT-3): three outline pipelines — outline-import,
 * outline-generation, source-outline-import — carried byte-identical copies of
 * this loop. Hoisted here so a future naming change lands once.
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

type ParsedLexicalPath = {
  kind: "windows-drive" | "unc" | "posix" | "relative"
  root: string
  displayRoot: string
  segments: string[]
}

function resolveLexicalSegments(
  rest: string,
  kind: ParsedLexicalPath["kind"],
): string[] | null {
  const segments: string[] = []
  for (const seg of rest.split("/")) {
    if (!seg || seg === ".") continue
    if (seg === "..") {
      if (kind !== "relative") {
        if (segments.length === 0) return null
        segments.pop()
      } else if (segments.length > 0 && segments[segments.length - 1] !== "..") {
        segments.pop()
      } else {
        segments.push("..")
      }
      continue
    }
    if ((kind === "windows-drive" || kind === "unc") && seg.includes(":")) {
      return null
    }
    segments.push(seg)
  }
  return segments
}

function isValidUncSegment(seg: string): boolean {
  if (!seg || seg !== seg.trim()) return false
  if (seg === "." || seg === "..") return false
  if (seg.includes(":") || seg.includes("?")) return false
  return true
}

function parseLexicalPath(raw: string): ParsedLexicalPath | null {
  if (!raw || raw.trim().length === 0 || /[\x00-\x1f]/.test(raw)) {
    return null
  }
  const normalized = normalizePath(raw)

  const verbatimUnc = normalized.match(/^\/\/\?\/UNC\/([^/]+)\/([^/]+)(?:\/(.*))?$/i)
  if (verbatimUnc) {
    const server = verbatimUnc[1]!
    const share = verbatimUnc[2]!
    if (!isValidUncSegment(server) || !isValidUncSegment(share)) {
      return null
    }
    const segments = resolveLexicalSegments(verbatimUnc[3] ?? "", "unc")
    if (!segments) return null
    return {
      kind: "unc",
      root: `//${server.toLowerCase()}/${share.toLowerCase()}`,
      displayRoot: `//${server}/${share}`,
      segments,
    }
  }
  if (/^\/\/\?\/UNC(?:\/|$)/i.test(normalized)) {
    return null
  }

  const verbatimDrive = normalized.match(/^\/\/\?\/([A-Za-z]:)(?:\/(.*))?$/)
  if (verbatimDrive) {
    if (normalized.length > 6 && normalized[6] !== "/") return null
    const drive = verbatimDrive[1]!
    const segments = resolveLexicalSegments(verbatimDrive[2] ?? "", "windows-drive")
    if (!segments) return null
    return {
      kind: "windows-drive",
      root: drive.toLowerCase(),
      displayRoot: drive,
      segments,
    }
  }
  if (normalized.startsWith("//?/")) {
    return null
  }

  if (normalized.startsWith("//") && !normalized.startsWith("///")) {
    const uncMatch = normalized.match(/^\/\/([^/]+)\/([^/]+)(?:\/(.*))?$/)
    if (!uncMatch) return null
    const server = uncMatch[1]!
    const share = uncMatch[2]!
    if (!isValidUncSegment(server) || !isValidUncSegment(share)) {
      return null
    }
    const segments = resolveLexicalSegments(uncMatch[3] ?? "", "unc")
    if (!segments) return null
    return {
      kind: "unc",
      root: `//${server.toLowerCase()}/${share.toLowerCase()}`,
      displayRoot: `//${server}/${share}`,
      segments,
    }
  }

  if (/^[A-Za-z]:/.test(normalized)) {
    // Reject drive-relative forms like `C:foo` or bare `C:`.
    if (normalized.length < 3 || normalized[2] !== "/") return null
    const drive = normalized.slice(0, 2)
    const segments = resolveLexicalSegments(normalized.slice(3), "windows-drive")
    if (!segments) return null
    return {
      kind: "windows-drive",
      root: drive.toLowerCase(),
      displayRoot: drive,
      segments,
    }
  }

  if (normalized.startsWith("/")) {
    const segments = resolveLexicalSegments(normalized.replace(/^\/+/, ""), "posix")
    if (!segments) return null
    return {
      kind: "posix",
      root: "/",
      displayRoot: "/",
      segments,
    }
  }

  const segments = resolveLexicalSegments(normalized, "relative")
  if (!segments) return null
  return {
    kind: "relative",
    root: "",
    displayRoot: "",
    segments,
  }
}

function formatParsedPath(parsed: ParsedLexicalPath): string {
  const joined = parsed.segments.join("/")
  if (parsed.kind === "posix") {
    return joined ? `/${joined}` : "/"
  }
  if (parsed.kind === "relative") {
    return joined || "."
  }
  return joined ? `${parsed.displayRoot}/${joined}` : `${parsed.displayRoot}/`
}

/**
 * Lexically normalize a path (resolving `.` / `..` without touching the filesystem).
 * Returns `null` when the path is empty, contains control bytes, or escapes its root.
 */
export function normalizeLexicalPath(raw: string): string | null {
  const parsed = parseLexicalPath(raw)
  return parsed ? formatParsedPath(parsed) : null
}

/**
 * Detect encoded traversal (`%2e`, `%2f`, `%5c`, `%252e`, overlong/malformed `%xx`)
 * and ASCII control bytes before path sandboxing.
 */
export function hasUnsafeEncodedPathTokens(raw: string): boolean {
  let current = raw
  for (let pass = 0; pass < 4; pass += 1) {
    if (/[\x00-\x1f]/.test(current)) return true
    if (/%(?:0[0-9a-f]|1[0-9a-f]|2e|2f|5c)/i.test(current)) return true
    let decoded: string
    try {
      decoded = decodeURIComponent(current)
    } catch {
      return /%[0-9a-f]{2}/i.test(current)
    }
    if (decoded === current) break
    if (/[\x00-\x1f]/.test(decoded)) return true
    if (/(?:^|[\\/])\.\.(?:$|[\\/])/.test(decoded)) return true
    current = decoded
  }
  return /[\x00-\x1f]/.test(current)
}

/**
 * Determine whether `child` is lexically identical to or inside `parent`.
 * Case folding is scoped strictly to Windows drive letters and UNC paths;
 * POSIX and relative paths remain case-sensitive.
 */
function arePathSegmentsEqual(
  segmentsA: readonly string[],
  segmentsB: readonly string[],
  compareCount: number,
  caseInsensitive: boolean,
): boolean {
  for (let i = 0; i < compareCount; i += 1) {
    const segA = segmentsA[i]!
    const segB = segmentsB[i]!
    if (caseInsensitive) {
      if (segA.toLowerCase() !== segB.toLowerCase()) return false
    } else if (segA !== segB) {
      return false
    }
  }
  return true
}

export function isPathInside(child: string, parent: string): boolean {
  const parsedChild = parseLexicalPath(child)
  const parsedParent = parseLexicalPath(parent)
  if (!parsedChild || !parsedParent) return false
  if (parsedChild.kind !== parsedParent.kind || parsedChild.root !== parsedParent.root) {
    return false
  }
  if (parsedChild.segments.length < parsedParent.segments.length) {
    return false
  }
  const caseInsensitive =
    parsedChild.kind === "windows-drive" || parsedChild.kind === "unc"
  return arePathSegmentsEqual(
    parsedChild.segments,
    parsedParent.segments,
    parsedParent.segments.length,
    caseInsensitive,
  )
}

/**
 * Determine whether `a` and `b` represent lexically identical paths.
 * Windows drives and UNC shares ignore ASCII case; POSIX and relative paths remain case-sensitive.
 */
export function arePathsEqual(a: string, b: string): boolean {
  const parsedA = parseLexicalPath(a)
  const parsedB = parseLexicalPath(b)
  if (!parsedA || !parsedB) return false
  if (
    parsedA.kind !== parsedB.kind ||
    parsedA.root !== parsedB.root ||
    parsedA.segments.length !== parsedB.segments.length
  ) {
    return false
  }
  const caseInsensitive =
    parsedA.kind === "windows-drive" || parsedA.kind === "unc"
  return arePathSegmentsEqual(
    parsedA.segments,
    parsedB.segments,
    parsedA.segments.length,
    caseInsensitive,
  )
}

/**
 * Determine whether a path resolves to a filesystem / drive / UNC share root
 * rather than a concrete project directory inside one.
 */
export function isFilesystemRootPath(rawPath: string): boolean {
  if (typeof rawPath !== "string") return false
  const trimmed = rawPath.trim()
  if (!trimmed) return false
  const normalized = normalizeLexicalPath(trimmed)
  if (!normalized) return false
  if (normalized === "/") return true
  if (/^[A-Za-z]:\/?$/.test(normalized)) return true
  if (/^\/\/\?\/[A-Za-z]:\/?$/.test(normalized)) return true
  if (/^\/\/[^/]+(?:\/[^/]+)?\/?$/.test(normalized)) return true
  if (/^\/\/\?\/UNC\/[^/]+\/[^/]+\/?$/i.test(normalized)) return true
  return false
}

export type LexicalDirValidationErrorCode =
  | "empty"
  | "control_char"
  | "whitespace_padding"
  | "encoded_traversal"
  | "not_absolute"
  | "relative_segment"
  | "invalid_format"
  | "filesystem_root"

export type LexicalDirValidationResult =
  | { ok: true; normalizedPath: string }
  | { ok: false; code: LexicalDirValidationErrorCode; normalizedPath?: string }

export interface ValidateLexicalDirOptions {
  allowOuterWhitespace?: boolean
  checkAbsoluteFirst?: boolean
}

const CONTROL_CHAR_PATH_RE = /[\x00-\x1f\x7f]/

/**
 * Validate and canonically normalize an absolute non-root directory path lexically.
 * Shared across Stage 1 trusted-workspace tools, Stage 2 write tools, and TrustedRootsCard UI.
 */
export function validateLexicalAbsoluteNonRootDirPath(
  rawPath: unknown,
  options?: ValidateLexicalDirOptions,
): LexicalDirValidationResult {
  if (typeof rawPath !== "string") {
    return { ok: false, code: "empty" }
  }
  if (CONTROL_CHAR_PATH_RE.test(rawPath)) {
    return { ok: false, code: "control_char" }
  }
  const trimmed = rawPath.trim()
  if (!trimmed) {
    return { ok: false, code: "empty" }
  }
  if (!options?.allowOuterWhitespace && rawPath !== trimmed) {
    return { ok: false, code: "whitespace_padding" }
  }
  if (hasUnsafeEncodedPathTokens(trimmed)) {
    return { ok: false, code: "encoded_traversal" }
  }
  if (options?.checkAbsoluteFirst && !isAbsolutePath(trimmed)) {
    return { ok: false, code: "not_absolute" }
  }
  if (trimmed.split(/[\\/]+/).some((seg) => seg === "." || seg === "..")) {
    return { ok: false, code: "relative_segment" }
  }
  const normalized = normalizeLexicalPath(trimmed)
  if (!normalized) {
    return { ok: false, code: "invalid_format" }
  }
  if (!options?.checkAbsoluteFirst && !isAbsolutePath(normalized)) {
    return { ok: false, code: "not_absolute" }
  }
  if (isFilesystemRootPath(normalized)) {
    return { ok: false, code: "filesystem_root", normalizedPath: normalized }
  }
  return { ok: true, normalizedPath: normalized.replace(/\/+$/, "") }
}
