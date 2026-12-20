---
name: craft-template-foreshadowing-bitemporal-ledger
version: 2.0.0
description: 净室原创写作结构化模板「双时态伏笔埋设—推进—回收台账模板」，可直接复制到项目 wiki/ 或大纲目录使用。
license: MIT
author: Niko Buddy Contributors
status: active
tags:
  - web-novel-craft
  - template
  - foreshadowing-bitemporal-ledger
---

# 双时态伏笔埋设—推进—回收台账模板

> **账本用途**：将本表存入 `wiki/foreshadowing.md`，按埋设章、催化章与最晚回收章闭环跟踪；共享协议见 [SERIALIZATION-AND-TEMPLATE-PROTOCOL.md](../_shared/SERIALIZATION-AND-TEMPLATE-PROTOCOL.md)。

## 一、双时态伏笔全生命周期记录表

```markdown
## 双时态伏笔埋设—推进—回收台账模板（实例填写区）
- 伏笔编号 / 核心物件或台词锚点 / 埋设章节（valid_at）：
- 角色获知边界与读者揭晓章节（revealed_at / 预计回收章）：
- 至少两次中途轻触提醒（Three-Touch 铺垫章序）：
- 回收时兑现的认知颠覆、情感回声与不可逆代价：
```

## 二、超期伏笔预警与兑现核销

- **逐章核销纪律**：新埋草蛇灰线当日入账，完成反转揭晓后即刻标为已回收并注明兑现章次与读者反馈。
- **超期钩子扫描**：定期调用 `steward.ops.chase_debt_inspect` 排查超过预期回收窗口仍未推进的悬念，避免长篇烂尾。
