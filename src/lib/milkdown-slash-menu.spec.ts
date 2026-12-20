import { describe, expect, it } from "vitest";
import {
  SLASH_CATEGORY_ORDER,
  applySlashCommand,
  computeSlashMenuState,
  createClosedSlashMenuState,
  filterSlashCommands,
  moveSlashMenuIndex,
} from "./milkdown-slash-menu";

describe("milkdown-slash-menu", () => {
  it("exposes 24 unique commands across 5 categories", () => {
    expect(SLASH_CATEGORY_ORDER).toHaveLength(5);
    const catalog = filterSlashCommands("", "all", 40);
    expect(catalog).toHaveLength(24);
    const ids = new Set(catalog.map((cmd) => cmd.id));
    expect(ids.size).toBe(24);
    const categories = new Set(catalog.map((cmd) => cmd.category));
    expect(categories.size).toBe(5);
    for (const cmd of catalog) {
      expect(cmd.labelKey.startsWith("editor.slashPalette.")).toBe(true);
      expect(cmd.descriptionKey.startsWith("editor.slashPalette.")).toBe(true);
    }
  });

  it("filters commands by English keyword, Chinese label, full pinyin, and initials", () => {
    const byEn = filterSlashCommands("table", "all", 24);
    expect(byEn.some((cmd) => cmd.id === "markdown-table")).toBe(true);

    const byZh = filterSlashCommands("表格", "all", 24);
    expect(byZh.some((cmd) => cmd.id === "markdown-table")).toBe(true);

    const byPinyinFull = filterSlashCommands("biaoge", "all", 24);
    expect(byPinyinFull.some((cmd) => cmd.id === "markdown-table")).toBe(true);

    const byPinyinInitials = filterSlashCommands("bg", "all", 24);
    expect(byPinyinInitials.some((cmd) => cmd.id === "markdown-table")).toBe(true);

    const byEmpty = filterSlashCommands("   ", "all", 30);
    expect(byEmpty).toHaveLength(24);

    const byCat = filterSlashCommands("", "review", 24);
    expect(byCat.every((cmd) => cmd.category === "review")).toBe(true);
    expect(byCat.length).toBeGreaterThanOrEqual(2);
  });

  it("computes slash menu state at line start and after whitespace only", () => {
    const startState = computeSlashMenuState("/bg", 3);
    expect(startState.open).toBe(true);
    expect(startState.query).toBe("bg");
    expect(startState.triggerStart).toBe(0);
    expect(startState.triggerEnd).toBe(3);

    const afterWs = computeSlashMenuState("前文 /h2", 6);
    expect(afterWs.open).toBe(true);
    expect(afterWs.query).toBe("h2");
    expect(afterWs.triggerStart).toBe(3);
    expect(afterWs.triggerEnd).toBe(6);

    expect(computeSlashMenuState("https://example.com/a", 21).open).toBe(false);
    expect(computeSlashMenuState("foo/bar", 7).open).toBe(false);
    expect(computeSlashMenuState("/" + "a".repeat(33), 34).open).toBe(false);
    expect(computeSlashMenuState("/abc def", 8).open).toBe(false);
    expect(computeSlashMenuState("无斜杠", 3).open).toBe(false);
    expect(createClosedSlashMenuState().open).toBe(false);
  });

  it("applies slash command without cursorOffset and wraps active index cleanly", () => {
    const h1 = filterSlashCommands("", "all", 40).find((item) => item.id === "heading-1");
    expect(h1).toBeDefined();
    if (h1) {
      const menu = computeSlashMenuState("/h1", 3);
      const res = applySlashCommand("/h1", menu, h1);
      expect(res.nextText).toBe("# ");
      expect(res.nextCursor).toBe(2);
    }
    const cmd = filterSlashCommands("", "all", 40).find((item) => item.id === "markdown-table");
    expect(cmd).toBeDefined();
    if (!cmd) return;
    const text = "引言\n/bg\n结尾";
    const menu = computeSlashMenuState(text, 6);
    expect(menu.open).toBe(true);
    const applied = applySlashCommand(text, menu, cmd);
    expect(applied.nextText).toContain("|");
    expect(applied.nextText).toContain("引言");
    expect(applied.nextText).toContain("结尾");
    expect(applied.insertedCommandId).toBe("markdown-table");
    expect(applied.nextCursor).toBeGreaterThan(menu.triggerStart);

    expect(moveSlashMenuIndex(0, -1, 5)).toBe(4);
    expect(moveSlashMenuIndex(4, 1, 5)).toBe(0);
    expect(moveSlashMenuIndex(2, 1, 0)).toBe(0);
  });
});
