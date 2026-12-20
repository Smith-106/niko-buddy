---
title: 项目医生
description: 整链机械诊断（6 基础项 + 4 形态与知识库挂载项），只读运行，输出结构化健康度判定、本地化文案与修复动作
---

# 🩺 项目医生

项目医生提供**确定性机械诊断**：6 个基础检查项 + 4 个形态/知识库挂载检查项（共 10 项），默认全程只读零写盘，并在 UI（`DoctorPanel`）中提供显式确认的一键快速修复动作与新手引导重播入口。

## 基础检查项

| 项 | 判定 |
|---|---|
| `status-json` | `.novel/status.json` 缺失 → `error`（运行时唯一真源未初始化） |
| `canon-dual-write` | canon 双写未启用 → `warn`（正式层写盘无门控） |
| `fts-index` | FTS 索引缺失/过期 → `warn`（可经快速修复触发 `rebuildWikiFtsIndex` 恢复） |
| `chapter-backups` | 无章节备份 → `warn`（首次保存自动产生） |
| `budget-ledger` | 已完成集合含未知任务 → `error`（账本不一致） |
| `volume-arc` | 卷弧状态展示（无分卷 → `ok`） |

## 形态与知识库挂载检查项

| 项 | 判定 |
|---|---|
| `fanfic-merge-pending` | 悬挂同人合并提案 → `warn`（accept 前不写正式 wiki） |
| `translation-drafts` | `.novel/translation-drafts` 草稿计数展示 |
| `play-graph` | 互动影游图阻断诊断 > 0 → `error` |
| `openkb-lint` | 零向量 5 维设定百科 Linter（`src/lib/novel/canon/openkb-linter.ts`）：存在结构错误 → `error`，存在断链/孤立警告 → `warn`，无问题 → `ok` |

## 运行方式

- `runDoctorDiagnostics(ctx)`（`src/lib/novel/governance/doctor.ts`）：纯函数（`ctx` 由调用方注入），确定性同输入同输出，输出包含结构化 `nameKey` / `messageKey` / `messageParams` 与可选 `actionKind`（供中/英文 UI 渲染与定向修复）
- `runProjectDoctor`：只读 IO（读取 `status.json` / FTS 索引 / 备份目录 / OpenKB Lint 摘要）
- 判定：全 `ok` → `healthy`；有 `warn` → `degraded`；有 `error` → `critical`
- `formatDoctorReport`：纯文本报告（CLI `npm run doctor` / 日志展示）
