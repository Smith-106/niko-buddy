// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * 实体文件 slug 净化（纯函数、零副作用）：与 `graph-adapter` 共享同一实现。
 *
 * Defense-in-depth (the Rust-side containment guard, SEC-005) is tracked
 * separately; this is the TS-side boundary.
 */
export function sanitizeEntitySlug(raw: string): string {
  let slug = (raw ?? "").trim()
  // Strip path separators, parent-dir traversal, null bytes, and control chars.
  slug = slug.replace(/[\/\\]/g, "").replace(/\.\.+/g, ".").replace(/[\x00-\x1f]/g, "")
  // Strip a leading Windows drive-letter prefix (e.g. "C:" / "D:") so it cannot
  // form an absolute path after a later segment is appended.
  slug = slug.replace(/^[a-zA-Z]:/, "")
  // Collapse any residual leading dots/colons that could still trick a path join.
  slug = slug.replace(/^[.:]+/, "")
  // Map empty/whitespace-only (or names that were entirely path chars) to a
  // stable fallback so the file path is never `${entitiesDir}/.md`.
  if (!slug) {
    slug = "unnamed-entity"
  }
  return slug
}
