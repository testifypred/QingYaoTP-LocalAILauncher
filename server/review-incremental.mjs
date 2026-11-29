/**
 * 增量审查（保存即审，v1.13.2）——零依赖纯逻辑
 *
 * 思路：记住「上次审查时的文件内容」，保存后只审「变了的那几段」（带上下文），
 * 行号一律用**全文行号**，这样结果能直接回落到编辑器里。
 *
 * 没有用完整 Myers diff：对「审改动」这个用途，先裁公共前缀/后缀找出变更区域、
 * 再按 maxLines 切块，足够且确定（中间未改的行可能落在区域内，属已知取舍）。
 */
import crypto from "node:crypto";

export function hashText(text) {
  return crypto.createHash("sha256").update(String(text ?? ""), "utf8").digest("hex").slice(0, 16);
}

export function splitLines(text) {
  return String(text ?? "").split(/\r?\n/);
}

/** 变更段：from/to 是**新文件**的 1 起始行号（闭区间；delete 时 to=from-1 表示插入点） */
export function computeHunks(oldText, newText, opts = {}) {
  const context = Math.max(0, Number(opts.context) || 3);
  const maxLines = Math.max(20, Number(opts.maxLines) || 400);
  const a = splitLines(oldText);
  const b = splitLines(newText);
  if (hashText(oldText) === hashText(newText)) return [];

  let p = 0;
  const minLen = Math.min(a.length, b.length);
  while (p < minLen && a[p] === b[p]) p += 1;
  let s = 0;
  while (s < minLen - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s += 1;

  const oldStart = p, oldEnd = a.length - s;      // [oldStart, oldEnd)
  const newStart = p, newEnd = b.length - s;      // [newStart, newEnd)
  const oldCount = oldEnd - oldStart;
  const newCount = newEnd - newStart;
  const type = oldCount === 0 ? "add" : newCount === 0 ? "delete" : "modify";

  const from = newStart + 1;                       // 1 起始
  const to = newCount > 0 ? newEnd : newStart;      // 闭区间；纯删除时 to = from - 1
  const totalNew = Math.max(0, newCount);
  const chunks = [];
  if (totalNew > maxLines) {
    for (let at = 0; at < totalNew; at += maxLines) {
      const cFrom = from + at;
      const cTo = Math.min(to, from + at + maxLines - 1);
      chunks.push({ from: cFrom, to: cTo, oldFrom: oldStart + 1 + at, oldTo: Math.min(oldEnd, oldStart + at + maxLines), added: cTo - cFrom + 1, removed: 0, type, context });
    }
    // 删除占位：把 removed 记到第一块
    if (oldCount > 0) chunks[0].removed = oldCount;
    return chunks;
  }
  return [{ from, to, oldFrom: oldStart + 1, oldTo: oldEnd, added: totalNew, removed: Math.max(0, oldCount), type, context }];
}

/** 取一个变更段的「行号 + 代码」片段（附前后 context 行），changed 标记该行在变更区内 */
export function hunkExcerpt(codeLines, hunk, context = 3) {
  const rows = Array.isArray(codeLines) ? codeLines : splitLines(codeLines);
  const n = rows.length;
  const from = Math.max(1, Number(hunk.from) || 1);
  const toRaw = Number(hunk.to) || 0;
  const to = Math.max(from - 1, Math.min(n, toRaw || from));
  const ctx = Math.max(0, Number(context) || 0);
  const begin = Math.max(1, from - ctx);
  const end = Math.min(n, Math.max(to, from - 1) + ctx);
  const lines = [];
  for (let l = begin; l <= end; l += 1) {
    const changed = to >= from && l >= from && l <= to;
    lines.push({ n: l, text: String(rows[l - 1] ?? ""), changed });
  }
  return { from: begin, to: end, lines };
}

/** 汇总一句话：「3 处变更（+12 / −4）」 */
export function summarizeHunks(hunks) {
  const list = Array.isArray(hunks) ? hunks : [];
  if (!list.length) return "没有变更";
  let added = 0, removed = 0;
  for (const h of list) { added += Math.max(0, Number(h.added) || 0); removed += Math.max(0, Number(h.removed) || 0); }
  return list.length + " 处变更（+" + added + " / −" + removed + "）";
}

export const INCREMENTAL_SYSTEM = [
  "你是严格的代码审查员。这次只审查「相对上次审查有改动」的代码段，不要重复审查没改的部分。",
  "输入里会给【全文行数】和若干个变更段，每行格式是「行号 | 代码」，变更行会用 >> 标出。",
  "只输出一个 JSON 对象，不要解释：",
  '{"summary":"一句话结论","issues":[{"line":12,"endLine":12,"severity":"error","title":"短标题","detail":"为什么是问题","fix":"具体怎么改"}]}',
  "line/endLine 必须是**全文行号**（1 起），且只能落在变更段范围内；severity 只能是 error / warn / info；没有问题就是 issues: []。",
].join("\n");

/** 拼增量审查的 prompt（行号全文口径；只给变更段 + 上下文） */
export function buildIncrementalPrompt({ file, lang, intent, codeLines, hunks, context = 3 } = {}) {
  const rows = Array.isArray(codeLines) ? codeLines : splitLines(codeLines);
  const list = Array.isArray(hunks) ? hunks : [];
  const parts = [];
  parts.push("【用户意图】" + (String(intent ?? "").trim() || "（未提供，按改动本身判断）"));
  parts.push("【文件】" + (String(file ?? "").trim() || "未命名"));
  parts.push("【语言】" + (String(lang ?? "").trim() || "未知"));
  parts.push("【全文行数】" + rows.length);
  parts.push("【变更】" + summarizeHunks(list));
  list.forEach((h, i) => {
    const ex = hunkExcerpt(rows, h, context);
    parts.push("");
    parts.push("=== 变更 " + (i + 1) + "：第 " + h.from + (h.to >= h.from ? "–" + h.to : "") + " 行（新增 " + Math.max(0, h.added || 0) + " / 删除 " + Math.max(0, h.removed || 0) + "）===");
    for (const ln of ex.lines) {
      parts.push((ln.changed ? ">> " : "   ") + String(ln.n).padStart(5, " ") + " | " + ln.text);
    }
  });
  parts.push("");
  parts.push("只审上面标 >> 的变更行（可参考上下几行），输出 JSON。");
  return parts.join("\n");
}

/** 把模型给的问题行号夹到全文范围内（超出/空行由上游 snapIssuesToCodeLines 再吸） */
export function clampIncrementalIssues(issues, lineCount) {
  const max = Math.max(1, Number(lineCount) || 1);
  return (Array.isArray(issues) ? issues : [])
    .map((it) => {
      const line = Math.min(max, Math.max(1, Number(it && it.line) || 1));
      const endLine = Math.min(max, Math.max(line, Number(it && it.endLine) || line));
      return { ...it, line, endLine };
    })
    .filter((it) => !!it);
}
