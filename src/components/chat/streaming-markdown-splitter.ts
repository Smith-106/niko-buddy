interface StreamingMarkdownScanState {
  fenceChar: string
  fenceLen: number
  inHtmlComment: boolean
  inMath: boolean
  latexDepth: number
  thinkDepth: number
}

function scanStreamingMarkdownLine(
  line: string,
  st: StreamingMarkdownScanState,
  thinkRe: RegExp,
): void {
  for (let i = 0, l = line.length; i < l; ) {
    if (st.thinkDepth > 0) {
      thinkRe.lastIndex = i
      const hit = thinkRe.exec(line)
      if (!hit) break
      st.thinkDepth = hit[1] ? Math.max(0, st.thinkDepth - 1) : st.thinkDepth + 1
      i = hit.index + hit[0].length
      continue
    }
    if (st.inHtmlComment) {
      const closeIdx = line.indexOf("-->", i)
      if (closeIdx === -1) break
      st.inHtmlComment = false
      i = closeIdx + 3
      continue
    }
    const ch = line[i]
    if (ch === "\\" && i + 1 < l) {
      const env = /^\\(begin|end)\{[^}]+\}/.exec(line.slice(i))
      if (env) {
        st.latexDepth = env[1] === "begin" ? st.latexDepth + 1 : Math.max(0, st.latexDepth - 1)
        i += env[0].length
      } else {
        i += 2
      }
      continue
    }
    if (!st.inMath && ch === "`") {
      let k = 1
      while (line[i + k] === "`") k++
      const closeTicks = line.indexOf("`".repeat(k), i + k)
      i = closeTicks === -1 ? i + k : closeTicks + k
      continue
    }
    if (ch === "<") {
      if (!st.inMath && line.startsWith("<!--", i)) {
        if (line.startsWith("<!-->", i)) {
          i += 5
          continue
        }
        if (line.startsWith("<!--->", i)) {
          i += 6
          continue
        }
        st.inHtmlComment = true
        i += 4
        continue
      }
      const th = /^<(\/?)think(?:ing)?>/i.exec(line.slice(i))
      if (th) {
        st.thinkDepth = th[1] ? Math.max(0, st.thinkDepth - 1) : st.thinkDepth + 1
        i += th[0].length
        continue
      }
    }
    if (ch === "$" && line[i + 1] === "$") {
      st.inMath = !st.inMath
      i += 2
      continue
    }
    i += 1
  }
}

export function splitStreamingMarkdown(text: string): { stablePrefix: string; activeTail: string } {
  if (!text.includes("\n")) return { stablePrefix: "", activeTail: text }
  const st: StreamingMarkdownScanState = {
    fenceChar: "",
    fenceLen: 0,
    inHtmlComment: false,
    inMath: false,
    latexDepth: 0,
    thinkDepth: 0,
  }
  let contentEnd = -1
  let splitPrefixEnd = -1
  let splitTailStart = 0
  const thinkRe = /<(\/?)think(?:ing)?>/gi
  for (let pos = 0, len = text.length; pos < len; ) {
    const nl = text.indexOf("\n", pos)
    const lineEnd = nl === -1 ? len : nl
    const nextPos = nl === -1 ? len : nl + 1
    const trimmedEnd = lineEnd > pos && text[lineEnd - 1] === "\r" ? lineEnd - 1 : lineEnd
    const line = text.slice(pos, trimmedEnd)
    pos = nextPos
    if (!line.trim()) {
      const isBalanced =
        !st.fenceChar && !st.inHtmlComment && !st.inMath && st.latexDepth === 0 && st.thinkDepth === 0
      if (nl !== -1 && contentEnd >= 0 && isBalanced) {
        splitPrefixEnd = contentEnd
        splitTailStart = nextPos
      }
      continue
    }
    contentEnd = trimmedEnd
    if (st.fenceChar) {
      const close = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/.exec(line)
      if (close && close[1][0] === st.fenceChar && close[1].length >= st.fenceLen) {
        st.fenceChar = ""
        st.fenceLen = 0
      }
      continue
    }
    if (st.thinkDepth === 0 && !st.inHtmlComment && !st.inMath) {
      const open = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/.exec(line)
      if (open && !(open[1][0] === "`" && open[2].includes("`"))) {
        st.fenceChar = open[1][0]
        st.fenceLen = open[1].length
        continue
      }
    }
    scanStreamingMarkdownLine(line, st, thinkRe)
  }
  return splitPrefixEnd < 0
    ? { stablePrefix: "", activeTail: text }
    : { stablePrefix: text.slice(0, splitPrefixEnd), activeTail: text.slice(splitTailStart) }
}
