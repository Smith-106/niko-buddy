// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * 编辑器 Slash Command 纯逻辑转发层（真源位于 `@/lib/editor-slash-commands`）。
 */
export {
  EDITOR_SLASH_COMMANDS,
  applySlashCommandInsert,
  buildParagraphSelectionAfterSlashStrip,
  detectActiveSlashTrigger,
  filterSlashCommands,
  type ActiveSlashTrigger,
  type EditorSlashCategory,
  type EditorSlashCommand,
} from "@/lib/editor-slash-commands"
