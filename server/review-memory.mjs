/**
 * 审查记忆 / 误报抑制（v1.13.1，零依赖纯逻辑 + 文件存储）
 *
 * 目标：同一处问题被用户标过「误报 / 已修」后，下次审查不再重复报。
 * 指纹 = 文件名 + 归一化标题 + 该行代码归一化片段（sha256 前 16 hex），
 * 所以「代码改了」「标题变了」「换文件了」都会自然失效，不会误抑制。
 *
 * 存储：<程序目录>\data\review-memory.json（可用 LOCALAI_REVIEW_MEMORY 覆盖路径，探针用临时目录）
 *   { "version": 1, "entries": { "<fp>": { "file", "title", "line", "action", "at" } } }
 *   action: "ignore"（误报）| "fixed"（已修，下次若再出现仍提示但标已修过）
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const MEMORY_VERSION = 1;

/** 归一化代码/标题：逐行 trim、内部空白折叠、去首尾空行、截断 */
export function normalizeText(text, max = 240) {
  const rows = String(text == null ? "" : text)
    .split(/\r?\n/)
    .map((s) => s.trim().replace(/\s+/g, " "))
    .filter((s) => s.length > 0);
  return rows.join("\n").slice(0, max);
}

/** 文件名归一：只取 basename、小写、反斜杠转正斜杠（换目录不影响记忆） */
export function normalizeFile(file) {
  const b = String(file == null ? "" : file).split(/[\\/]/).pop() || "";
  return b.trim().toLowerCase();
}

/** 取某行（含区间）的代码文本；越界返回空串，不会因为行号飘了而乱配 */
export function lineSnippet(codeLines, line, endLine) {
  const rows = Array.isArray(codeLines) ? codeLines : [];
  const l = Math.max(1, Math.min(rows.length || 1, Number(line) || 1));
  const e = Math.max(l, Math.min(rows.length || 1, Number(endLine) || l));
  return rows.slice(l - 1, e).join("\n");
}

/** 指纹：文件名 + 归一化标题 + 归一化代码片段 → sha256 前 16 位 */
export function issueFingerprint({ file, title, snippet }) {
  const payload = [normalizeFile(file), normalizeText(title, 160), normalizeText(snippet, 240)].join("\u0000");
  return crypto.createHash("sha256").update(payload, "utf8").digest("hex").slice(0, 16);
}

export function emptyMemory() {
  return { version: MEMORY_VERSION, entries: {} };
}

export function memoryPath(override) {
  const p = override || process.env.LOCALAI_REVIEW_MEMORY;
  if (p) return p;
  return path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..", "data", "review-memory.json");
}

export function loadMemory(filePath) {
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const j = JSON.parse(raw);
    if (!j || typeof j !== "object" || typeof j.entries !== "object" || !j.entries) return emptyMemory();
    return { version: MEMORY_VERSION, entries: j.entries };
  } catch {
    return emptyMemory();
  }
}

export function saveMemory(filePath, mem) {
  const dir = path.dirname(filePath);
  try { fs.mkdirSync(dir, { recursive: true }); } catch {}
  const tmp = filePath + ".tmp-" + process.pid + "-" + Date.now();
  const body = JSON.stringify({ version: MEMORY_VERSION, entries: (mem && mem.entries) || {} }, null, 0);
  fs.writeFileSync(tmp, body, "utf8");
  fs.renameSync(tmp, filePath);
  return true;
}

/** 标记一条记忆（同指纹覆盖），返回 { fp, entry } */
export function markMemory(mem, { file, title, snippet, line, action, at }) {
  const fp = issueFingerprint({ file, title, snippet });
  const act = action === "fixed" ? "fixed" : "ignore";
  const entry = { file: normalizeFile(file), title: normalizeText(title, 160), line: Math.max(0, Number(line) || 0), action: act, at: Number(at) || Date.now() };
  if (!mem.entries) mem.entries = {};
  mem.entries[fp] = entry;
  return { fp, entry };
}

export function clearMemory(mem, fp) {
  if (!mem || !mem.entries) return false;
  if (!Object.prototype.hasOwnProperty.call(mem.entries, fp)) return false;
  delete mem.entries[fp];
  return true;
}

/**
 * 用记忆过滤问题：命中 ignore/fixed 的从 issues 里移除，返回 { issues, skipped }
 * - 只对「有代码行」的 issue 生效（line>0）
 * - 不会修改原数组（拷贝）
 */
export function applyReviewMemory(mem, issues, { file, code } = {}) {
  const rows = String(code == null ? "" : code).split(/\r?\n/);
  const out = [];
  const skipped = [];
  for (const it of Array.isArray(issues) ? issues : []) {
    const line = Math.max(0, Number(it && it.line) || 0);
    if (!line) { out.push(it); continue; }
    const snippet = lineSnippet(rows, line, it.endLine);
    const fp = issueFingerprint({ file, title: it && it.title, snippet });
    const hit = mem && mem.entries ? mem.entries[fp] : null;
    if (hit && (hit.action === "ignore" || hit.action === "fixed")) {
      skipped.push({ fp, action: hit.action, line: hit.line || line, title: hit.title || String((it && it.title) || "") });
      continue;
    }
    out.push(it);
  }
  return { issues: out, skipped };
}
