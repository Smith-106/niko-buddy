// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import type {
  CustomCharacterAuraGenerationInput,
  CustomSourceIndexInput,
} from "./character-aura-types"
import { splitSourceLines } from "./character-aura-utils"

function isSourceSearchEnabled(input: CustomSourceIndexInput): boolean {
  return Boolean(input.enableWebSearch ?? input.webSearchEnabled)
}

export function customSourceIndexMarkdown(input: CustomSourceIndexInput): string {
  const urls = splitSourceLines(input.sourceUrls)
  const paths = splitSourceLines(input.localDocumentPaths)
  const searchEnabled = isSourceSearchEnabled(input)
  const prompt = input.generationPrompt?.trim()
  const searchQueries = input.searchQueries ?? []
  const searchResults = input.webSearchResults ?? []
  const failedSearchUrls = input.failedSearchUrls ?? []
  const noteLines = input.generationNotes ?? []
  return [
    "## 资料索引",
    "",
    "### 生成提示词",
    "",
    prompt || "- 未填写",
    "",
    "### AI 搜索",
    "",
    `- 状态：${searchEnabled ? "已开启" : "未开启"}`,
    searchQueries.length > 0 ? `- 检索词：${searchQueries.join("；")}` : "- 检索词：未生成",
    "",
    "### 网页资料地址",
    "",
    urls.length > 0 ? urls.map((url) => `- ${url}`).join("\n") : "- 未填写",
    "",
    "### 本地文档路径",
    "",
    paths.length > 0 ? paths.map((path) => `- ${path}`).join("\n") : "- 未填写",
    "",
    "### 联网补充来源",
    "",
    searchResults.length > 0
      ? searchResults
        .slice(0, 5)
        .map((result) => `- ${result.title}｜${result.source}\n  ${result.url}`)
        .join("\n")
      : searchEnabled
        ? "- 本次未拿到可用的 AI 搜索结果"
        : "- 未开启 AI 搜索",
    failedSearchUrls.length > 0
      ? `\n### 联网抓取失败\n\n${failedSearchUrls.map((url) => `- ${url}`).join("\n")}`
      : "",
    noteLines.length > 0
      ? `\n### 生成备注\n\n${noteLines.map((note) => `- ${note}`).join("\n")}`
      : "",
  ].filter(Boolean).join("\n")
}

export function localDocumentContentMarkdown(input: CustomCharacterAuraGenerationInput): string {
  const imported = input.importedDocuments.length > 0
    ? `## 本地文档正文\n\n${input.importedDocuments.map((document) => `### ${document.path}\n\n${document.content}`).join("\n\n")}`
    : "## 本地文档正文\n\n未读取到本地文档正文。"
  const failed = input.failedDocuments.length > 0
    ? `\n\n## 本地文档读取失败\n\n${input.failedDocuments.map((path) => `- ${path}：读取失败`).join("\n")}`
    : ""
  return `${imported}${failed}`
}

export function urlDocumentContentMarkdown(input: CustomCharacterAuraGenerationInput): string {
  const imported = input.importedUrls.length > 0
    ? `## 网页资料正文\n\n${input.importedUrls.map((document) => `### ${document.url}\n\n${document.content}`).join("\n\n")}`
    : "## 网页资料正文\n\n未读取到网页资料正文。"
  const failed = input.failedUrls.length > 0
    ? `\n\n## 网页资料读取失败\n\n${input.failedUrls.map((url) => `- ${url}：读取失败`).join("\n")}`
    : ""
  return `${imported}${failed}`
}

export function searchDocumentContentMarkdown(input: CustomCharacterAuraGenerationInput): string {
  const imported = input.importedSearchDocuments.length > 0
    ? `## AI 搜索网页正文\n\n${input.importedSearchDocuments.map((document) => `### ${document.title}\n\n- 来源：${document.source}\n- 链接：${document.url}\n- 检索词：${document.query || "未记录"}\n- 摘要：${document.snippet || "无"}\n\n${document.content}`).join("\n\n")}`
    : `## AI 搜索网页正文\n\n${input.enableWebSearch ? "未读取到可用的 AI 搜索网页正文。" : "未开启 AI 搜索。"}`
  const failed = input.failedSearchUrls.length > 0
    ? `\n\n## AI 搜索网页读取失败\n\n${input.failedSearchUrls.map((url) => `- ${url}：读取失败`).join("\n")}`
    : ""
  return `${imported}${failed}`
}
