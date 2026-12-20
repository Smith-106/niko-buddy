# Contributing to Niko Buddy

感谢参与 Niko Buddy（`QMAI/`）开发。开始修改代码前，请遵循以下开发环境与架构约束。

## 环境要求

- **Node.js**：`>= 23.6`（见 `package.json` `engines.node`）
- **Rust**：`stable` 工具链 + `clippy` 组件（见 `.github/workflows/checks.yml`）
- **Windows / Linux 系统依赖**：Tauri 2 桌面构建依赖及 `protoc`（Linux 需 WebKitGTK / OpenSSL 开发库，参见 `docs-site/src/content/docs/dev/build.md`）

## 核心开发纪律

1. **运行时唯一真源**：`.novel/status.json` 由应用编排层维护，禁止新建第二份会话状态文件。
2. **Draft-first 安全边界**：所有 AI 输出必须先进入 `pending` / `ready` 草稿态，人工 `accept` 后才写入正式正文与正式记忆。
3. **门控优先级固定**：`Consistency (P0) > Anti-AI (P1) > Quality (P2)`，机械检测先于语义检测，`Quality` 不得覆盖 `Consistency` 失败。
4. **模块边界约束**：
   - `shared -> stores` 仅允许 `import type`（新增跨层状态读取请通过 `src/lib/novel/host-port.ts` 注入）；
   - `src/lib/novel/*/index.ts` 禁止 `export *` 通配重导出；
   - `src-tauri/src/commands/` 内部子模块默认保持 `pub(crate)` 可见性。
5. **版本与生成物同步**：发版版本号（当前 `v2.49.0-rc.2`）跨 10 处单一真源一致，生成物不得手工编辑。

## 验证命令

日常开发内环（暖缓存 `<45s`，并行执行增量 `typecheck` + 缓存 `lint` + `consistency`）：

```bash
npm run verify:fast
```

提交或发版前完整门禁：

```bash
npm run typecheck:force
npm run lint
npm run lint:typed
npm run consistency
npm run gen:check
npm run check:dead-exports
npm run check:rust-dead-code
npm run eval:gov:gate
node scripts/verify-governance-anchors.mjs
node scripts/guard-consensus-antigoals.mjs
npm run test:mocks
npm run test:coverage:ratchet
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
cargo test --manifest-path src-tauri/Cargo.toml
```

如需运行项目健康诊断，可执行 `npm run doctor`。

## Git 远程与提交规范

- 产品远端为 `smith`（`Smith-106/niko-buddy`）；`origin` 仅作上游只读对照，请勿默认推送至 `origin`。
- 提交信息使用 `类型: 简短描述`（如 `feat:`、`fix:`、`refactor:`、`docs:`、`test:`、`chore:`）。
