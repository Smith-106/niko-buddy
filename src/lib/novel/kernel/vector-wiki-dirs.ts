// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { ENTITY_SUBDIRS } from "../canon/entity-subdir-resolver"

/**
 * probe 候选目录（声明序即优先级；14 目录 = entities 顶层 + 5 个实体子目录 + chapters + memory + outlines + 5 个通用目录）——
 * 两孪生与 searchWiki 共享单一常量，避免对 entities/<subdir>、chapters、memory 与 outlines 失明。
 */
export const VECTOR_WIKI_DIRS: readonly string[] = [
  "entities",
  ...ENTITY_SUBDIRS.map((sub) => `entities/${sub}`),
  "chapters",
  "memory",
  "outlines",
  "concepts",
  "sources",
  "synthesis",
  "comparison",
  "queries",
]
