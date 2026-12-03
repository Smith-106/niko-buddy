# 上游 GPL-3.0 溯源台账与重许可 / 净室边界说明（MOD-08）

> **用途**：为 `Niko Buddy`（`Smith-106/niko-buddy`）建立可审计的上游许可证溯源记录，明确 `nashsu/llm_wiki` → `Mochocyang/QMAI (GPL-3.0)` → `Smith-106/niko-buddy (MIT)` 的真实 Git 分叉链、已执行的合规清理动作、当前书面存证边界及对外商业分发前置条件。  
> **关联文件**：[LICENSE](../../LICENSE)、[CLAUDE.md](../../CLAUDE.md)、[2026-09-07-adr46-recentwindow-repo-copy.md](../decision-log/2026-09-07-adr46-recentwindow-repo-copy.md)、工作区根 `THIRD-PARTY-NOTICES`（§4 第 4 条）。

---

## 1. 核查确认的上游谱系与 Git 事实链

以下全部 commit 哈希、日期与文件内容均通过只读 `git` 核验与仓内文档实测确认：

| 阶段 / 节点 | 真实依据（Commit / 路径） | 日期 | 事实记录 |
|---|---|---|---|
| **初代界面与框架源头** | `README.md:927`、`../reference/QMAI-upstream` (`HEAD:LICENSE`) | 2024–2026 | `README.md` 载明「项目框架 UI 设计依托 LLM WIKI：`https://github.com/nashsu/llm_wiki`」；`reference/QMAI-upstream` `HEAD:LICENSE` 载明 `Based on LLM Wiki — Copyright (C) 2024-2026 Yong Su`。 |
| **直接分叉上游（GPL-3.0）** | `../reference/QMAI-upstream` (`HEAD d853f64d`, `HEAD:LICENSE`) | 2024–2026 | `QMAI (青幕AI写作) — Copyright (C) 2024-2026 Mochocyang`，授权文本为 `GNU GENERAL PUBLIC LICENSE Version 3, 29 June 2007`（`GPL-3.0`）。 |
| **共享根提交与分叉基点** | `bd8a7b6f509ded3c2db2529c7350af551108f3ce` / `1fcac3acb20adbda4825525996f7784d154c857a` | 2026-06-26 | `bd8a7b6f`（`v2.2.24`）与分叉基点 `1fcac3ac`（`Delete reasonix.toml`）均继承自 `Mochocyang/QMAI`；经 `git ls-tree --name-only 1fcac3ac` 实测，**分叉时仓库根目录尚无 `LICENSE` 文件**。 |
| **MIT 声明落库** | `e3c8c080723f454e82e6390ffefa6a2bc010337c`（`LICENSE`） | 2026-07-24 | Smith-106 新增 `LICENSE`（`MIT License, Copyright (c) 2026 Smith-106`），提交说明显式记录：`license origin 链 nashsu/llm_wiki→Mochocyang/QMAI(GPL-3.0)→smith，MIT 声明经用户确认上游授权允许。` |
| **移除 LGPL 传递依赖** | `25e1b017083a005f1611e871ea4480a486739993` | 2026-08-02 | 移除 `package.json` 中的 `opencc-js@1.3.1`（`LGPL-2.1`），并在 `src/lib/novel/character-aura-utils.ts` 中改用原生 MIT 繁简映射实现。 |
| **品牌独立与更新源隔离** | `src/lib/changelog.ts:2074-2106`（v2.4.2 / v2.4.3） | 2026-07-25 ~ 07-31 | 更名为 `niko-buddy`（Niko Buddy），Tauri updater 与 release 链接从 `Mochocyang/QMAI` 切换至 `Smith-106/niko-hub` / `Smith-106/niko-buddy`。 |
| **v3.x 分叉后零回流裁决** | `CLAUDE.md:108-115`、`docs/decision-log/2026-09-07-adr46-recentwindow-repo-copy.md:20-24` | 2026-08-23 ~ 09-07 | `origin`（`Mochocyang/QMAI`）保持只读对照；v3.x（`cb42dc4f` / `v3.2.6`）为 smith off-master side-tag，禁止 track/merge；`1fcac3ac` 之后未合入任何上游 `GPL-3.0` 代码。 |

---

## 2. 合规现状与诚实边界声明

1. **已有声明依据**：提交 `e3c8c080` 记录了项目所有者对上游授权链（`nashsu/llm_wiki` → `Mochocyang/QMAI` → `smith`）的确认，且分叉点 `1fcac3ac`（2026-06-26）之后所有增量功能均由 `Smith-106/niko-buddy` 独立演化并消除已知 `LGPL-2.1` 依赖（`25e1b017`）。
2. **当前仓内书面存证缺口（不伪造、如实登记）**：截至本台账建立日，**仓库内部尚未归档 `Yong Su`（`nashsu/llm_wiki`）或 `Mochocyang`（`Mochocyang/QMAI`）签署的书面 MIT 重许可 / 双协议豁免文件原件**。仅依赖 `e3c8c080` 提交日志中的单方备注，在正式对外商业分发或第三方尽职调查时仍存在举证风险。
3. **非商业 / 内部研发边界**：在补充书面授权归档或完成 `1fcac3ac` 历史模块净室替换前，本仓库的 `MIT` 声明仅适用于 `1fcac3ac` 之后独立新增代码及在「上游已授权」前提下的内部/源码合规审计；对外发布须先通过第 3 节前置门禁。

---

## 3. 对外商业分发前必过门禁（二选一满足 + 恒常纪律）

### 3.1 历史继承模块举证闭环（商业分发前必选其一）

- **路径 A（书面重许可 / 双协议豁免存证）**：获取 `Mochocyang`（针对 `Mochocyang/QMAI` `1fcac3ac` 前代码）及 `Yong Su`（针对 `nashsu/llm_wiki` 继承部分）的书面 MIT 授权或商业双许可豁免凭证（邮件/Signed Agreement/仓库公开 LICENSE 修订），归档至 `docs/legal/` 并更新本台账。
- **路径 B（净室审计与模块替换）**：以 `1fcac3ac` 为基线审计仍残留于当前主链的历史文件与函数边界，对任何尚存争议的 `1fcac3ac` 遗留实现执行洁净重构或独立重写替换，并在本台账记录文件级审计清零清单。

### 3.2 恒常工程红线（持续执行）

1. **禁止逆向合入上游代码**：`origin`（`Mochocyang/QMAI`）与 `reference/QMAI-upstream`（`GPL-3.0`）永久保持只读对照；严禁 `git pull origin`、cherry-pick 或复制 v3.x 源码进 `niko-buddy`。
2. **唯一推送目标**：所有研发与发布推送仅走 `smith`（`Smith-106/niko-buddy`）。
3. **第三方依赖与架构硬门禁**：每次新增依赖同步更新工作区 `THIRD-PARTY-NOTICES` §1，并通过 `node scripts/license-audit.js --check`（含 `MOD-19` 禁入包/强传染协议拦截与 `MOD-20` 零 Node Gateway 架构守卫）。
