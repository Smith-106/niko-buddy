# Issue 入口分诊与排期规则

> 目的：防止大型捆绑 Issue 与功能 RFC 混入同一修复轮次导致范围爆炸与门禁返工，控制每轮交付规模在可预测、可验证的范围内。

## 1. 规模分级（按正文子项数 `subItems`）

| 级别 | 子项数 | 处置建议 |
|---|---|---|
| **S** | `<= 3` | 直接合批进入本轮修复 |
| **M** | `4–8` | 常规进入本轮修复 |
| **L** | `9–15` | 谨慎排期；若为 Bug 合集须确认是否可拆分 |
| **XL** | `> 15` | **禁止整包直接开工**：先拆分为原子 Issue 或按子项分批执行 |

## 2. 分诊与排期硬规则

1. **XL / 捆绑型 Bug 必须先拆或分批**：正文子项数 `> 15`（或 Bug 含 `bundle` 标记）时，不与其他 Issue 混装；超出单轮上限时独占批次并标注「需拆分」。
2. **Bug 与 RFC 严格分轮**：缺陷修复与新功能 RFC 不在同一轮混做，避免新增能力拉低覆盖率基线或引入契约耦合拖慢 Bug 收敛。
3. **RFC 每轮最多 1 个且只做 MVP**：每轮 RFC 仅落地最小可用 Zero-LLM 闭环，以子动作挂在现有聚合工具下（保持 MCP 注册总数与特权数不变），P1/P2 项延后并在回评中如实说明。
4. **单轮上限 `<= 20` 子项**：以分诊脚本统计的 `subItems` 之和为准，超出部分自动顺延至后续批次。
5. **执行中途新增 Issue 默认进下一轮**：已开工轮次锁死范围，中途追加的 Issue 自动进入下一轮排期（唯一例外：P0 数据损坏 / 丢稿类紧急缺陷）。

## 3. API / CLI 建单与分诊脚本为准

GitHub Web 表单模板（`.github/ISSUE_TEMPLATE/*.yml`）仅约束网页端提交；通过 `gh issue create` 或 REST/GraphQL API 创建的 Issue 不受表单必填项限制。因此，**所有开工排期一律以分诊脚本 `scripts/issue-triage.mjs` 的统计与批次计划为准**。

> 注意：`.github/ISSUE_TEMPLATE/` 中的 Issue Forms 仅在仓库默认分支 `master` 上对网页端生效；当前开发分支合并至 `master` 后，新表单模板才会对外可见。

## 4. 使用示例

在 `QMAI/` 目录执行：

```powershell
# 分诊指定编号列表
npm run issues:triage -- 215 216 217

# 扫描全部 Open Issues 并输出批次计划
npm run issues:triage -- --state open

# 调整单轮子项上限或输出 JSON 供编排脚本消费
npm run issues:triage -- --state open --max-items 15 --json
```
