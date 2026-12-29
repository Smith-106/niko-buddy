// SPDX-License-Identifier: MIT
// Niko Buddy Web Clipper popup controller (authenticated loopback bridge + bilingual + dark theme)

"use strict";

(function initNikoBuddyClipperModule(globalScope) {
  const DEFAULT_BRIDGE_PORT = 45871;
  const MIN_BRIDGE_PORT = 1024;
  const MAX_BRIDGE_PORT = 65535;
  const MAX_CLIP_PAYLOAD_BYTES = 2 * 1024 * 1024;
  const STORAGE_KEY_CONFIG = "nikoBuddyClipperConfig";
  const FALLBACK_MAX_CHARS = 50000;
  const MIN_PREVIEW_HEIGHT = 100;
  const MAX_PREVIEW_HEIGHT = 300;
  const POPUP_FIXED_HEIGHT = 500;
  const NOISE_SELECTORS = [
    "script",
    "style",
    "noscript",
    "iframe",
    "nav",
    "header",
    "footer",
    "aside",
    ".sidebar",
    ".ad",
    ".ads",
    ".advertisement",
    ".comments",
    "#comments",
    '[role="navigation"]',
    '[role="banner"]',
    '[role="contentinfo"]',
  ].join(", ");

  const I18N = {
    zh: {
      pairingSettings: "配对设置",
      hidePairing: "收起配对",
      localeToggle: "EN",
      localeToggleAria: "切换到英文界面",
      portLabel: "本机端口",
      tokenLabel: "Web Clipper 专属令牌",
      tokenPlaceholder: "粘贴设置页「外部控制 → Web Clipper 令牌」",
      pairingHint:
        "在 Niko Buddy「设置 → 外部控制」开启本地服务，使用专属 Web Clipper 令牌（非全权 MCP 令牌），并将本扩展 ID 加入白名单（仅连接 127.0.0.1 回环）。",
      extensionIdLabel: "当前扩展 ID（需加入桌面端白名单）",
      copyExtensionId: "复制 ID",
      copiedExtensionId: "已复制",
      saveAndTest: "保存并测试连接",
      projectLabel: "目标项目",
      loadingProjects: "加载项目中…",
      noProjects: "无可用项目",
      titleLabel: "剪藏标题",
      titlePlaceholder: "页面标题",
      urlLabel: "来源地址",
      previewLabel: "Markdown 预览",
      previewPlaceholder: "正在提取网页正文…",
      extractPending: "准备提取…",
      modeFallback: "纯文本降级",
      modeReadability: "Readability + Markdown",
      charsUnit: "字符",
      checking: "正在检测本地 Niko Buddy 服务…",
      needPairing: "请先配置本机端口与 Web Clipper 专属令牌后再连接",
      connected: "已通过鉴权连接本地 Niko Buddy 服务（127.0.0.1:",
      connectedEnd: "）",
      authFailed: "鉴权失败：请检查是否填写了专属 Web Clipper 令牌（非全权 MCP 令牌，HTTP 401）",
      originForbidden: "扩展未授权：请在 Niko Buddy「设置 → 外部控制」将当前扩展 ID 加入白名单（HTTP 403）",
      disconnected: "未连接到 Niko Buddy 桌面端（仅本地预览，不可保存）",
      invalidPort: "端口无效：请输入 1024–65535 之间的整数",
      needToken: "请填写 Web Clipper 专属令牌后再测试连接",
      submitBtn: "投递到 Niko Buddy",
      submitDisconnected: "桌面端未连接（不可保存）",
      submitDone: "已投递",
      selectProjectFirst: "请先选择一个目标项目",
      sending: "正在投递剪藏内容…",
      clipSuccessPrefix: "已保存至 ",
      clipSuccessFallback: "已成功投递至 Niko Buddy 项目",
      clipFailedPrefix: "投递失败：",
      noResponse: "无响应",
      invalidJson: "服务响应非合法 JSON",
      httpErrorPrefix: "投递失败（HTTP ",
      httpErrorSuffix: "）",
      payloadTooLarge: "剪藏内容超过 2 MiB 上限，请精简正文后再投递",
      unknownError: "未知错误",
    },
    en: {
      pairingSettings: "Pairing",
      hidePairing: "Hide Pairing",
      localeToggle: "中文",
      localeToggleAria: "Switch to Chinese UI",
      portLabel: "Local Port",
      tokenLabel: "Web Clipper Token",
      tokenPlaceholder: "Paste dedicated Web Clipper token from Settings",
      pairingHint:
        "Enable the local service in Niko Buddy (Settings → External Control), use the dedicated Web Clipper Token (not full MCP token), and register this Extension ID in the allowlist (127.0.0.1 loopback only).",
      extensionIdLabel: "Extension ID (register in desktop allowlist)",
      copyExtensionId: "Copy ID",
      copiedExtensionId: "Copied",
      saveAndTest: "Save & Test",
      projectLabel: "Target Project",
      loadingProjects: "Loading projects…",
      noProjects: "No registered projects",
      titleLabel: "Clip Title",
      titlePlaceholder: "Page title",
      urlLabel: "Source URL",
      previewLabel: "Markdown Preview",
      previewPlaceholder: "Extracting webpage content…",
      extractPending: "Preparing extraction…",
      modeFallback: "Plain text fallback",
      modeReadability: "Readability + Markdown",
      charsUnit: "chars",
      checking: "Checking local Niko Buddy service…",
      needPairing: "Configure local port & dedicated Web Clipper Token to connect",
      connected: "Authenticated with local Niko Buddy (127.0.0.1:",
      connectedEnd: ")",
      authFailed: "Authentication failed: use the dedicated Web Clipper Token (not full MCP token, HTTP 401)",
      originForbidden: "Extension not allowlisted: register this Extension ID in Niko Buddy Settings → External Control (HTTP 403)",
      disconnected: "Niko Buddy desktop not connected (local preview only)",
      invalidPort: "Invalid port: enter an integer between 1024 and 65535",
      needToken: "Enter the dedicated Web Clipper Token before testing connection",
      submitBtn: "Clip to Niko Buddy",
      submitDisconnected: "Desktop not connected",
      submitDone: "Clipped",
      selectProjectFirst: "Select a target project first",
      sending: "Sending clipped Markdown…",
      clipSuccessPrefix: "Saved to ",
      clipSuccessFallback: "Clipped to Niko Buddy project",
      clipFailedPrefix: "Clip failed: ",
      noResponse: "No response",
      invalidJson: "Invalid JSON response from server",
      httpErrorPrefix: "Clip failed (HTTP ",
      httpErrorSuffix: ")",
      payloadTooLarge: "Clipped payload exceeds the 2 MiB limit; please shorten the content before submitting",
      unknownError: "Unknown error",
    },
  };

  function resolveLocale(raw) {
    if (typeof raw === "string") {
      const lower = raw.trim().toLowerCase();
      if (lower.startsWith("en")) return "en";
      if (lower.startsWith("zh")) return "zh";
    }
    const navLang =
      globalScope &&
      globalScope.navigator &&
      typeof globalScope.navigator.language === "string"
        ? globalScope.navigator.language
        : "zh";
    return navLang.toLowerCase().startsWith("en") ? "en" : "zh";
  }

  function normalizePort(raw) {
    const n = typeof raw === "number" ? raw : Number.parseInt(String(raw ?? "").trim(), 10);
    if (!Number.isInteger(n) || n < MIN_BRIDGE_PORT || n > MAX_BRIDGE_PORT) {
      return null;
    }
    return n;
  }

  /**
   * 仅构造 `127.0.0.1` 回环地址，杜绝任何外部主机或 SSRF 跳转。
   */
  function buildBridgeBaseUrl(port) {
    const safePort = normalizePort(port) || DEFAULT_BRIDGE_PORT;
    return "http://127.0.0.1:" + safePort;
  }

  function buildAuthHeaders(token, includeJson) {
    const headers = {};
    const trimmed = typeof token === "string" ? token.trim() : "";
    if (trimmed) {
      headers.Authorization = "Bearer " + trimmed;
    }
    if (includeJson) {
      headers["Content-Type"] = "application/json";
    }
    return headers;
  }

  function getExtensionId(chromeApi) {
    if (
      chromeApi &&
      chromeApi.runtime &&
      typeof chromeApi.runtime.id === "string"
    ) {
      return chromeApi.runtime.id.trim();
    }
    return "";
  }

  function getStorageArea(chromeApi, storageOverride) {
    if (storageOverride) return storageOverride;
    if (chromeApi && chromeApi.storage && chromeApi.storage.local) {
      return chromeApi.storage.local;
    }
    return null;
  }

  async function loadConfig(chromeApi, storageOverride) {
    const defaults = {
      port: DEFAULT_BRIDGE_PORT,
      token: "",
      locale: resolveLocale(),
    };
    const area = getStorageArea(chromeApi, storageOverride);
    if (!area || typeof area.get !== "function") {
      return defaults;
    }
    try {
      const data = await new Promise((resolve) => {
        const maybePromise = area.get([STORAGE_KEY_CONFIG], (result) => {
          resolve(result || {});
        });
        if (maybePromise && typeof maybePromise.then === "function") {
          maybePromise.then((res) => resolve(res || {}), () => resolve({}));
        }
      });
      const saved = data && data[STORAGE_KEY_CONFIG];
      if (!saved || typeof saved !== "object") return defaults;
      return {
        port: normalizePort(saved.port) || DEFAULT_BRIDGE_PORT,
        token: typeof saved.token === "string" ? saved.token.trim() : "",
        locale: saved.locale === "en" || saved.locale === "zh" ? saved.locale : defaults.locale,
      };
    } catch (_err) {
      return defaults;
    }
  }

  async function saveConfig(config, chromeApi, storageOverride) {
    const area = getStorageArea(chromeApi, storageOverride);
    const normalized = {
      port: normalizePort(config.port) || DEFAULT_BRIDGE_PORT,
      token: typeof config.token === "string" ? config.token.trim() : "",
      locale: config.locale === "en" ? "en" : "zh",
    };
    if (!area || typeof area.set !== "function") {
      return normalized;
    }
    try {
      await new Promise((resolve) => {
        const payload = { [STORAGE_KEY_CONFIG]: normalized };
        const maybePromise = area.set(payload, () => resolve(undefined));
        if (maybePromise && typeof maybePromise.then === "function") {
          maybePromise.then(() => resolve(undefined), () => resolve(undefined));
        }
      });
    } catch (_err) {
      // 存储不可用时仅保留当前内存会话
    }
    return normalized;
  }

  function extractProjectName(projectPath) {
    if (typeof projectPath !== "string") return "";
    const trimmed = projectPath.trim().replace(/[\\/]+$/, "");
    if (!trimmed) return "";
    const segments = trimmed.split(/[\\/]/).filter(Boolean);
    return segments.length > 0 ? segments[segments.length - 1] : trimmed;
  }

  function isTrackingPixelImage(node) {
    if (!node || node.nodeName !== "IMG") return false;

    const parsePx = (raw) => {
      if (raw === null || raw === undefined) return null;
      const text = String(raw).trim();
      if (!text) return null;
      const match = /^(\d+(?:\.\d+)?)(?:px)?$/i.exec(text);
      if (!match) return null;
      const val = Number(match[1]);
      return Number.isFinite(val) ? val : null;
    };

    const attrW = parsePx(node.getAttribute && node.getAttribute("width"));
    const attrH = parsePx(node.getAttribute && node.getAttribute("height"));
    if ((attrW !== null && attrW < 10) || (attrH !== null && attrH < 10)) {
      return true;
    }

    const styleAttr = (node.getAttribute && node.getAttribute("style")) || "";
    const styleWMatch = /(?:^|;)\s*width\s*:\s*([^;]+)/i.exec(styleAttr);
    const styleHMatch = /(?:^|;)\s*height\s*:\s*([^;]+)/i.exec(styleAttr);
    const styleW = styleWMatch ? parsePx(styleWMatch[1]) : null;
    const styleH = styleHMatch ? parsePx(styleHMatch[1]) : null;
    return (styleW !== null && styleW < 10) || (styleH !== null && styleH < 10);
  }

  function convertHtmlTableToMarkdown(tableNode) {
    const rowNodes = Array.from(tableNode.querySelectorAll("tr"));
    if (rowNodes.length === 0) return "";

    const matrix = [];
    for (const row of rowNodes) {
      const cells = Array.from(row.children).filter(
        (el) => el.nodeName === "TH" || el.nodeName === "TD",
      );
      if (cells.length === 0) continue;
      const values = cells.map((cell) =>
        (cell.textContent || "")
          .replace(/\r?\n+/g, " ")
          .replace(/\s+/g, " ")
          .replace(/\|/g, "\\|")
          .trim(),
      );
      matrix.push(values);
    }

    if (matrix.length === 0) return "";

    const colCount = Math.max(1, ...matrix.map((row) => row.length));
    const padRow = (row) => {
      const copy = row.slice(0, colCount);
      while (copy.length < colCount) copy.push("");
      return "| " + copy.join(" | ") + " |";
    };

    const headerLine = padRow(matrix[0]);
    const separatorLine = "| " + Array(colCount).fill("---").join(" | ") + " |";
    const bodyLines = matrix.slice(1).map(padRow);
    return "\n\n" + [headerLine, separatorLine].concat(bodyLines).join("\n") + "\n\n";
  }

  function createConfiguredTurndownService(TurndownCtor) {
    const service = new TurndownCtor({
      headingStyle: "atx",
      codeBlockStyle: "fenced",
      bulletListMarker: "-",
    });

    service.addRule("nikoTrackingPixelFilter", {
      filter: function filterTrackingPixel(node) {
        return isTrackingPixelImage(node);
      },
      replacement: function dropTrackingPixel() {
        return "";
      },
    });

    service.addRule("nikoMarkdownTable", {
      filter: "table",
      replacement: function replaceTable(_content, node) {
        return convertHtmlTableToMarkdown(node);
      },
    });

    return service;
  }

  function extractFallbackPlainText(doc, maxChars) {
    const limit = typeof maxChars === "number" && maxChars > 0 ? maxChars : FALLBACK_MAX_CHARS;
    if (!doc || !doc.body) return "";

    const bodyClone = doc.body.cloneNode(true);
    const noiseNodes = bodyClone.querySelectorAll(NOISE_SELECTORS);
    for (const node of Array.from(noiseNodes)) {
      if (node.parentNode) {
        node.parentNode.removeChild(node);
      }
    }

    const rawText = (bodyClone.innerText || bodyClone.textContent || "").replace(/\r\n?/g, "\n");
    const lines = rawText
      .split("\n")
      .map((line) => line.replace(/[ \t]+/g, " ").trim());

    const paragraphs = [];
    let blankRun = 0;
    for (const line of lines) {
      if (!line) {
        blankRun += 1;
        if (blankRun === 1 && paragraphs.length > 0) {
          paragraphs.push("");
        }
      } else {
        blankRun = 0;
        paragraphs.push(line);
      }
    }

    const joined = paragraphs.join("\n").trim();
    return joined.length <= limit ? joined : joined.slice(0, limit);
  }

  function extractArticleFromDocument(doc, ReadabilityCtor, TurndownCtor, maxChars) {
    const pageTitle = (doc && typeof doc.title === "string" ? doc.title : "").trim();
    const limit = typeof maxChars === "number" && maxChars > 0 ? maxChars : FALLBACK_MAX_CHARS;

    if (typeof ReadabilityCtor === "function" && typeof TurndownCtor === "function" && doc) {
      try {
        const clonedDoc = doc.cloneNode(true);
        const reader = new ReadabilityCtor(clonedDoc);
        const article = reader.parse();
        if (article && typeof article.content === "string" && article.content.trim().length > 0) {
          const turndown = createConfiguredTurndownService(TurndownCtor);
          const markdownBody = turndown.turndown(article.content).trim();
          if (markdownBody.length > 0) {
            const excerpt = typeof article.excerpt === "string" ? article.excerpt.trim() : "";
            const fullContent = excerpt ? excerpt + "\n\n---\n\n" + markdownBody : markdownBody;
            return {
              title: typeof article.title === "string" ? article.title.trim() : pageTitle,
              excerpt,
              content: fullContent,
              usedFallback: false,
            };
          }
        }
      } catch (_err) {
        // Readability 解析失败时静默切换纯文本降级管线
      }
    }

    return {
      title: pageTitle,
      excerpt: "",
      content: extractFallbackPlainText(doc, limit),
      usedFallback: true,
    };
  }

  function runPageExtractionInTab() {
    const MAX_FALLBACK = 50000;
    const NOISE = [
      "script", "style", "noscript", "iframe", "nav", "header", "footer", "aside",
      ".sidebar", ".ad", ".ads", ".advertisement", ".comments", "#comments",
      '[role="navigation"]', '[role="banner"]', '[role="contentinfo"]',
    ].join(", ");

    const parsePx = (raw) => {
      if (raw === null || raw === undefined) return null;
      const m = /^(\d+(?:\.\d+)?)(?:px)?$/i.exec(String(raw).trim());
      return m ? Number(m[1]) : null;
    };

    const isTinyImg = (node) => {
      if (!node || node.nodeName !== "IMG") return false;
      const aw = parsePx(node.getAttribute && node.getAttribute("width"));
      const ah = parsePx(node.getAttribute && node.getAttribute("height"));
      if ((aw !== null && aw < 10) || (ah !== null && ah < 10)) return true;
      const st = (node.getAttribute && node.getAttribute("style")) || "";
      const sw = /(?:^|;)\s*width\s*:\s*([^;]+)/i.exec(st);
      const sh = /(?:^|;)\s*height\s*:\s*([^;]+)/i.exec(st);
      const nw = sw ? parsePx(sw[1]) : null;
      const nh = sh ? parsePx(sh[1]) : null;
      return (nw !== null && nw < 10) || (nh !== null && nh < 10);
    };

    const tableToMd = (table) => {
      const rows = Array.from(table.querySelectorAll("tr"));
      const matrix = [];
      for (const r of rows) {
        const cells = Array.from(r.children).filter((el) => el.nodeName === "TH" || el.nodeName === "TD");
        if (cells.length === 0) continue;
        matrix.push(
          cells.map((c) =>
            (c.textContent || "").replace(/\r?\n+/g, " ").replace(/\s+/g, " ").replace(/\|/g, "\\|").trim(),
          ),
        );
      }
      if (matrix.length === 0) return "";
      const cols = Math.max(1, ...matrix.map((r) => r.length));
      const fmt = (r) => {
        const padded = r.slice(0, cols);
        while (padded.length < cols) padded.push("");
        return "| " + padded.join(" | ") + " |";
      };
      const sep = "| " + Array(cols).fill("---").join(" | ") + " |";
      return "\n\n" + [fmt(matrix[0]), sep].concat(matrix.slice(1).map(fmt)).join("\n") + "\n\n";
    };

    const fallback = () => {
      if (!document.body) return "";
      const clone = document.body.cloneNode(true);
      for (const n of Array.from(clone.querySelectorAll(NOISE))) {
        if (n.parentNode) n.parentNode.removeChild(n);
      }
      const raw = (clone.innerText || clone.textContent || "").replace(/\r\n?/g, "\n");
      const out = [];
      let blanks = 0;
      for (const line of raw.split("\n").map((s) => s.replace(/[ \t]+/g, " ").trim())) {
        if (!line) {
          blanks += 1;
          if (blanks === 1 && out.length > 0) out.push("");
        } else {
          blanks = 0;
          out.push(line);
        }
      }
      const joined = out.join("\n").trim();
      return joined.length <= MAX_FALLBACK ? joined : joined.slice(0, MAX_FALLBACK);
    };

    const pageTitle = (document.title || "").trim();
    const pageUrl = window.location ? window.location.href : "";

    if (typeof window.Readability === "function" && typeof window.TurndownService === "function") {
      try {
        const docClone = document.cloneNode(true);
        const article = new window.Readability(docClone).parse();
        if (article && article.content && article.content.trim()) {
          const td = new window.TurndownService({
            headingStyle: "atx",
            codeBlockStyle: "fenced",
            bulletListMarker: "-",
          });
          td.addRule("nikoTrackingPixelFilter", { filter: isTinyImg, replacement: () => "" });
          td.addRule("nikoMarkdownTable", { filter: "table", replacement: (_c, node) => tableToMd(node) });
          const bodyMd = td.turndown(article.content).trim();
          if (bodyMd) {
            const excerpt = typeof article.excerpt === "string" ? article.excerpt.trim() : "";
            return {
              title: typeof article.title === "string" ? article.title.trim() : pageTitle,
              url: pageUrl,
              excerpt,
              content: excerpt ? excerpt + "\n\n---\n\n" + bodyMd : bodyMd,
              usedFallback: false,
            };
          }
        }
      } catch (_err) {
        // 降级回退
      }
    }

    return {
      title: pageTitle,
      url: pageUrl,
      excerpt: "",
      content: fallback(),
      usedFallback: true,
    };
  }

  /**
   * 携带 Bearer Token 探测本地受控剪藏服务：`GET http://127.0.0.1:<port>/clipper/status`。
   */
  async function checkBridgeStatus(fetchFn, config) {
    const token = config && typeof config.token === "string" ? config.token.trim() : "";
    if (!token) {
      return { connected: false, reason: "missing_token", statusCode: 0 };
    }
    const baseUrl = buildBridgeBaseUrl(config.port);
    try {
      const response = await fetchFn(baseUrl + "/clipper/status", {
        method: "GET",
        headers: buildAuthHeaders(token, false),
      });
      if (!response) return { connected: false, reason: "network", statusCode: 0 };
      if (response.status === 401) {
        return { connected: false, reason: "unauthorized", statusCode: response.status };
      }
      if (response.status === 403) {
        return { connected: false, reason: "forbidden_origin", statusCode: response.status };
      }
      if (!response.ok) {
        return { connected: false, reason: "http_error", statusCode: response.status };
      }
      const data = await response.json();
      return {
        connected: Boolean(data && data.ok === true),
        reason: data && data.ok === true ? "ok" : "invalid_response",
        statusCode: response.status,
      };
    } catch (_err) {
      return { connected: false, reason: "network", statusCode: 0 };
    }
  }

  /**
   * 携带 Bearer Token 拉取已登记项目列表：`GET http://127.0.0.1:<port>/clipper/projects`。
   */
  async function fetchProjects(fetchFn, config) {
    const token = config && typeof config.token === "string" ? config.token.trim() : "";
    if (!token) return [];
    const baseUrl = buildBridgeBaseUrl(config.port);
    try {
      const res = await fetchFn(baseUrl + "/clipper/projects", {
        method: "GET",
        headers: buildAuthHeaders(token, false),
      });
      if (res && res.ok) {
        const data = await res.json();
        if (data && data.ok === true && Array.isArray(data.projects)) {
          return data.projects
            .filter((item) => item && typeof item.path === "string" && item.path.trim().length > 0)
            .map((item) => ({
              path: item.path,
              name:
                typeof item.name === "string" && item.name.trim().length > 0
                  ? item.name.trim()
                  : extractProjectName(item.path),
              current: Boolean(item.current),
            }));
        }
      }
    } catch (_err) {
      // 网络失败返回空列表
    }
    return [];
  }

  function utf8ByteLength(text) {
    if (typeof TextEncoder === "function") {
      return new TextEncoder().encode(text).length;
    }
    let bytes = 0;
    for (let i = 0; i < text.length; i += 1) {
      const code = text.charCodeAt(i);
      if (code < 0x80) bytes += 1;
      else if (code < 0x800) bytes += 2;
      else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
        bytes += 4;
        i += 1;
      } else bytes += 3;
    }
    return bytes;
  }

  /**
   * 携带 Bearer Token 投递剪藏内容：`POST http://127.0.0.1:<port>/clipper/clip`。
   */
  async function submitClip(fetchFn, config, payload, locale) {
    const t = I18N[locale === "en" ? "en" : "zh"];
    const token = config && typeof config.token === "string" ? config.token.trim() : "";
    if (!token) {
      return { ok: false, error: t.needToken };
    }
    const serializedBody = JSON.stringify({
      title: payload.title,
      url: payload.url,
      content: payload.content,
      projectPath: payload.projectPath,
    });
    if (utf8ByteLength(serializedBody) > MAX_CLIP_PAYLOAD_BYTES) {
      return { ok: false, error: t.payloadTooLarge };
    }
    const baseUrl = buildBridgeBaseUrl(config.port);
    const response = await fetchFn(baseUrl + "/clipper/clip", {
      method: "POST",
      headers: buildAuthHeaders(token, true),
      body: serializedBody,
    });

    if (!response) {
      return { ok: false, error: t.noResponse };
    }

    let data = null;
    try {
      data = await response.json();
    } catch (_err) {
      return { ok: false, error: t.invalidJson };
    }

    if (response.ok && data && data.ok === true) {
      return {
        ok: true,
        relativePath: typeof data.relativePath === "string" ? data.relativePath : "",
        fileName: typeof data.fileName === "string" ? data.fileName : "",
      };
    }

    return {
      ok: false,
      error:
        (data && typeof data.error === "string" && data.error) ||
        t.httpErrorPrefix + response.status + t.httpErrorSuffix,
    };
  }

  function adjustPreviewMaxHeight(doc) {
    const previewEl = doc.getElementById("contentPreview");
    const shellEl = doc.getElementById("popupShell");
    if (!previewEl) return MIN_PREVIEW_HEIGHT;

    const totalHeight = shellEl && shellEl.clientHeight > 0 ? shellEl.clientHeight : POPUP_FIXED_HEIGHT;
    const reserved = 290;
    const computed = Math.max(MIN_PREVIEW_HEIGHT, Math.min(MAX_PREVIEW_HEIGHT, totalHeight - reserved));
    previewEl.style.maxHeight = computed + "px";
    return computed;
  }

  async function extractActiveTabViaChrome(chromeApi) {
    if (!chromeApi || !chromeApi.tabs || !chromeApi.scripting) {
      return { title: "", url: "", content: "", excerpt: "", usedFallback: true };
    }
    const tabs = await chromeApi.tabs.query({ active: true, currentWindow: true });
    const activeTab = Array.isArray(tabs) ? tabs[0] : null;
    if (!activeTab || typeof activeTab.id !== "number") {
      return { title: "", url: "", content: "", excerpt: "", usedFallback: true };
    }

    const baseTitle = typeof activeTab.title === "string" ? activeTab.title : "";
    const baseUrl = typeof activeTab.url === "string" ? activeTab.url : "";

    try {
      await chromeApi.scripting.executeScript({
        target: { tabId: activeTab.id },
        files: ["Readability.js", "Turndown.js"],
      });
      const results = await chromeApi.scripting.executeScript({
        target: { tabId: activeTab.id },
        func: runPageExtractionInTab,
      });
      const payload = Array.isArray(results) && results[0] ? results[0].result : null;
      if (payload && typeof payload === "object") {
        return {
          tabTitle: baseTitle,
          title: typeof payload.title === "string" ? payload.title : baseTitle,
          url: typeof payload.url === "string" && payload.url ? payload.url : baseUrl,
          excerpt: typeof payload.excerpt === "string" ? payload.excerpt : "",
          content: typeof payload.content === "string" ? payload.content : "",
          usedFallback: Boolean(payload.usedFallback),
        };
      }
    } catch (_err) {
      // 受限页面（如 chrome://）降级为空预览
    }

    return {
      tabTitle: baseTitle,
      title: baseTitle,
      url: baseUrl,
      excerpt: "",
      content: "",
      usedFallback: true,
    };
  }

  function renderProjectOptions(doc, selectEl, projects, emptyLabel) {
    while (selectEl.firstChild) {
      selectEl.removeChild(selectEl.firstChild);
    }

    if (!Array.isArray(projects) || projects.length === 0) {
      const emptyOpt = doc.createElement("option");
      emptyOpt.value = "";
      emptyOpt.textContent = emptyLabel || I18N.zh.noProjects;
      selectEl.appendChild(emptyOpt);
      selectEl.value = "";
      return;
    }

    let selectedPath = projects[0].path;
    for (const proj of projects) {
      const opt = doc.createElement("option");
      opt.value = proj.path;
      opt.textContent = proj.name;
      selectEl.appendChild(opt);
      if (proj.current) {
        selectedPath = proj.path;
      }
    }
    selectEl.value = selectedPath;
  }

  async function initPopup(deps) {
    const options = deps || {};
    const doc = options.document || globalScope.document;
    const fetchFn = options.fetch || globalScope.fetch;
    const chromeApi = options.chrome || globalScope.chrome;
    const clipboardApi =
      options.clipboard ||
      (globalScope && globalScope.navigator && globalScope.navigator.clipboard) ||
      null;
    const storageOverride = options.storage || null;
    const extractFn = options.extractTab || (() => extractActiveTabViaChrome(chromeApi));
    const extensionId = getExtensionId(chromeApi);

    const statusBar = doc.getElementById("statusBar");
    const statusText = doc.getElementById("statusText");
    const pairingToggleBtn = doc.getElementById("pairingToggleBtn");
    const localeToggleBtn = doc.getElementById("localeToggleBtn");
    const pairingPanel = doc.getElementById("pairingPanel");
    const portLabel = doc.getElementById("portLabel");
    const portInput = doc.getElementById("portInput");
    const tokenLabel = doc.getElementById("tokenLabel");
    const tokenInput = doc.getElementById("tokenInput");
    const pairingHint = doc.getElementById("pairingHint");
    const savePairingBtn = doc.getElementById("savePairingBtn");
    const projectLabel = doc.getElementById("projectLabel");
    const projectSelect = doc.getElementById("projectSelect");
    const titleLabel = doc.getElementById("titleLabel");
    const titleInput = doc.getElementById("titleInput");
    const urlLabel = doc.getElementById("urlLabel");
    const urlPreview = doc.getElementById("urlPreview");
    const previewLabel = doc.getElementById("previewLabel");
    const contentPreview = doc.getElementById("contentPreview");
    const extractMeta = doc.getElementById("extractMeta");
    const clipButton = doc.getElementById("clipButton");

    const config = await loadConfig(chromeApi, storageOverride);
    const state = {
      connected: false,
      connectionReason: "missing_token",
      submitting: false,
      submitted: false,
      pairingOpen: !config.token,
      locale: config.locale,
      port: config.port,
      token: config.token,
      extensionId,
      extensionIdCopied: false,
      url: "",
      content: "",
      usedFallback: true,
      projects: [],
    };

    let extensionIdLabel = doc.getElementById("extensionIdLabel");
    let extensionIdInput = doc.getElementById("extensionIdValue");
    let copyExtensionIdBtn = doc.getElementById("copyExtensionIdBtn");
    if (extensionId && pairingPanel && !extensionIdInput) {
      const extField = doc.createElement("div");
      extField.id = "extensionIdField";
      extField.className = "field";
      extensionIdLabel = doc.createElement("label");
      extensionIdLabel.id = "extensionIdLabel";
      extensionIdLabel.setAttribute("for", "extensionIdValue");
      const extRow = doc.createElement("div");
      extRow.className = "pairing-actions";
      extensionIdInput = doc.createElement("input");
      extensionIdInput.id = "extensionIdValue";
      extensionIdInput.type = "text";
      extensionIdInput.readOnly = true;
      extensionIdInput.value = extensionId;
      copyExtensionIdBtn = doc.createElement("button");
      copyExtensionIdBtn.id = "copyExtensionIdBtn";
      copyExtensionIdBtn.type = "button";
      copyExtensionIdBtn.className = "mini-btn";
      extRow.appendChild(extensionIdInput);
      extRow.appendChild(copyExtensionIdBtn);
      extField.appendChild(extensionIdLabel);
      extField.appendChild(extRow);
      if (pairingHint && pairingHint.parentNode === pairingPanel) {
        pairingPanel.insertBefore(extField, pairingHint);
      } else {
        pairingPanel.appendChild(extField);
      }
    } else if (extensionIdInput && extensionId) {
      extensionIdInput.value = extensionId;
    }

    const t = () => I18N[state.locale === "en" ? "en" : "zh"];

    const setStatus = (status, message) => {
      if (statusBar) statusBar.setAttribute("data-status", status);
      if (statusText) statusText.textContent = message;
    };

    const setPairingVisible = (visible) => {
      state.pairingOpen = visible;
      if (pairingPanel) pairingPanel.hidden = !visible;
      if (pairingToggleBtn) {
        pairingToggleBtn.setAttribute("aria-expanded", visible ? "true" : "false");
        pairingToggleBtn.textContent = visible ? t().hidePairing : t().pairingSettings;
      }
    };

    const updateExtractMetaText = () => {
      if (!extractMeta) return;
      const modeLabel = state.usedFallback ? t().modeFallback : t().modeReadability;
      extractMeta.textContent = modeLabel + " · " + state.content.length + " " + t().charsUnit;
    };

    const applyLocaleTexts = () => {
      const dict = t();
      if (doc.documentElement) {
        doc.documentElement.lang = state.locale === "en" ? "en" : "zh-CN";
      }
      if (pairingToggleBtn) {
        pairingToggleBtn.textContent = state.pairingOpen ? dict.hidePairing : dict.pairingSettings;
      }
      if (localeToggleBtn) {
        localeToggleBtn.textContent = dict.localeToggle;
        localeToggleBtn.setAttribute("aria-label", dict.localeToggleAria);
      }
      if (portLabel) portLabel.textContent = dict.portLabel;
      if (tokenLabel) tokenLabel.textContent = dict.tokenLabel;
      if (tokenInput) tokenInput.placeholder = dict.tokenPlaceholder;
      if (extensionIdLabel) extensionIdLabel.textContent = dict.extensionIdLabel;
      if (copyExtensionIdBtn) {
        copyExtensionIdBtn.textContent = state.extensionIdCopied
          ? dict.copiedExtensionId
          : dict.copyExtensionId;
      }
      if (pairingHint) pairingHint.textContent = dict.pairingHint;
      if (savePairingBtn) savePairingBtn.textContent = dict.saveAndTest;
      if (projectLabel) projectLabel.textContent = dict.projectLabel;
      if (projectSelect) {
        projectSelect.setAttribute("aria-label", dict.projectLabel);
        if (state.projects.length === 0) {
          renderProjectOptions(doc, projectSelect, [], dict.noProjects);
        }
      }
      if (titleLabel) titleLabel.textContent = dict.titleLabel;
      if (titleInput) titleInput.placeholder = dict.titlePlaceholder;
      if (urlLabel) urlLabel.textContent = dict.urlLabel;
      if (previewLabel) previewLabel.textContent = dict.previewLabel;
      if (contentPreview) contentPreview.placeholder = dict.previewPlaceholder;
      updateExtractMetaText();
      if (clipButton) {
        if (state.submitted) {
          clipButton.textContent = dict.submitDone;
        } else if (state.connected) {
          clipButton.textContent = dict.submitBtn;
        } else {
          clipButton.textContent = dict.submitDisconnected;
        }
      }
    };

    const refreshConnection = async () => {
      const dict = t();
      if (!state.token) {
        state.connected = false;
        state.connectionReason = "missing_token";
        state.projects = [];
        if (projectSelect) renderProjectOptions(doc, projectSelect, [], dict.noProjects);
        setStatus("disconnected", dict.needPairing);
        setPairingVisible(true);
        if (clipButton) {
          clipButton.disabled = true;
          clipButton.textContent = dict.submitDisconnected;
        }
        return false;
      }

      setStatus("sending", dict.checking);
      const probe = await checkBridgeStatus(fetchFn, { port: state.port, token: state.token });
      state.connected = probe.connected;
      state.connectionReason = probe.reason;

      if (probe.connected) {
        const projects = await fetchProjects(fetchFn, { port: state.port, token: state.token });
        state.projects = projects;
        if (projectSelect) renderProjectOptions(doc, projectSelect, projects, dict.noProjects);
        setStatus("connected", dict.connected + state.port + dict.connectedEnd);
        setPairingVisible(false);
        if (clipButton) {
          clipButton.disabled = state.submitted;
          clipButton.textContent = state.submitted ? dict.submitDone : dict.submitBtn;
        }
        return true;
      }

      state.projects = [];
      if (projectSelect) renderProjectOptions(doc, projectSelect, [], dict.noProjects);
      if (probe.reason === "unauthorized") {
        setStatus("error", dict.authFailed);
        setPairingVisible(true);
      } else if (probe.reason === "forbidden_origin") {
        setStatus("error", dict.originForbidden);
        setPairingVisible(true);
      } else {
        setStatus("disconnected", dict.disconnected);
      }
      if (clipButton) {
        clipButton.disabled = true;
        clipButton.textContent = dict.submitDisconnected;
      }
      return false;
    };

    if (portInput) portInput.value = String(state.port);
    if (tokenInput) tokenInput.value = state.token;
    setPairingVisible(state.pairingOpen);
    applyLocaleTexts();
    adjustPreviewMaxHeight(doc);

    const [, extracted] = await Promise.all([
      refreshConnection(),
      Promise.resolve().then(() => extractFn()).catch(() => ({
        tabTitle: "",
        title: "",
        url: "",
        excerpt: "",
        content: "",
        usedFallback: true,
      })),
    ]);

    state.url = (extracted && extracted.url) || "";
    state.content = (extracted && extracted.content) || "";
    state.usedFallback = Boolean(!extracted || extracted.usedFallback);

    const tabTitle = (extracted && extracted.tabTitle) || "";
    const extractedTitle = (extracted && extracted.title) || "";
    const effectiveTitle =
      extractedTitle.trim().length > 5 ? extractedTitle.trim() : (tabTitle || extractedTitle).trim();

    if (titleInput) titleInput.value = effectiveTitle;
    if (urlPreview) {
      urlPreview.textContent = state.url || "-";
      urlPreview.title = state.url || "";
    }
    if (contentPreview) contentPreview.value = state.content;
    updateExtractMetaText();

    const handleSavePairing = async () => {
      const dict = t();
      const parsedPort = normalizePort(portInput ? portInput.value : state.port);
      if (!parsedPort) {
        setStatus("error", dict.invalidPort);
        return false;
      }
      const nextToken = tokenInput ? tokenInput.value.trim() : "";
      if (!nextToken) {
        setStatus("error", dict.needToken);
        return false;
      }
      state.port = parsedPort;
      state.token = nextToken;
      await saveConfig(
        { port: state.port, token: state.token, locale: state.locale },
        chromeApi,
        storageOverride,
      );
      return refreshConnection();
    };

    const handleToggleLocale = async () => {
      state.locale = state.locale === "zh" ? "en" : "zh";
      await saveConfig(
        { port: state.port, token: state.token, locale: state.locale },
        chromeApi,
        storageOverride,
      );
      applyLocaleTexts();
      const dict = t();
      if (state.connected) {
        setStatus("connected", dict.connected + state.port + dict.connectedEnd);
      } else if (state.connectionReason === "missing_token") {
        setStatus("disconnected", dict.needPairing);
      } else if (state.connectionReason === "unauthorized") {
        setStatus("error", dict.authFailed);
      } else if (state.connectionReason === "forbidden_origin") {
        setStatus("error", dict.originForbidden);
      } else {
        setStatus("disconnected", dict.disconnected);
      }
    };

    const handleCopyExtensionId = async () => {
      if (!state.extensionId || !clipboardApi || typeof clipboardApi.writeText !== "function") {
        return false;
      }
      try {
        await clipboardApi.writeText(state.extensionId);
        state.extensionIdCopied = true;
        if (copyExtensionIdBtn) {
          copyExtensionIdBtn.textContent = t().copiedExtensionId;
        }
        return true;
      } catch (_err) {
        return false;
      }
    };

    const handleClipSubmit = async () => {
      const dict = t();
      if (state.submitting || state.submitted || !state.connected) return;
      const projectPath = projectSelect ? projectSelect.value.trim() : "";
      if (!projectPath) {
        setStatus("error", dict.selectProjectFirst);
        return;
      }

      state.submitting = true;
      if (clipButton) clipButton.disabled = true;
      setStatus("sending", dict.sending);

      try {
        const result = await submitClip(
          fetchFn,
          { port: state.port, token: state.token },
          {
            title: titleInput ? titleInput.value.trim() : effectiveTitle,
            url: state.url,
            content: contentPreview ? contentPreview.value : state.content,
            projectPath,
          },
          state.locale,
        );

        if (result.ok) {
          state.submitted = true;
          state.submitting = false;
          const okMsg = result.relativePath
            ? dict.clipSuccessPrefix + result.relativePath
            : dict.clipSuccessFallback;
          setStatus("success", okMsg);
          if (clipButton) {
            clipButton.disabled = true;
            clipButton.textContent = dict.submitDone;
          }
        } else {
          state.submitting = false;
          setStatus("error", dict.clipFailedPrefix + (result.error || dict.unknownError));
          if (clipButton) clipButton.disabled = false;
        }
      } catch (err) {
        state.submitting = false;
        const msg = err instanceof Error ? err.message : String(err);
        setStatus("error", dict.clipFailedPrefix + msg);
        if (clipButton) clipButton.disabled = false;
      }
    };

    if (pairingToggleBtn) {
      pairingToggleBtn.addEventListener("click", () => {
        setPairingVisible(!state.pairingOpen);
      });
    }
    if (savePairingBtn) {
      savePairingBtn.addEventListener("click", () => {
        void handleSavePairing();
      });
    }
    if (localeToggleBtn) {
      localeToggleBtn.addEventListener("click", () => {
        void handleToggleLocale();
      });
    }
    if (copyExtensionIdBtn) {
      copyExtensionIdBtn.addEventListener("click", () => {
        void handleCopyExtensionId();
      });
    }
    if (clipButton) {
      clipButton.addEventListener("click", () => {
        void handleClipSubmit();
      });
    }

    return {
      state,
      submit: handleClipSubmit,
      savePairing: handleSavePairing,
      toggleLocale: handleToggleLocale,
      copyExtensionId: handleCopyExtensionId,
      refreshConnection,
    };
  }

  const exportedApi = {
    DEFAULT_BRIDGE_PORT,
    MIN_BRIDGE_PORT,
    MAX_BRIDGE_PORT,
    MAX_CLIP_PAYLOAD_BYTES,
    STORAGE_KEY_CONFIG,
    FALLBACK_MAX_CHARS,
    MIN_PREVIEW_HEIGHT,
    MAX_PREVIEW_HEIGHT,
    I18N,
    resolveLocale,
    normalizePort,
    buildBridgeBaseUrl,
    buildAuthHeaders,
    getExtensionId,
    loadConfig,
    saveConfig,
    extractProjectName,
    isTrackingPixelImage,
    convertHtmlTableToMarkdown,
    createConfiguredTurndownService,
    extractFallbackPlainText,
    extractArticleFromDocument,
    runPageExtractionInTab,
    checkBridgeStatus,
    fetchProjects,
    submitClip,
    adjustPreviewMaxHeight,
    renderProjectOptions,
    initPopup,
  };

  if (typeof module !== "undefined" && module.exports) {
    module.exports = exportedApi;
  } else {
    globalScope.NikoBuddyClipper = exportedApi;
    if (globalScope.document && globalScope.document.addEventListener) {
      globalScope.document.addEventListener("DOMContentLoaded", () => {
        void initPopup();
      });
    }
  }
})(typeof globalThis !== "undefined" ? globalThis : window);
