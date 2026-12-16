// SPDX-License-Identifier: MIT
// Niko Buddy Web Clipper popup controller (backported from Clean-Room per ADR-005 DEC-R4)

"use strict";

(function initNikoBuddyClipperModule(globalScope) {
  const BRIDGE_BASE_URL = "http://127.0.0.1:19827";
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

  /**
   * 跨平台截取项目路径末尾目录名（兼容 Windows 反斜杠与 POSIX 正斜杠）。
   */
  function extractProjectName(projectPath) {
    if (typeof projectPath !== "string") return "";
    const trimmed = projectPath.trim().replace(/[\\/]+$/, "");
    if (!trimmed) return "";
    const segments = trimmed.split(/[\\/]/).filter(Boolean);
    return segments.length > 0 ? segments[segments.length - 1] : trimmed;
  }

  /**
   * 检测 <img> 元素是否为微小跟踪像素（显式 width < 10 或 height < 10）。
   */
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
    if ((styleW !== null && styleW < 10) || (styleH !== null && styleH < 10)) {
      return true;
    }

    return false;
  }

  /**
   * 将 HTML <table> 节点转换为 GitHub 风格 Markdown 管道表，首行后插入 `| --- | ...`。
   */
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

    const colCount = Math.max(
      1,
      ...matrix.map((row) => row.length),
    );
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

  /**
   * 创建带 ATX 标题、围栏代码块、短横线列表、表格规则与微小像素过滤规则的 Turndown 实例。
   */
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

  /**
   * 纯文本降级提取：在克隆 body 副本上移除噪声节点，按行清理并截断至 maxChars。
   */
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
    if (joined.length <= limit) return joined;
    return joined.slice(0, limit);
  }

  /**
   * 非破坏性主提取管线：优先克隆 document 执行 Readability + Turndown，失败自动回退纯文本。
   */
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

  /**
   * 注入至活动标签页隔离世界执行的自包含提取函数（零外部闭包依赖）。
   */
  function runPageExtractionInTab() {
    const MAX_FALLBACK = 50000;
    const NOISE = [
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
        const cells = Array.from(r.children).filter(
          (el) => el.nodeName === "TH" || el.nodeName === "TD",
        );
        if (cells.length === 0) continue;
        matrix.push(
          cells.map((c) =>
            (c.textContent || "")
              .replace(/\r?\n+/g, " ")
              .replace(/\s+/g, " ")
              .replace(/\|/g, "\\|")
              .trim(),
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
          td.addRule("nikoTrackingPixelFilter", {
            filter: isTinyImg,
            replacement: () => "",
          });
          td.addRule("nikoMarkdownTable", {
            filter: "table",
            replacement: (_c, node) => tableToMd(node),
          });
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
   * 仅向本地回环桥接端口发起健康检查：`GET http://127.0.0.1:19827/status`。
   */
  async function checkBridgeStatus(fetchFn) {
    try {
      const response = await fetchFn(BRIDGE_BASE_URL + "/status", { method: "GET" });
      if (!response || !response.ok) return false;
      const data = await response.json();
      return Boolean(data && data.ok === true);
    } catch (_err) {
      return false;
    }
  }

  /**
   * 拉取可用项目列表：优先 `GET /projects`，不可用或为空时回退 `GET /project`。
   */
  async function fetchProjectsWithFallback(fetchFn) {
    try {
      const res = await fetchFn(BRIDGE_BASE_URL + "/projects", { method: "GET" });
      if (res && res.ok) {
        const data = await res.json();
        if (data && data.ok === true && Array.isArray(data.projects) && data.projects.length > 0) {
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
      // 自动回退至单项目端点
    }

    try {
      const res = await fetchFn(BRIDGE_BASE_URL + "/project", { method: "GET" });
      if (res && res.ok) {
        const data = await res.json();
        if (data && data.ok === true && typeof data.path === "string" && data.path.trim().length > 0) {
          return [
            {
              path: data.path,
              name: extractProjectName(data.path) || data.path,
              current: true,
            },
          ];
        }
      }
    } catch (_err) {
      // 忽略异常返回空项目列表
    }

    return [];
  }

  /**
   * 投递剪藏内容至本地桌面端：`POST http://127.0.0.1:19827/clip`。
   */
  async function submitClip(fetchFn, payload) {
    const response = await fetchFn(BRIDGE_BASE_URL + "/clip", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: payload.title,
        url: payload.url,
        content: payload.content,
        projectPath: payload.projectPath,
      }),
    });

    if (!response) {
      return { ok: false, error: "无响应" };
    }

    let data = null;
    try {
      data = await response.json();
    } catch (_err) {
      return { ok: false, error: "服务响应非合法 JSON" };
    }

    if (response.ok && data && data.ok === true) {
      return { ok: true };
    }

    return {
      ok: false,
      error: (data && typeof data.error === "string" && data.error) || "投递失败（HTTP " + response.status + "）",
    };
  }

  /**
   * 动态计算并夹紧 `#contentPreview` 最大高度在 [100px, 300px]，避免挤压页脚按钮。
   */
  function adjustPreviewMaxHeight(doc) {
    const previewEl = doc.getElementById("contentPreview");
    const shellEl = doc.getElementById("popupShell");
    if (!previewEl) return MIN_PREVIEW_HEIGHT;

    const totalHeight =
      (shellEl && shellEl.clientHeight > 0 ? shellEl.clientHeight : POPUP_FIXED_HEIGHT);
    const reserved = 290;
    const computed = Math.max(
      MIN_PREVIEW_HEIGHT,
      Math.min(MAX_PREVIEW_HEIGHT, totalHeight - reserved),
    );
    previewEl.style.maxHeight = computed + "px";
    return computed;
  }

  /**
   * 通过 chrome.scripting.executeScript 向当前活动标签页按需注入提取库并抓取正文。
   */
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
      // 某些受限页面（如 chrome://）无法注入脚本，降级为空预览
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

  /**
   * 安全填充项目下拉框（全量采用 createElement + textContent，严禁 innerHTML）。
   */
  function renderProjectOptions(doc, selectEl, projects) {
    while (selectEl.firstChild) {
      selectEl.removeChild(selectEl.firstChild);
    }

    if (!Array.isArray(projects) || projects.length === 0) {
      const emptyOpt = doc.createElement("option");
      emptyOpt.value = "";
      emptyOpt.textContent = "无可用项目";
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

  /**
   * 初始化弹窗控制器（支持真实扩展环境及测试注入依赖）。
   */
  async function initPopup(deps) {
    const options = deps || {};
    const doc = options.document || globalScope.document;
    const fetchFn = options.fetch || globalScope.fetch;
    const chromeApi = options.chrome || globalScope.chrome;
    const extractFn =
      options.extractTab || (() => extractActiveTabViaChrome(chromeApi));

    const statusBar = doc.getElementById("statusBar");
    const statusText = doc.getElementById("statusText");
    const projectSelect = doc.getElementById("projectSelect");
    const titleInput = doc.getElementById("titleInput");
    const urlPreview = doc.getElementById("urlPreview");
    const contentPreview = doc.getElementById("contentPreview");
    const extractMeta = doc.getElementById("extractMeta");
    const clipButton = doc.getElementById("clipButton");

    const state = {
      connected: false,
      submitting: false,
      submitted: false,
      url: "",
      content: "",
    };

    const setStatus = (status, message) => {
      if (statusBar) statusBar.setAttribute("data-status", status);
      if (statusText) statusText.textContent = message;
    };

    adjustPreviewMaxHeight(doc);

    // 无论桌面桥接是否在线，均并行执行连通性探测与页面正文提取
    const [connected, extracted] = await Promise.all([
      checkBridgeStatus(fetchFn),
      Promise.resolve().then(() => extractFn()).catch(() => ({
        tabTitle: "",
        title: "",
        url: "",
        excerpt: "",
        content: "",
        usedFallback: true,
      })),
    ]);

    state.connected = connected;
    state.url = (extracted && extracted.url) || "";
    state.content = (extracted && extracted.content) || "";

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
    if (extractMeta) {
      const modeLabel = extracted && extracted.usedFallback ? "纯文本降级" : "Readability + Markdown";
      extractMeta.textContent = modeLabel + " · " + state.content.length + " 字符";
    }

    if (connected) {
      const projects = await fetchProjectsWithFallback(fetchFn);
      if (projectSelect) renderProjectOptions(doc, projectSelect, projects);
      setStatus("connected", "已连接本地 Niko Buddy 服务");
      if (clipButton) {
        clipButton.disabled = false;
        clipButton.textContent = "投递到 Niko Buddy";
      }
    } else {
      if (projectSelect) renderProjectOptions(doc, projectSelect, []);
      setStatus("disconnected", "未连接到 Niko Buddy 桌面端（仅本地预览，不可保存）");
      if (clipButton) {
        clipButton.disabled = true;
        clipButton.textContent = "桌面端未连接（不可保存）";
      }
    }

    const handleClipSubmit = async () => {
      if (state.submitting || state.submitted || !state.connected) return;
      const projectPath = projectSelect ? projectSelect.value.trim() : "";
      if (!projectPath) {
        setStatus("error", "请先选择一个目标项目");
        return;
      }

      state.submitting = true;
      if (clipButton) clipButton.disabled = true;
      setStatus("sending", "正在投递剪藏内容…");

      try {
        const result = await submitClip(fetchFn, {
          title: titleInput ? titleInput.value.trim() : effectiveTitle,
          url: state.url,
          content: contentPreview ? contentPreview.value : state.content,
          projectPath,
        });

        if (result.ok) {
          state.submitted = true;
          state.submitting = false;
          setStatus("success", "已成功投递至 Niko Buddy 项目");
          if (clipButton) {
            clipButton.disabled = true;
            clipButton.textContent = "已投递";
          }
        } else {
          state.submitting = false;
          setStatus("error", "投递失败：" + (result.error || "未知错误"));
          if (clipButton) clipButton.disabled = false;
        }
      } catch (err) {
        state.submitting = false;
        const msg = err instanceof Error ? err.message : String(err);
        setStatus("error", "投递失败：" + msg);
        if (clipButton) clipButton.disabled = false;
      }
    };

    if (clipButton) {
      clipButton.addEventListener("click", () => {
        void handleClipSubmit();
      });
    }

    return {
      state,
      submit: handleClipSubmit,
    };
  }

  const exportedApi = {
    BRIDGE_BASE_URL,
    FALLBACK_MAX_CHARS,
    MIN_PREVIEW_HEIGHT,
    MAX_PREVIEW_HEIGHT,
    extractProjectName,
    isTrackingPixelImage,
    convertHtmlTableToMarkdown,
    createConfiguredTurndownService,
    extractFallbackPlainText,
    extractArticleFromDocument,
    runPageExtractionInTab,
    checkBridgeStatus,
    fetchProjectsWithFallback,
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
