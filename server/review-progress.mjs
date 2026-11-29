/**
 * 审查进度解析（v1.13.3 抽成模块，供单文件 / 多文件共用；零依赖）
 *
 * 输入是第一阶段「审查思路」的流式文本（每行以 - 开头），输出结构化坐标：
 *   - 读至第 N 行          → { line: N, endLine: N, note: "" }
 *   - 第 N 行：判断依据     → { line: N, endLine: N|M, note: "判断依据" }
 * 坐标 1 起，夹在 [1, lineCount]。
 */
export function parseProgressRow(row, lineCount) {
  const t = String(row ?? "").trim();
  if (!t.startsWith("-")) return null;
  const max = Math.max(1, Number(lineCount) || 1);
  const mRead = /^-\s*读至第\s*(\d+)\s*行/.exec(t);
  if (mRead) {
    const n = Math.min(Math.max(1, Number(mRead[1]) || 1), max);
    return { line: n, endLine: n, note: "" };
  }
  const mIssue = /^-\s*第\s*(\d+)\s*(?:[~～–—\-]\s*(\d+))?\s*行\s*[:：]?\s*(.*)$/.exec(t);
  if (mIssue) {
    const from = Math.min(Math.max(1, Number(mIssue[1]) || 1), max);
    const to = Math.min(Math.max(from, Number(mIssue[2]) || from), max);
    return { line: from, endLine: to, note: mIssue[3] || "" };
  }
  return null;
}

/**
 * 流式解析器：按行缓冲（模型输出按 2 字一个 chunk，行可能被切开），只发新坐标。
 * emit({line,endLine,note,lineCount,path})
 */
export function createProgressParser({ lineCount = 1, path: filePath = "", emit } = {}) {
  const max = Math.max(1, Number(lineCount) || 1);
  const push = typeof emit === "function" ? emit : () => {};
  let buf = "";
  let last = "";
  const send = (hit) => {
    if (!hit) return;
    const key = String(hit.line) + ":" + String(hit.endLine);
    if (key === last) return;
    last = key;
    try {
      push({ line: hit.line, endLine: hit.endLine, note: String(hit.note ?? "").slice(0, 160), lineCount: max, path: filePath });
    } catch {}
  };
  const scanLine = (row) => send(parseProgressRow(row, max));
  return {
    feed(text) {
      buf += String(text ?? "");
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const row = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        scanLine(row);
      }
    },
    finish() {
      if (buf.trim()) scanLine(buf);
      buf = "";
    },
    get buffer() { return buf; },
  };
}
