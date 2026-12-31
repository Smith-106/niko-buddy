# 子智能体编码硬约束块（棘轮前置守则）

> 用途：在派发任何修改 `QMAI/` 代码的子智能体前，将下方「可直接复制的硬约束块」原样粘贴进子智能体任务说明（Prompt），把体积、复杂度、死导出、单写者与覆盖率约束前置到编码阶段，避免全量门禁阶段返工。

## 可直接复制的硬约束块

```markdown
### 仓库硬约束（编码前必读，交付前自检）

1. **体积棘轮（`scripts/check-size-ratchet.mjs`）**
   - 单文件硬上限 `FILE_MAX_LINES = 1200` 行，单函数硬上限 `FUNCTION_MAX_LINES = 150` 行（覆盖所有生产 TS/TSX 文件）。
   - 已在 `scripts/size-ratchet-baseline.json` 基线中的超限文件/函数只允许缩短，严禁继续增长。
2. **圈复杂度与嵌套深度棘轮（`scripts/check-complexity-ratchet.mjs` + `eslint.config.js`）**
   - TS/TSX 生产代码硬上限：`MAX_CYCLOMATIC_COMPLEXITY = 20`、`MAX_NESTING_DEPTH = 4`（只降不升，已在基线内的超限函数不得增加）。
   - ESLint Tier 2 静态上限：`complexity <= 45`、`max-depth <= 6`，全仓 `--max-warnings=0`。
   - 新增或修改 MCP Handler / 门控函数时，若逻辑分支较多请先拆出纯辅助函数，确保单函数 CC `<= 20` 且嵌套 `<= 4`。
3. **死导出禁令（`scripts/check-dead-exports.mjs`）**
   - 严禁在 `src/` 或 `scripts/` 新增无人引用的 `export`；仅为单测导出的纯函数必须确实被对应 `*.spec.*` 文件 `import`。
4. **其余一致性与防回退棘轮（`scripts/check-consistency.mjs` & `scripts/check-generated.mjs`）**
   - `novel/single-writer-allowlist`：`.novel/**/*.json` 写入必须走单一/受控写入者白名单；`.novel/status.json` 唯一写入口为 `src/lib/novel/novel-session-status.ts`。
   - `atlas/wave3-ratchet`：新增 `src/lib/novel/**` 模块必须接入主链并同步 `src/lib/novel/module-atlas.generated.json`，`unwired` / `specOnly` 只降不升。
   - `testing/v8-ignore-ratchet`：严禁新增 `v8/c8/istanbul ignore` 注释（只减不增；存量非 `stop` 项必须附 `-- <reason>`）。
   - `maintainability/silent-catch-ratchet`：严禁新增静默空 `catch`（零容忍锚点必须为 0）。
   - `dependencies/no-ghost-deps`、`rust/panic-guard-coverage`、`ux/idle-mount-guard`、`ux/a11y-and-confirm-guards`、`ai/stream-chat-facade`、`check:rust-dead-code`、`check:bundle-budget`、`gen:check`（含 `ipc-wire-parity`）与 MCP compact wire 压缩率守卫：均不得回退，严禁通过抬高基线绕过。
5. **结构边界与许可证头**
   - 严守 `QMAI/CLAUDE.md`「禁止做法 4」（F1–F15 拆分边界）：向已拆分的 15 个主视图/Store 新增纯逻辑/子组件/配置时，必须放入对应 `*-helpers.ts` / `*-widgets.tsx` / `*-config.ts`，不得继续堆砌主文件。
   - 新增文件的 SPDX 许可证头照抄同目录邻近文件（TS/JS/MJS：`MIT`，Rust 业务文件按同目录惯例）。
6. **架构硬红线**
   - 严禁新增顶层 MCP 工具（保持注册数 `54`、特权工具数 `28`）；新能力以子动作挂载在现有聚合工具下。
   - 严守 Draft-first 安全边界与 `Consistency(P0) > Anti-AI(P1) > Quality(P2)` 门控优先级。
7. **测试与覆盖率要求**
   - 新增 `src/**` 生产文件必须附带同目录 `*.spec.ts(x)` 单测，新代码以 100% 行/分支覆盖为目标，不得拉低 `scripts/coverage-baseline.json`。
8. **交付前必跑自检**
   - 在报告任务完成前，必须先在 `QMAI/` 执行 `npm run verify:changed` 并确认全部通过，在最终回报中贴出 `[verify:changed] RESULT: ...` 汇总行。
   - **严禁**同时运行 `vitest` 与 `cargo`；Windows 下 `cargo test` 默认 `-j 2`，遇到 `os error 1455` 降级为 `-j 1` 串行执行。
```

## 数值真源索引

- `scripts/check-size-ratchet.mjs`：`FILE_MAX_LINES = 1200`、`FUNCTION_MAX_LINES = 150`
- `scripts/check-complexity-ratchet.mjs`：`MAX_CYCLOMATIC_COMPLEXITY = 20`、`MAX_NESTING_DEPTH = 4`
- `eslint.config.js`：`complexity <= 45`、`max-depth <= 6`、`--max-warnings=0`
- `scripts/check-consistency.mjs`：`single-writer-allowlist`、`atlas/wave3-ratchet`、`v8-ignore-ratchet`、`silent-catch-ratchet`、`panic-guard-coverage`、`stream-chat-facade` 等全套机械门禁
