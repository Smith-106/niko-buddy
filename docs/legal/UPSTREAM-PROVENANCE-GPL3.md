# 上游 GPL-3.0 溯源台账与重许可 / 净室边界说明（MOD-08）

> **用途**：为 `Niko Buddy`（`Smith-106/niko-buddy`）建立可审计的上游许可证溯源记录，明确 `nashsu/llm_wiki` → `Mochocyang/QMAI (GPL-3.0)` → `Smith-106/niko-buddy (MIT)` 的真实 Git 分叉链、可复现全仓文件溯源统计、安全配置审计结论、当前书面存证边界及对外商业分发前置门禁。  
> **关联文件**：[LICENSE](../../LICENSE)、[CLAUDE.md](../../CLAUDE.md)、[2026-09-07-adr46-recentwindow-repo-copy.md](../decision-log/2026-09-07-adr46-recentwindow-repo-copy.md)、[tauri.conf.json](../../src-tauri/tauri.conf.json)、[default.json](../../src-tauri/capabilities/default.json)。

---

## 1. 核查确认的上游谱系与 Git 事实链

以下全部 commit 哈希、日期与文件内容均通过只读 `git` 核验与仓内文档实测确认：

| 阶段 / 节点 | 真实依据（Commit / 路径） | 日期 | 事实记录 |
|---|---|---|---|
| **初代界面与框架源头** | `README.md`、`../reference/QMAI-upstream` (`HEAD:LICENSE`) | 2024–2026 | `README.md` 载明「项目框架 UI 设计依托 LLM WIKI：`https://github.com/nashsu/llm_wiki`」；`reference/QMAI-upstream` `HEAD:LICENSE` 载明 `Based on LLM Wiki — Copyright (C) 2024-2026 Yong Su`。 |
| **直接分叉上游（GPL-3.0）** | `../reference/QMAI-upstream` (`HEAD d853f64d`, `HEAD:LICENSE`) | 2024–2026 | `QMAI (青幕AI写作) — Copyright (C) 2024-2026 Mochocyang`，授权文本为 `GNU GENERAL PUBLIC LICENSE Version 3, 29 June 2007`（`GPL-3.0`）。 |
| **共享根提交与分叉基点** | `bd8a7b6f509ded3c2db2529c7350af551108f3ce` / `1fcac3acb20adbda4825525996f7784d154c857a` | 2026-06-26 | `bd8a7b6f`（`v2.2.24`）与分叉基点 `1fcac3ac`（`Delete reasonix.toml`）均继承自 `Mochocyang/QMAI`；经 `git ls-tree --name-only 1fcac3ac` 实测，**分叉时仓库根目录尚无 `LICENSE` 文件**。 |
| **MIT 声明落库** | `e3c8c080723f454e82e6390ffefa6a2bc010337c`（`LICENSE`） | 2026-07-24 | Smith-106 新增 `LICENSE`（`MIT License, Copyright (c) 2026 Smith-106`），提交说明显式记录：`license origin 链 nashsu/llm_wiki→Mochocyang/QMAI(GPL-3.0)→smith，MIT 声明经用户确认上游授权允许。` |
| **移除 LGPL 传递依赖** | `25e1b017083a005f1611e871ea4480a486739993` | 2026-08-02 | 移除 `package.json` 中的 `opencc-js@1.3.1`（`LGPL-2.1`），并在 `src/lib/novel/character-aura-utils.ts` 中改用原生 MIT 繁简映射实现。 |
| **品牌独立与更新源隔离** | `src/lib/changelog.ts`（v2.4.2 / v2.4.3） | 2026-07-25 ~ 07-31 | 更名为 `niko-buddy`（Niko Buddy），Tauri updater 与 release 链接从 `Mochocyang/QMAI` 切换至 `Smith-106/niko-hub` / `Smith-106/niko-buddy`。 |
| **v3.x 分叉后零回流裁决** | `CLAUDE.md`、`docs/decision-log/2026-09-07-adr46-recentwindow-repo-copy.md` | 2026-08-23 ~ 09-07 | `origin`（`Mochocyang/QMAI`）保持只读对照；v3.x（`cb42dc4f` / `v3.2.6`）为 smith off-master side-tag，禁止 track/merge；`1fcac3ac` 之后未合入任何上游 `GPL-3.0` 代码。 |

