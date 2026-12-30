// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

import remarkGfm from "remark-gfm"
import remarkMath from "remark-math"
import rehypeKatex from "rehype-katex"

/**
 * 共享 Markdown + KaTeX 数学渲染插件列表（无 rehype-raw，守恒 CWE-915 安全边界）。
 *
 * 与纯图片路径解析模块 `markdown-image-resolver.ts` 物理隔离，仅由需要数学公式渲染的
 * 懒加载组件（如 chat-message）或按需动态 import() 引入，避免首屏静态锁定 katex-vendor。
 */
export const sharedRemarkPlugins = [remarkGfm, remarkMath]
export const sharedRehypePlugins = [rehypeKatex]
