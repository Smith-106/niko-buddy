---
title: 主控 Agent
description: 一句话目标 → 只读取证 → 草稿产出，全程可回放
---

# 🤖 主控 Agent（v2.17.1+，v2.40.0 全链闭环）

工作台 → **主控 Agent**：给它一句话目标（例如「给第 12 章补一段夜市追逐戏」），它按规划、只读取证、质量自检与草稿产出运行；并在调用方开启闭环/参考能力后，支持孤立评审记录、弧末/完本结算与只读参考包检索。

## 运行方式

```
目标 → 规划 → 只读工具取证 → 起草到草稿区 → 轨迹与证据落盘
```

取证工具覆盖：章节正文、章节列表、记忆、大纲、上下文包、任务路由。起草只走 `write_chapter`。

## Draft-first 是硬边界

主控 Agent 的基础白名单（`MAIN_CONTROL_TOOLS`，22 项）**只包含只读工具、`apply_skill`、`write_outline_node`、`write_chapter(draftMode=true)` 与 8 项零 LLM 本地 MCP 只读门面**：

| 工具 | 是否注册 | 原因 |
|---|---|---|
| `read_chapter` / `list_chapters` / `search_chapters` / `read_memory` / `read_outline` / `load_context` 等 11 项 | ✅ | 只读取证 |
| `gate_check_mechanical` / `audit_longform_health` / `canon_query` / `foreshadowing_list` / `character_read` / `workflow_next` / `skills_list` / `skills_get` | ✅ | 8 项零 LLM MCP 只读门面 |
| `write_chapter`（草稿模式） / `write_outline_node` / `apply_skill` | ✅ | 产出只进草稿区或受确认门保护 |
| `score_chapter` / `revise_chapter` / `run_chapter_workflow` | ✅（按依赖注入启用） | 质量闭环与深章流水线，均零直写正式记忆 |
| `workflow_settle_arc` / `draft_record_review` / `export_book` + 7 项规划写门面 | ✅（按开关确认） | `confirm` 强确认写工具，严禁绕过 `draft.accept` |
| `inspect_reference_pack` / `search_reference_pack` / `search_weknora_reference` | ✅（v2.40.0+） | 3 项只读参考包 / WeKnora 检索工具 |
| `write_memory` / `route_task` / `trim_context` | ❌（硬禁用） | 正式记忆只能由人工确认 `accept` 后回填 |

所有工具按 `read_plan` / `write_edit` / `full` 三档 ASCII 字典序固定掩码（`MAIN_CONTROL_TOOL_MASKS`）暴露，防止动态工具集抖动击穿 Prompt Cache；AI 产出**永远**先进草稿，accept 之前正式正文与正式记忆均不会被直接改写。

## 质量自主迭代闭环

主控 Agent 可以挂上六维质量闭环（`quality-iteration.ts`）：

| 参数 | 默认 | 说明 |
|---|---|---|
| 目标中位 | 9.0 | 对齐书稿 L9 硬门 |
| 最大轮数 | 3 | 超轮即停 |
| 最小增益 | 0.1 | 重写没有实质提升立即停止 |

循环：六维评分 → 定向重写（只点名缺口最大的 4 个维度，并明写「Consistency 不可牺牲」）→ 再评分。

两条安全阀：

- **中位达标但仍有弱维 → 不放行**（防止被高分维度掩盖）
- **重写变差 → 保留历史最佳稿**（绝不越改越差）

闭环结果转成运行事件写入事件账本：每轮评分 `gate-run`（critic）、每次重写 `retry`（reviser）、收口 `accept` / `stage`（arbiter）。

## 运行轨迹与证据回放

每次运行都能逐步回放：

- 输入摘要（参数 JSON 截断到 240 字符）
- 完整工具结果（面板里点「展开原始证据」看全文，上限 4000 字符）
- 耗时、失败原因、语义明细

快照落 `.novel/telemetry/main-control-trace.json`（best-effort：写盘失败不抛，损坏快照返回 null），**重开面板自动载入上一次运行**，不需要重跑。

## 当前安全边界与防绕过机制

- **禁止自动采纳**：所有闭环工具均禁止暴露 `draft.accept` 或自动转正，且不进入批准后续推队列（`POST_APPROVAL_CONTINUATION_TOOLS`）
- **独立上下文审阅（`draft_record_review`）**：强制以无写手历史上下文（`writerHistoryIncluded: false`）执行核验并阻断自证
- **完本门控（`workflow_settle_arc`）**：传 `bookCompleted: true` 时强制对照 `StoryCompass` 完成检查清单（未回收主伏笔、未完结支线、未声明终卷等一律结构化拒收）

## 管线动态 P1 拓扑（v2.25.1+）

工作台 → **管线动态**：主控运行事件按 10 层转译拓扑投影——需求路由、有参考阈值（仅显式范文 ID/拆书报告走仿写分支）、A 大纲直写默认主路 + B/C/D 路线桩、四形态分支（章回正文/卷纲合集/设定集/出版导出包，只展示不新增真源）、12+8 泳道能力池矩阵。底部控制台为只读投影（命令/日志/状态胶囊随节点联动，不写账本）。