---

## 2. `1fcac3ac` → `02a3ddc4` 可复现全仓溯源与 SPDX 覆盖审计（D8）

以下指标均可在仓库内通过只读 `git` 命令独立复现（基线快照：`1fcac3acb20adbda4825525996f7784d154c857a` → `02a3ddc4`）：

| 审计维度 | 复现命令 / 范围 | 实测计数 | 占比 / 备注 |
|---|---|---|---|
| **分叉前基线跟踪文件数（`1fcac3ac`）** | `git ls-tree -r --name-only 1fcac3ac` | **1,015** | 其中 `src/` 442 个、`src-tauri/src/` 20 个 |
| **统合基线跟踪文件数（`02a3ddc4`）** | `git ls-tree -r --name-only 02a3ddc4` | **3,969** | 其中 `src/` 2,459 个（含 2,425 个 `.ts/.tsx/.mts`）、`src-tauri/src/` 108 个 `.rs` |
| **分叉后累计演化提交数** | `git rev-list --count 1fcac3ac..02a3ddc4` | **1,990** | 全部为 `Smith-106/niko-buddy` 分叉后独立演进 |
| **分叉后新增原创文件（`A`）** | `git diff --name-only --diff-filter=A 1fcac3ac 02a3ddc4` | **3,022** | 占当前基线总文件数 **76.14%**（3,022 / 3,969） |
| **分叉后同路径改写文件（`M`）** | `git diff --name-only --diff-filter=M 1fcac3ac 02a3ddc4` | **397** | 占原 1,015 个基线文件的 39.11% |
| **分叉后已删除基线文件（`D`）** | `git diff --name-only --diff-filter=D 1fcac3ac 02a3ddc4` | **68** | 已从当前树移除 |
| **分叉后重命名基线文件（`R`）** | `git diff --name-only --diff-filter=R 1fcac3ac 02a3ddc4` | **3** | 路径迁移留存 |
| **分叉前同路径留存文件合计** | `1,015 - 68 - 3`（`547` 未改 + `397` 已改） | **944** | 恒等校验：`944 + 3 (R) + 3,022 (A) = 3,969` |
| **Rust 源码 SPDX 声明覆盖** | `src-tauri/src/**/*.rs` 扫描 `SPDX-License-Identifier: MIT` | **59 / 108**（Track B 新增 `pdf_subset.rs` 后为 **60 / 109**） | 54.63%（基线）/ 55.05%（含 `pdf_subset.rs`），其余受根目录 `LICENSE`（MIT）统辖 |
| **前端源码 SPDX 声明覆盖** | `src/**/*.{ts,tsx,mts}` 扫描 `SPDX-License-Identifier` | **289 / 2,425**（Track B 新增 `skill-md-exporter.ts` 后为 **290 / 2,426**） | 11.92%（基线），其余受根目录 `LICENSE`（MIT）统辖 |

> **说明**：`git diff` 按路径标识跟踪；上述 **944** 个同路径继承文件（含 **547** 个未改动文件）及 **3** 个重命名文件共同构成 **路径 A** 外部书面授权或后续逐文件溯源核查的目标全集；严禁未经核查将分叉前历史文件伪称为「已重许可」或事后篡改历史提交作者信息。

---

## 3. 前端与 Tauri 安全配置审计摘要

