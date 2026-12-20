import { describe, it, expect } from "vitest"
import { getMainGenreLabel } from "./outline-genres"

describe("outline-genres（频道/分类/标签体系，niko-buddy 移植）", () => {
  it("getMainGenreLabel 男女频主分类", () => {
    expect(getMainGenreLabel("male", "xuanhuan")).toBe("玄幻")
    expect(getMainGenreLabel("female", "gudaiyanqing")).toBe("古代言情")
    expect(getMainGenreLabel("male", "unknown-key")).toBe("unknown-key")
  })
})
