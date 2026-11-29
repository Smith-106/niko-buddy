# Niko Buddy v2.37.0 发布筹备与 GATE-CF-DEPLOY 决策日志

> **路径**：`docs/decision-log/20261129-v237-roadmap-release.md`
> **分支**：`release/v2.37.0`（基于 `smith/master @ 6cd8879e`）

## 一、覆盖交付范围（post-v2.36.0，PR #37–#45）

| 阶段 | 交付 PR / 提交 | 核心内容 |
|---|---|---|
| Stage 1 (P0) | `PR #37`–`#38`（`913a9dc0`–`7726875e`） | 便携版改为含 `pdfium.dll` + `skills/` 的整目录 ZIP；对齐 `analytics-worker` 现网域名；上线 `sync-release-docs.mjs` 发版文档自动同步；合入 WeKnora 三库只读 MCP 桥、99 项 SkillHub 路由、`book-rules.ts` 单一真源、`CraftPreset`、分级 De-AI 与 `RuntimeSkillResolver`；正式归档 `niko-studio/`。 |
| Stage 2 (P1) | `PR #39`–`#40`（`a0a16f03`–`53bfa51b`） | 落地 Wave 1.2（深章/runner 静态前缀、尾断点 BP4、`promptCacheKey` 透传、只读工具并发）；六维审查 `13 -> 7` 单步结构化 JSON；向 `context-engine` 暴露 Rust `CanonSearch` + `CanonQueryCache`，打通 `activateCanonDualMigration` 与三域记忆 retain。 |
| Stage 3 (P2) | `PR #41`–`#45`（`1a3e3cff`–`6cd8879e`） | 落地「作家模式 / 高级模式」分层（默认 6 入口）、ACP 连接状态胶囊与去工程术语、右 Dock 原地闭合定稿；Windows 真 WebView2 + Rust IPC 冒烟 E2E 7/7 通过；接入 CI `cargo-audit`、`zip 9`/`calamine 0.38` 升级与 72 条 `exhaustive-deps` 清零；`module-atlas` 未接线模块裁剪 `217 -> 94`；交付冷启动作者实测包 `docs/uat/cold-start-author-test-kit.md` 与诚实冻结 Track L9。 |
| Release & Ops | `release/v2.37.0` | 补齐 `analytics-worker` 防 SOCKS5 崩溃部署验收脚本与手动 GitHub Actions 工作流；全源升号 `2.37.0` 并自动同步 `README.md` / `docs-site/src/content/docs/download.md`。 |

## 二、发版渠道与节奏裁决

1. **节奏审计结论**：`v2.36.0` 于 `2026-11-28`（同一 UTC ISO 周及 30 日窗口）刚发布 `Latest`；直接发布 `v2.37.0` 为 `stable` 将触发 `weekly-stable` 与 `thirty-day-stable` 规则告警。
2. **渠道策略**：严格遵守 `RELEASING.md`「候选版一律走 `prerelease` 标记（内测渠道），验证通过后再提升为 `stable`」。`v2.37.0` 标签通过 `build.yml` 产出的签名 4 件套（含首个整目录 `niko-buddy_2.37.0_windows_X64_portable.zip`）先以 `--prerelease --latest=false` 签发，用于 5–10 名非程序员网文作者纯净环境冷启动实测；`Latest` 槽位继续保持 `v2.36.0`，零豁免通过 `npm run release:cadence`。待实测通过且进入新 ISO 周后，直接执行 `gh release edit v2.37.0 --repo Smith-106/niko-buddy --prerelease=false --latest` 晋升稳定版。

## 三、GATE-CF-DEPLOY（`analytics-worker` 现网部署诊断）

- **代码侧就绪**：`analytics-worker/tsconfig.json` 下 `tsc --noEmit` 与 `wrangler deploy --dry-run` 均已通过；新增 `analytics-worker/scripts/deploy-and-verify.mjs`（自动剥离会触发 `undici` `InvalidArgumentError` 的 `socks5://`/`socks5h://` 代理变量，识别 `wrangler 3.x` 未登录态 `exit 0` 文案，部署后轮询校验 `/health` 与无副作用 `/feedback` 路由）及 `.github/workflows/deploy-analytics-worker.yml`（`workflow_dispatch` 云端部署，绕开本机代理限制）。
- **人工收口待办**：因本机无 Cloudflare 登录会话且仓库 Secret 尚未配置 `CLOUDFLARE_API_TOKEN`，现网 `https://niko-buddy-analytics.niko-buddy.workers.dev/health` 仍待授权账户执行以下任一路径完成真实上线：
  1. 本机运行 `cd analytics-worker && npx wrangler login && npm run deploy:verify -- --smoke-feedback`；
  2. 在 GitHub `Settings -> Secrets and variables -> Actions` 配置 `CLOUDFLARE_API_TOKEN` 后手动触发 `Actions -> Deploy Analytics Worker`。

## 四、`v2.37.0` CI 阻断与 `v2.37.1` Fix-Forward 记录

- **`v2.37.0`（`build.yml #46228450755`）**：`Release CI Gate` 全绿，`Verify protoc`、`Build signed Tauri app`（`WINDOWS_RELEASE_TAURI_KEY` 签名）及 `Prepare Windows updater manifest` 均通过，仅在 `Build Windows portable` 阶段报 `缺少必需文件/目录 pdfium/pdfium.dll` 中止，未创建 Draft 与 Release。
- **根因**：Windows CI 的 `npx tauri build --bundles nsis` 直接将受版本控制的 `src-tauri/pdfium/pdfium.dll` 打入安装包，未在 `src-tauri/target/release/pdfium/pdfium.dll` 生成副本；`scripts/build-portable.mjs` 原先仅查找 target profile 目录。
- **Fix-Forward 处理**：遵循 `RELEASING.md`「禁止删除/移动已推送 tag，构建失败不发布」，保留 `v2.37.0` 原状留痕，在 `release/v2.37.1` 为 `resolvePortableSources` 补充 `src-tauri/pdfium/pdfium.dll` 仓库兜底并升号 `v2.37.1` 重新触发签名发布流程（先发 `prerelease`）。

## 五、`v2.37.1` 正式版晋升与 `GATE-CF-DEPLOY` 现网闭环记录

- **GATE-CF-DEPLOY 现网闭环**：在 `PR #48`（`smith/master @ 74052bd5`）及 Cloudflare 账户 `workers.dev` 子域改名为 `niko-buddy` 后，[Deploy Analytics Worker #46246402389](https://github.com/Smith-106/niko-buddy/actions/runs/46246402389)（18s）完成现网部署：D1 数据库 `qmai-analytics-db`（`fc75b68d-c1cc-4f6a-82cf-2cdf69cd2670`）完成 `schema.sql` 迁移，部署地址 `https://niko-buddy-analytics.niko-buddy.workers.dev` 与客户端默认端点精准对齐（`ENDPOINT_MATCHES_DEFAULT=true`），`GET /health` 与 `POST /feedback` 双检均通过。
- **`v2.37.1` 晋升稳定版（`Latest`）**：用户于 `2026-11-29` 明确下达「发布正式版本」指令，已执行 `gh release edit v2.37.1 --repo Smith-106/niko-buddy --prerelease=false --latest` 完成晋升（4 资产含 `niko-buddy_2.37.1_windows_X64_portable.zip` 58,261,725 B 与 `latest.json` 2,988 B 均实测通过）；同步在 `release-cadence-exemptions.json` 登记用户批准的 `weekly-stable` 与 `thirty-day-stable` 豁免。
