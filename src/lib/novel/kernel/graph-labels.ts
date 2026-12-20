// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * 图谱节点类型与关系显示标签（纯常量/类型、零副作用）。
 */
export type NovelNodeType =
  | "character"
  | "location"
  | "organization"
  | "item"
  | "event"
  | "chapter"
  | "outline"
  | "foreshadowing"
  | "secret"
  | "conflict"
  | "timeline-point"
  | "canon-rule"
  | "concept"

export const NOVEL_NODE_TYPE_LABELS: Record<NovelNodeType, string> = {
  character: "人物",
  location: "地点",
  organization: "组织",
  item: "物品",
  event: "事件",
  chapter: "章节",
  outline: "大纲",
  foreshadowing: "伏笔",
  secret: "秘密",
  conflict: "冲突",
  "timeline-point": "时间点",
  "canon-rule": "正史规则",
  concept: "概念",
}

export const NOVEL_RELATION_LABELS: Record<string, string> = {
  APPEARS_IN: "出场于",
  HAPPENS_IN: "发生于",
  BELONGS_TO: "属于",
  HAS_ITEM: "持有",
  ENEMY_OF: "敌对",
  ALLY_OF: "合作",
  SUSPECTS: "怀疑",
  HIDES_FROM: "隐瞒",
  KNOWS: "知道",
  DOES_NOT_KNOW: "不知道",
  ADVANCES_FORESHADOWING: "推进伏笔",
  RESOLVES_FORESHADOWING: "回收伏笔",
  CREATES_FORESHADOWING: "新增伏笔",
  CAUSES: "导致",
  REVEALS: "揭示",
  AFFECTS: "影响",
  LOCATED_AT: "位于",
  INVOLVES: "涉及",
}
