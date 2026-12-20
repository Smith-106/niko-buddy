import { describe, expect, it } from "vitest"
import { normalizeUserSkill, type UserSkill } from "./skill-library"
import {
  exportSkillToSkillMd,
  importSkillFromSkillMd,
  parseSkillMdDocument,
} from "./skill-md-exporter"

describe("skill-md-exporter (Wave 25 branch coverage)", () => {
  it("validates exportSkillToSkillMd guards, contentCache fallback and optional metadata flags", () => {
    const baseSkill = normalizeUserSkill({
      id: "skill:cache-only",
      name: "Linked Fallback",
      description: "Line one\r\nLine two",
      kind: ["style"],
      stages: ["drafting"],
      modes: ["standard"],
      content: "正文",
      source: "linked",
      tags: ["ok", "ok", ""],
      categoryId: "cat-1",
      createdAt: 100,
      updatedAt: 200,
    })

    expect(() => exportSkillToSkillMd({ ...baseSkill, name: "   " })).toThrow(/SKILL_MD_INVALID_FIELD/)
    expect(() => exportSkillToSkillMd({ ...baseSkill, content: "", contentCache: "  " })).toThrow(
      /SKILL_MD_EMPTY_BODY/,
    )
    expect(() => exportSkillToSkillMd({ ...baseSkill, content: "bad\0body" })).toThrow(
      /SKILL_MD_INVALID_BODY/,
    )
    expect(() => exportSkillToSkillMd({ ...baseSkill, name: "bad\u0007name" })).toThrow(
      /SKILL_MD_INVALID_FIELD/,
    )
    expect(() => exportSkillToSkillMd({ ...baseSkill, description: "bad\u0007desc" })).toThrow(
      /SKILL_MD_INVALID_FIELD/,
    )
    expect(() => exportSkillToSkillMd({ ...baseSkill, tags: ["valid", "bad\u0001tag"] })).toThrow(
      /SKILL_MD_INVALID_FIELD/,
    )
    expect(() =>
      exportSkillToSkillMd({ ...baseSkill, categoryId: "cat\u0007" }),
    ).toThrow(/SKILL_MD_INVALID_FIELD/)
    expect(() => exportSkillToSkillMd(baseSkill, { license: "MIT\u0007" })).toThrow(
      /SKILL_MD_INVALID_FIELD/,
    )
    expect(() => exportSkillToSkillMd(baseSkill, { compatibility: "comp\u0007" })).toThrow(
      /SKILL_MD_INVALID_FIELD/,
    )

    const cacheFallbackSkill: UserSkill = {
      ...baseSkill,
      content: "",
      contentCache: "  # Cached Content\n正文保留  ",
    }
    const strippedMd = exportSkillToSkillMd(cacheFallbackSkill, {
      preserveId: false,
      includeTimestamps: false,
    })
    expect(strippedMd).toContain("# Cached Content")
    expect(strippedMd).not.toContain("id: skill:cache-only")
    expect(strippedMd).not.toContain("createdAt")
    expect(strippedMd).not.toContain("updatedAt")
  })

  it("rejects unsafe keys, array-nested forbidden keys, null prototype and malformed frontmatter", () => {
    expect(parseSkillMdDocument(123 as unknown as string).ok).toBe(false)
    expect(parseSkillMdDocument("---\n\n---\nbody").ok).toBe(false)
    expect(parseSkillMdDocument("---\nname: [broken\n---\nbody").ok).toBe(false)
    expect(parseSkillMdDocument("---\nname: bad\nitems:\n  - hooks: true\n---\nbody").ok).toBe(
      false,
    )
    expect(parseSkillMdDocument("---\nname: bad\nnested:\n  constructor: x\n---\nbody").ok).toBe(
      false,
    )
    expect(
      parseSkillMdDocument('---\nname: bad\n"__proto__":\n  polluted: true\n---\nbody').ok,
    ).toBe(false)
    expect(
      parseSkillMdDocument("---\nname: hooks-lax\nhooks:\n  x: 1\n---\nbody", { strict: false }).ok,
    ).toBe(true)
    expect(
      parseSkillMdDocument("---\nname: hooks-strict\nhooks:\n  x: 1\n---\nbody", { strict: true }).ok,
    ).toBe(false)
    expect(parseSkillMdDocument("---\nname: meta-non-obj\nmetadata: 123\n---\nbody").ok).toBe(true)
  })

  it("covers strict vs permissive list, line and metadata validation across nikoBuddy and flat fields", () => {
    // requireDescription & invalid description shapes
    expect(
      parseSkillMdDocument("---\nname: missing-desc\n---\nBody text", { requireDescription: true })
        .ok,
    ).toBe(false)
    expect(parseSkillMdDocument("---\nname: num-desc\ndescription: 123\n---\nBody text").ok).toBe(
      false,
    )
    expect(
      parseSkillMdDocument('---\nname: ctrl-desc\ndescription: "bad\\u0007"\n---\nBody text').ok,
    ).toBe(false)

    // categoryId / id strict vs non-strict
    expect(
      parseSkillMdDocument("---\nname: cat-num\ncategoryId: 123\n---\nBody text", { strict: true })
        .ok,
    ).toBe(false)
    expect(
      parseSkillMdDocument('---\nname: id-ctrl\nid: "bad\\u0007"\n---\nBody text').ok,
    ).toBe(false)
    const blankOptNonStrict = parseSkillMdDocument(
      '---\nname: opt-blank\ncategoryId: "   "\nid: "   "\n---\nBody text',
      { strict: false, now: 321 },
    )
    expect(blankOptNonStrict.ok).toBe(true)
    if (blankOptNonStrict.ok) {
      expect(blankOptNonStrict.skill.categoryId).toBe("")
      expect(blankOptNonStrict.skill.id).toBe("skill:321")
    }
    expect(
      parseSkillMdDocument('---\nname: id-blank-strict\nid: "  "\n---\nBody', {
        strict: true,
      }).ok,
    ).toBe(false)

    // parseValidatedList branches (strict vs non-strict, non-array, non-string items, ctrl chars, duplicates, unsupported values)
    expect(
      parseSkillMdDocument("---\nname: k-str\nkind: style\n---\nBody", { strict: true }).ok,
    ).toBe(false)
    expect(
      parseSkillMdDocument("---\nname: t-num\ntags:\n  - 123\n---\nBody", { strict: true }).ok,
    ).toBe(false)
    expect(
      parseSkillMdDocument('---\nname: t-ctrl\ntags:\n  - "ok"\n  - "bad\\u0007"\n---\nBody').ok,
    ).toBe(false)
    expect(
      parseSkillMdDocument("---\nname: k-unsupported\nkind:\n  - bogus\n---\nBody", {
        strict: true,
      }).ok,
    ).toBe(false)

    const permissiveFlat = parseSkillMdDocument(
      [
        "---",
        "name: flat-permissive",
        "kind:",
        "  - style",
        "  - bogus",
        "stages: not-array",
        "modes:",
        "  - 123",
        "  - fast",
        "  - fast",
        "tags:",
        '  - ""',
        "  - 999",
        "  - pacing",
        "  - pacing",
        "priority: high",
        "categoryId: flat-cat",
        "source: linked",
        "createdAt: 101",
        "updatedAt: 202",
        "---",
        "Body content",
      ].join("\n"),
      {
        strict: false,
        preserveSource: true,
        preserveId: false,
        categoryId: "override-cat",
        now: 777,
      },
    )
    expect(permissiveFlat.ok).toBe(true)
    if (permissiveFlat.ok) {
      expect(permissiveFlat.skill.id).toBe("skill:777")
      expect(permissiveFlat.skill.categoryId).toBe("override-cat")
      expect(permissiveFlat.skill.source).toBe("uploaded")
      expect(permissiveFlat.skill.kind).toEqual(["style"])
      expect(permissiveFlat.skill.modes).toEqual(["fast"])
      expect(permissiveFlat.skill.tags).toEqual(["pacing"])
      expect(permissiveFlat.skill.createdAt).toBe(777)
      expect(permissiveFlat.skill.updatedAt).toBe(777)
    }

    expect(
      parseSkillMdDocument(
        "---\nname: bad-prio\nmetadata:\n  nikoBuddy:\n    priority: NaN\n---\nBody",
        { strict: true },
      ).ok,
    ).toBe(false)

    const uploadedPreserve = parseSkillMdDocument(
      [
        "---",
        "name: uploaded-skill",
        "metadata:",
        "  nikoBuddy:",
        "    schema: niko-buddy-skill-md/1",
        "    id: custom-id-9",
        "    source: uploaded",
        "    createdAt: 101",
        "    updatedAt: 202",
        "---",
        "Uploaded body",
      ].join("\n"),
      { preserveSource: true, preserveId: true },
    )
    expect(uploadedPreserve.ok).toBe(true)
    if (uploadedPreserve.ok) {
      expect(uploadedPreserve.skill.source).toBe("uploaded")
      expect(uploadedPreserve.skill.id).toBe("custom-id-9")
      expect(uploadedPreserve.skill.createdAt).toBe(101)
      expect(uploadedPreserve.skill.updatedAt).toBe(202)
    }

    expect(importSkillFromSkillMd("not a skill")).toBeNull()
  })
})
