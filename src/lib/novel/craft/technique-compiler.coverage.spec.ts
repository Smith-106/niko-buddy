// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import { NMEM_SNAPSHOT } from "./nmem-snapshot"
import { compileTechniques } from "./technique-compiler"

describe("technique-compiler w30 coverage branches", () => {
  it("compileTechniques 在空 skills/universalRules 快照下回退默认 details 版本、哈希与无 sourceSkillIds", () => {
    const registry = compileTechniques({
      ...NMEM_SNAPSHOT,
      skills: [],
      universalRules: [],
    })
    const detailsPack = registry.packs.find((p) => p.packId === "craft.significant-details")
    expect(detailsPack).toBeDefined()
    expect(detailsPack?.params.skill_version).toBe(4)
    expect(detailsPack?.params.skill_content_hash).toBe(
      "ece939b443d40d8590ec8fd4c0d5aaa09fc8a275c33c83f80df27459232dd04d",
    )
    expect(detailsPack?.sourceSkillIds).toBeUndefined()
    expect(registry.skillPackIndex).toEqual({})
  })
})
