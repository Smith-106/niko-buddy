# ADR-008：Option C 终局单一主线收敛裁决（确立 `QMAI/` 为唯一活跃主线）

> 本文件为治理根仓 `niko-hub/docs/decisions/ADR-008-final-single-mainline-convergence.md` 的唯一活跃主线镜像副本。

- **状态（Status）**：`Accepted (Final Single-Mainline Convergence)`
- **生效日期（Effective Date）**：`2026-12-26`（早于硬日落截止日 `2027-01-23`）
- **Winning Track**: `TRACK-B`
- **商业决策依据**：`niko-hub/docs/decisions/OPTION-C-COMMERCIAL-DECISION.md`（`DEC-OPT-C-BIZ`，Owner `Smith-106` 于 `2026-12-26T19:33:54+09:00` 书面确认选择 `TRACK-B`）
- **取代（Supersedes）**：`ADR-007`（Option C 四周收敛冻结令）、`ADR-006`（洁净室主线继任提案）
- **承接并确认**：`ADR-005`（`QMAI/` `GPL-3.0-only` 正式开源主干）

## 裁决摘要

1. **唯一活跃主线**：本仓库 `QMAI/`（远端 `smith=Smith-106/niko-buddy`，`GPL-3.0-only`，基线 `98e65bfa` / `v2.52.2`）正式确立为 Niko Buddy 唯一活跃主线，已通过合法单向 `MIT → GPL-3.0-only` 回流完整吸收 `clean_dev` 安全与 WAL 核心护城河（见 `docs/legal/UPSTREAM-PROVENANCE-GPL3.md` §4.1）。
2. **次仓永久只读归档**：`C:\Users\niko\Desktop\dev\niko-buddy-clean` 与 `niko-hub/niko-buddy-clean`（`6ec6246`）均转入永久只读归档，写入 `ARCHIVED.md` 并锁死本地 push URL 为 `DISABLED_ARCHIVED_READONLY`，离线 `.bundle` 与 SHA-256 灾备回执落盘 `C:\cleanroom-backups\niko-buddy-clean-20261226\`；严禁删除历史。
3. **Owner 专属待办**：GitHub 远端 `gh repo archive Smith-106/niko-buddy-clean --yes` 与 Windows Authenticode / Azure Trusted Signing 证书采购及 `windows-release-signing` Environment 注入清单见 `docs/uat/OPTION-C-FINAL-UAT.md` §4，须由 Owner `Smith-106` 亲自确认执行。
4. **恒常纪律**：`origin`（`Mochocyang/QMAI`）永久禁推；所有回流的一方文件保留原 `SPDX-License-Identifier: MIT` 头；全体作品按 `GPL-3.0-only` 分发并持续通过 `npm run sca:licenses` 与 `npm run sca:cargo-deny`。
