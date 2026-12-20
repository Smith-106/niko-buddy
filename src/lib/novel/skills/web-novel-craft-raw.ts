// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

// 零依赖纯静态原始资源映射：供 Vite 单独切分为 `web-novel-craft-data` 异步分块，
// 避免与 `user-skill-store` / `skill-library` / `frontmatter` 形成循环静态 import。
export const WEB_NOVEL_CRAFT_MODULES = import.meta.glob("../../../../skills/web-novel-craft/**/*.md", {
  eager: true,
  query: "?raw",
  import: "default",
}) as Record<string, string>