| 检查项 | 依据文件与字段 | 审计结论 |
|---|---|---|
| **全局 Tauri 对象隔离** | `src-tauri/tauri.conf.json` → `app.withGlobalTauri` | **PASS**：生产配置显式设为 `false`（`scripts/tauri.mcp-test.conf.json` 中的 `withGlobalTauri: true` 仅用于 `mcp-test` 受控测试叠层，不进入发布包） |
| **内容安全策略（CSP）与代码执行面** | `src-tauri/tauri.conf.json` → `app.security.csp` 与全仓 `src/`、`src-tauri/` 扫描 | **PASS**：CSP 为 `default-src 'self'; connect-src 'self' https: http:; img-src 'self' asset: https://asset.localhost; media-src 'self' asset: https://asset.localhost; style-src 'self' 'unsafe-inline'; worker-src 'self' blob: data:`；全仓 `src-tauri/*.json` 与 `src/` 含 **0** 处 `'unsafe-eval'`、**0** 处生产 `eval(` 或 `new Function(` |
| **Capabilities 最小权限边界** | `src-tauri/capabilities/default.json` | **PASS**：仅绑定 `windows: ["main"]` 窗口，显式声明 `core`/`opener`/`dialog`/`store`/`updater`/`http`（HTTPS 与本地回环白名单） |
| **双源 OTA 更新与签名校验** | `src-tauri/tauri.conf.json` → `plugins.updater` | **PASS**：配置主源 GitHub Releases 与镜像备用双端点，并强制通过内置 Minisign `pubkey` 验签 |

---

## 4. 合规现状与诚实边界声明

1. **已有声明依据**：提交 `e3c8c080` 记录了项目所有者对上游授权链（`nashsu/llm_wiki` → `Mochocyang/QMAI` → `smith`）的确认，且分叉点 `1fcac3ac`（2026-06-26）之后已有 **3,022** 个独立新增文件由 `Smith-106/niko-buddy` 演化并消除了已知 `LGPL-2.1` 依赖（`25e1b017`）。
2. **当前仓内书面存证缺口（不伪造、如实登记）**：截至本台账更新日，**仓库内部仍未归档 `Yong Su`（`nashsu/llm_wiki`）或 `Mochocyang`（`Mochocyang/QMAI`）签署的书面 MIT 重许可 / 双协议豁免文件原件**。仅依赖 `e3c8c080` 提交日志中的单方备注，在正式对外商业分发或第三方尽职调查时仍存在举证风险；**绝不伪造书面授权，也不对 `1fcac3ac` 历史文件做无授权净室清洗宣称**。
3. **非商业 / 内部研发边界**：在完成第 5 节 Path A 书面授权归档前，本仓库的 `MIT` 声明仅适用于 `1fcac3ac` 之后独立新增代码及在「上游已授权」前提下的内部/源码合规审计；对外商业发布须先通过 Path A 外部法律门禁。

---

## 5. 对外商业分发前必过门禁（MOD-08 Path A 外部法律门禁 + 恒常纪律）

### 5.1 MOD-08 Path A 历史继承模块书面重许可门禁（保留为外部硬阻断门）

- **路径 A（书面重许可 / 双协议豁免存证 — 强制保留）**：必须从 **`Yong Su`**（针对 `nashsu/llm_wiki` 继承部分）与 **`Mochocyang`**（针对 `Mochocyang/QMAI` `1fcac3ac` 前继承代码，涉及 1,015 基线中仍在仓的 944 同路径 + 3 重命名文件）取得书面 MIT 重许可或商业双许可豁免凭证（正式邮件 / Signed Agreement / 原仓库公开 LICENSE 修订存证），归档至 `docs/legal/` 并更新本台账，方可视为通过对外商业分发门禁。
- **路径 B 边界声明（不越权执行）**：在未获得项目法律负责人正式批复前，不得对 `1fcac3ac` 历史文件宣称或执行“净室重写替代书面授权”。

### 5.2 恒常工程红线（持续执行）

1. **禁止逆向合入上游代码**：`origin`（`Mochocyang/QMAI`）与 `reference/QMAI-upstream`（`GPL-3.0`）永久保持只读对照；严禁 `git pull origin`、cherry-pick 或复制 v3.x 源码进 `niko-buddy`。
2. **唯一推送目标**：所有研发与发布推送仅走 `smith`（`Smith-106/niko-buddy`）。
3. **第三方依赖与架构硬门禁**：每次新增依赖同步更新工作区 `THIRD-PARTY-NOTICES` §1，严禁引入 GPL/LGPL/AGPL 强传染包，并严守 `MOD-20` 零 Node Gateway 架构边界。
