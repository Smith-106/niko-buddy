// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

// Phase 3 Wave 3C：按需懒加载映射（eager: false），避免将 51 份 web-novel-craft
// Markdown 正文打入主 JS bundle；目录元数据由 `web-novel-craft-metadata.ts` 提供。
function resolveWebNovelCraftLoaders(): Record<string, () => Promise<string>> {
  try {
    return import.meta.glob("../../../../skills/web-novel-craft/**/*.md", {
      eager: false,
      query: "?raw",
      import: "default",
    }) as Record<string, () => Promise<string>>
  } catch (err) {
    console.warn("[web-novel-craft-raw] import.meta.glob unavailable outside Vite runtime", err)
    return {}
  }
}

export const WEB_NOVEL_CRAFT_LOADERS: Record<string, () => Promise<string>> = resolveWebNovelCraftLoaders()
