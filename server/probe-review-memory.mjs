/**
 * 审查记忆 / 误报抑制 探针（v1.13.1）
 *
 *   node probe-review-memory.mjs [base] [cdp]
 *
 * A) 纯函数 5 条：normalizeText / normalizeFile / fingerprint 稳定与差异 / lineSnippet 边界
 * B) 存储   4 条：缺失文件空记忆、save→load 往返、同指纹覆盖、clear 存在/不存在
 * C) 过滤   5 条：命中过滤、代码变不命中、标题变不命中、line=0 保留、skipped 字段 + 不改原数组
 * D) API    6 条：无令牌 403、mark 缺参 400、mark→GET、未知 fp 404、clear all、GET.file=env 临时路径
 * E) UI     4 条：卡片「误报」按钮、memorySkipped 灰字、状态行追加、点按钮卡片消失 + toast
 * 另：前置 2 条（8099/令牌/初始快照；代码面板 + 10 行测试代码）、收尾 1 条（清理记忆 + 关面板）
 *
 * 说明：D 段用 8099 的内存 API（LOCALAI_REVIEW_MEMORY 临时路径，Lead 已配置）；
 *       探针只清理自己写入的 fp，不破坏既有记忆；E 段需要 9333 Edge（用 run-probe-with-edge.ps1 起）。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
import {
  normalizeText, normalizeFile, lineSnippet, issueFingerprint,
  emptyMemory, loadMemory, saveMemory, markMemory, clearMemory, applyReviewMemory, MEMORY_VERSION,
} from "./review-memory.mjs";

const BASE = process.argv[2] || "http://127.0.0.1:8099";
const CDP = process.argv[3] || "http://127.0.0.1:9333";
const PORT = new URL(BASE).port || "8099";

let pass = 0, fail = 0;
const check = (n, c, d = "") => { if (c) { pass++; console.log("ok   " + n + (d ? "  [" + d + "]" : "")); } else { fail++; console.log("FAIL " + n + "  " + d); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, timeout = 2500, interval = 80) {
  const t0 = Date.now();
  for (;;) {
    try { if (await fn()) return true; } catch {}
    if (Date.now() - t0 > timeout) return false;
    await sleep(interval);
  }
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "qytp-mem-probe-"));
const memFile = path.join(tmpDir, "review-memory.json");
const DEFAULT_MEM = path.resolve("D:/LocalModels/data/review-memory.json");

const CODE = [
  "function sum(list) {",
  "  let total = 0;",
  "  for (let i = 0; i <= list.length; i++) {",
  "    total += list[i];",
  "  }",
  "  return total;",
  "}",
  "const out = sum([1, 2, 3]);",
  "console.log(out);",
  "// 尾部备注",
].join("\n");
const codeLines = CODE.split("\n");

let apiToken = "";
const hdrs = (withToken) => {
  const h = { "content-type": "application/json" };
  if (withToken && apiToken) h["x-local-token"] = apiToken;
  return h;
};
async function jreq(method, p, body, withToken = true) {
  const opt = { method, headers: hdrs(withToken) };
  if (body !== undefined) opt.body = JSON.stringify(body);
  const r = await fetch(BASE + p, opt);
  let j = null;
  try { j = await r.json(); } catch {}
  return { status: r.status, j };
}
const jget = (p, t = true) => jreq("GET", p, undefined, t);
const jpost = (p, b, t = true) => jreq("POST", p, b, t);
const memList = async () => (await jget("/api/code/review/memory")).j || {};

console.log("\n== 审查记忆探针 · " + BASE + " ==");

// ---------- 前置 1：服务 / 令牌 / 初始记忆快照 ----------
const st0 = await jget("/api/state", false);
check("前置：8099 /api/state 200 且拿到本地令牌", st0.status === 200 && typeof (st0.j && st0.j.localToken) === "string" && st0.j.localToken.length > 0, "version=" + (st0.j && st0.j.version));
apiToken = (st0.j && st0.j.localToken) || "";
const mem0 = await memList();
const beforeFps = new Set((mem0.entries || []).map((e) => e.fp));
const beforeCount = Number(mem0.count) || 0;
check("前置：模块 import 成功（MEMORY_VERSION=1）且能读记忆列表", MEMORY_VERSION === 1 && mem0.ok === true && Array.isArray(mem0.entries), "beforeCount=" + beforeCount + " file=" + String(mem0.file || ""));

// ---------- A. 纯函数（5 条） ----------
check("A1 normalizeText：逐行 trim + 空白折叠 + 去空行 + 截断",
  normalizeText("  a  b \n\n c\t\td  \n") === "a b\nc d" && normalizeText("abcdef", 3) === "abc",
  JSON.stringify([normalizeText("  a  b \n\n c\t\td  \n"), normalizeText("abcdef", 3)]));
check("A2 normalizeFile：basename + 小写（/ 与 \\ 都认）",
  normalizeFile("D:\\x\\Foo.JS") === "foo.js" && normalizeFile("/a/b/c.PY") === "c.py" && normalizeFile("") === "",
  JSON.stringify([normalizeFile("D:\\x\\Foo.JS"), normalizeFile("/a/b/c.PY"), normalizeFile("")]));
const fpA = issueFingerprint({ file: "a.js", title: "T", snippet: "x = 1" });
check("A3 fingerprint 稳定（归一化后同输入同 fp）+ 16 hex",
  /^[0-9a-f]{16}$/.test(fpA) && fpA === issueFingerprint({ file: "A.js", title: " T ", snippet: " x = 1 " }),
  fpA);
const fpT = issueFingerprint({ file: "a.js", title: "T2", snippet: "x = 1" });
const fpS = issueFingerprint({ file: "a.js", title: "T", snippet: "x = 2" });
const fpF = issueFingerprint({ file: "b.js", title: "T", snippet: "x = 1" });
check("A4 fingerprint：标题 / 片段 / 文件名任一变化即不同",
  new Set([fpA, fpT, fpS, fpF]).size === 4,
  JSON.stringify({ base: fpA, title: fpT, snippet: fpS, file: fpF }));
check("A5 lineSnippet：正常区间 / endLine<line / 越界 clamp / 空数组",
  lineSnippet(codeLines, 3, 3) === codeLines[2] &&
  lineSnippet(codeLines, 5, 3) === codeLines[4] &&
  lineSnippet(codeLines, 99, 99) === codeLines[9] &&
  lineSnippet(codeLines, 0, 0) === codeLines[0] &&
  lineSnippet(codeLines, 2, 99) === codeLines.slice(1, 10).join("\n") &&
  lineSnippet([], 1, 1) === "",
  "L3=" + JSON.stringify(lineSnippet(codeLines, 3, 3).slice(0, 20)));
console.log("\n-- A 纯函数 5 条完成 --");

// ---------- B. 存储（4 条） ----------
const memEmpty = emptyMemory();
check("B1 emptyMemory / loadMemory(不存在的文件) 都是空记忆",
  memEmpty.version === MEMORY_VERSION && Object.keys(memEmpty.entries).length === 0 &&
  Object.keys(loadMemory(path.join(tmpDir, "nope.json")).entries).length === 0,
  "entries=" + Object.keys(memEmpty.entries).length);

const m1 = emptyMemory();
const mk1 = markMemory(m1, { file: "D:\\work\\a.js", title: " 越界  访问 ", snippet: "x <= len", line: 3, action: "ignore", at: 111 });
saveMemory(memFile, m1);
const ld = loadMemory(memFile);
const e1 = ld.entries[mk1.fp] || {};
check("B2 saveMemory → loadMemory 往返：字段归一化 + version 落盘",
  fs.existsSync(memFile) && JSON.parse(fs.readFileSync(memFile, "utf8")).version === MEMORY_VERSION &&
  e1.file === "a.js" && e1.title === "越界 访问" && e1.line === 3 && e1.action === "ignore" && e1.at === 111,
  JSON.stringify(e1));

markMemory(m1, { file: "a.js", title: "越界 访问", snippet: "x <= len", line: 9, action: "fixed", at: 222 });
const e1b = m1.entries[mk1.fp] || {};
check("B3 markMemory 同指纹覆盖（count 仍 1，action/line/at 取最新）",
  Object.keys(m1.entries).length === 1 && Object.keys(m1.entries)[0] === mk1.fp &&
  e1b.action === "fixed" && e1b.line === 9 && e1b.at === 222,
  JSON.stringify(e1b));

check("B4 clearMemory：存在的 fp → true 且删除；未知 fp → false",
  clearMemory(m1, mk1.fp) === true && Object.keys(m1.entries).length === 0 && clearMemory(m1, "deadbeefdeadbeef") === false,
  "left=" + Object.keys(m1.entries).length);
console.log("\n-- B 存储 4 条完成 --");

// ---------- C. applyReviewMemory（5 条） ----------
const titleC = "循环越界";
const snippetC = lineSnippet(codeLines, 3, 3);
const memC = emptyMemory();
const mkC = markMemory(memC, { file: "sum.js", title: titleC, snippet: snippetC, line: 3, action: "ignore" });
const issuesC = [
  { line: 3, endLine: 3, title: titleC, severity: "warn" },
  { line: 5, endLine: 5, title: "空值风险", severity: "info" },
];
const r1 = applyReviewMemory(memC, issuesC, { file: "sum.js", code: CODE });
check("C1 命中过滤：只剩 1 条、skipped 1 条且 fp 与 mark 一致",
  r1.issues.length === 1 && r1.issues[0].line === 5 &&
  r1.skipped.length === 1 && r1.skipped[0].fp === mkC.fp && r1.skipped[0].action === "ignore",
  JSON.stringify({ kept: r1.issues.length, skipped: r1.skipped.length }));

const code2 = CODE.replace("i <= list.length", "i < list.length");
const r2 = applyReviewMemory(memC, [{ line: 3, endLine: 3, title: titleC }], { file: "sum.js", code: code2 });
check("C2 该行代码变了 → 不再命中（不误抑制）", r2.issues.length === 1 && r2.skipped.length === 0, "skipped=" + r2.skipped.length);

const r3 = applyReviewMemory(memC, [{ line: 3, endLine: 3, title: "循环边界错误" }], { file: "sum.js", code: CODE });
check("C3 标题变了 → 不再命中", r3.issues.length === 1 && r3.skipped.length === 0, "skipped=" + r3.skipped.length);

const r4 = applyReviewMemory(memC, [{ line: 0, endLine: 0, title: titleC }, { line: 3, endLine: 3, title: titleC }], { file: "sum.js", code: CODE });
check("C4 line=0 的 issue 一律保留（只过滤有代码行的）",
  r4.issues.length === 1 && r4.issues[0].line === 0 && r4.skipped.length === 1,
  JSON.stringify({ keptLine: r4.issues.map((x) => x.line), skipped: r4.skipped.length }));

const memF = emptyMemory();
markMemory(memF, { file: "sum.js", title: titleC, snippet: snippetC, line: 3, action: "fixed" });
const arr5 = [{ line: 3, endLine: 3, title: titleC }];
const r5 = applyReviewMemory(memF, arr5, { file: "sum.js", code: CODE });
check("C5 skipped 字段齐全（fp/action/line/title）+ fixed 也命中 + 不修改原数组",
  r5.skipped.length === 1 && r5.skipped[0].action === "fixed" && /^[0-9a-f]{16}$/.test(r5.skipped[0].fp) &&
  r5.skipped[0].line === 3 && r5.skipped[0].title === titleC &&
  arr5.length === 1 && arr5[0].line === 3 && r5.issues.length === 0,
  JSON.stringify(r5.skipped[0]));
console.log("\n-- C 过滤 5 条完成 --");

// ---------- D. API（6 条） ----------
const d403 = await jget("/api/code/review/memory", false);
const d403m = await jpost("/api/code/review/memory/mark", { file: "x.js", title: "t" }, false);
check("D1 无令牌：GET → 403、POST mark → 403", d403.status === 403 && d403m.status === 403,
  "GET=" + d403.status + " mark=" + d403m.status);

const d400a = await jpost("/api/code/review/memory/mark", {});
const d400b = await jpost("/api/code/review/memory/mark", { file: "x.js" });
check("D2 mark 缺参（无 file 或无 title/snippet）→ 400", d400a.status === 400 && d400b.status === 400,
  "empty=" + d400a.status + " fileOnly=" + d400b.status);

const dMark = await jpost("/api/code/review/memory/mark", { file: "D:\\work\\ProbeMem.js", title: "probe 记忆条目", snippet: "x = 1", line: 4, action: "ignore" });
const dFp = (dMark.j && dMark.j.fp) || "";
check("D3 mark → 200（ok/fp 16hex/count）", dMark.status === 200 && dMark.j && dMark.j.ok === true && /^[0-9a-f]{16}$/.test(dFp) && Number(dMark.j.count) === beforeCount + 1,
  "fp=" + dFp + " count=" + (dMark.j && dMark.j.count));
const dList = await memList();
const dEnt = (dList.entries || []).find((e) => e.fp === dFp) || {};
check("D3b GET 列表含该条：file 归一化小写 / title / line / action", dEnt.file === "probemem.js" && dEnt.title === "probe 记忆条目" && dEnt.line === 4 && dEnt.action === "ignore",
  JSON.stringify({ file: dEnt.file, title: dEnt.title, line: dEnt.line, action: dEnt.action }));

const d404 = await jpost("/api/code/review/memory/clear", { fp: "deadbeefdeadbeef" });
check("D4 clear 未知 fp → 404", d404.status === 404, "status=" + d404.status);

let d5ok = false, d5detail = "";
if (beforeCount === 0) {
  const d5 = await jpost("/api/code/review/memory/clear", { all: true });
  const d5g = await memList();
  d5ok = d5.status === 200 && d5.j && d5.j.cleared === "all" && Number(d5.j.count) === 0 && Number(d5g.count) === 0;
  d5detail = "clear=" + d5.status + " afterCount=" + d5g.count;
} else {
  // 既有条目不清（避免破坏 Lead 的临时记忆文件），只删本探针自己的 fp
  const d5 = await jpost("/api/code/review/memory/clear", { fp: dFp });
  d5ok = d5.status === 200;
  d5detail = "skip destructive clear-all（既有 " + beforeCount + " 条），改删探针 fp status=" + d5.status;
}
check("D5 clear all → 200 且 count=0（有既有记忆时改为只删探针条目）", d5ok === true, d5detail);

const dFile = String((await memList()).file || "");
check("D6 GET.file = env 临时路径（绝对路径 / review-memory.json / 非默认 data\\ / 文件存在）",
  path.isAbsolute(dFile) && /review-memory.*\.json$/i.test(path.basename(dFile)) &&
  dFile.toLowerCase() !== DEFAULT_MEM.toLowerCase() && fs.existsSync(dFile),
  dFile);
console.log("\n-- D API 6 条完成 --");

// ---------- E. UI（4 条，CDP） ----------
const pages = await (await fetch(CDP + "/json/list")).json();
const page = pages.find((t) => t.type === "page" && t.url.includes("127.0.0.1:" + PORT));
if (!page) { console.log("no page for " + BASE); process.exit(2); }
const ws = new WebSocket(page.webSocketDebuggerUrl, { perMessageDeflate: false });
await new Promise((r, j) => { ws.once("open", r); ws.once("error", j); });
let id = 0; const pend = new Map(); const errors = [];
ws.on("message", (raw) => {
  const m = JSON.parse(raw.toString());
  if (m.method === "Runtime.exceptionThrown") {
    const d = m.params?.exceptionDetails;
    errors.push(String(d?.exception?.description || d?.text || "exception").slice(0, 200));
  }
  if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); }
});
const send = (m, p = {}) => new Promise((res) => { const i = ++id; pend.set(i, res); ws.send(JSON.stringify({ id: i, method: m, params: p })); });
const ev = async (e) => {
  const r = await send("Runtime.evaluate", { expression: e, returnByValue: true, awaitPromise: true });
  if (r.result?.exceptionDetails) throw new Error(String(r.result.exceptionDetails.exception?.description || r.result.exceptionDetails.text || "eval failed").slice(0, 300));
  return r.result?.result?.value;
};
await send("Runtime.enable");
await send("Page.enable");

// 前置 2：打开代码面板 + 载入 10 行测试代码（面板异步加载，写完被覆盖就重写）
await ev("document.getElementById('codeBtn').click()");
for (let i = 0; i < 30; i++) { if (await ev("!document.getElementById('codeModal').hidden")) break; await sleep(200); }
await ev("cwApplyReviewOpen(true)");
await waitFor(async () => (await ev("!!document.getElementById('cwList') && document.getElementById('cwList').children.length > 0")) === true, 4000);
let wrote = false;
for (let i = 0; i < 10 && !wrote; i += 1) {
  await ev("(() => { cwEnsureEditor(); cwCM.setValue(" + JSON.stringify(CODE) + "); cwCM.clearHistory(); cwCM.refresh(); return cwCM.lineCount(); })()");
  await sleep(200);
  wrote = (await ev("cwCM && cwCM.lineCount()")) === 10;
}
check("前置：代码面板已打开 + 编辑器载入 10 行测试代码",
  (await ev("!document.getElementById('codeModal').hidden")) === true && wrote === true,
  "lineCount=" + (await ev("cwCM && cwCM.lineCount()")));

// 用真实入口 cwApplyFindings 铺结果：2 条问题 + memorySkipped=2
await ev("(() => { cwApplyFindings({ summary: '测试摘要', memorySkipped: 2, issues: [" +
  "{ line: 3, endLine: 3, severity: 'warn', title: '越界', detail: 'd', fix: 'f' }," +
  "{ line: 7, endLine: 7, severity: 'info', title: '空值', detail: 'd2', fix: 'f2' }" +
  "] }); return 1; })()");
await sleep(180);
const ui1 = JSON.parse(await ev("(() => JSON.stringify({" +
  "  memN: document.querySelectorAll('#cwIssues .cwIssueMem').length," +
  "  memText: (document.querySelector('#cwIssues .cwIssueMem') || {}).textContent || ''," +
  "  note: (document.querySelector('#cwReviewSummary .cwReviewEmpty') || {}).textContent || ''," +
  "  state: (document.getElementById('cwReviewState') || {}).textContent || ''," +
  "  cards: document.querySelectorAll('#cwIssues .cwIssue').length" +
  "})) ()"));
check("E1 问题卡片带「误报」按钮 .cwIssueMem（2 条）",
  ui1.memN === 2 && /误报/.test(ui1.memText) && ui1.cards === 2,
  JSON.stringify({ memN: ui1.memN, text: ui1.memText }));
check("E2 摘要下出现灰字「已按审查记忆忽略 2 条」",
  /已按审查记忆忽略 2 条/.test(ui1.note), ui1.note);
check("E3 状态行追加「· 另按记忆忽略 2 条」",
  /另按记忆忽略 2 条/.test(ui1.state), ui1.state);

await ev("cwCurrent = 'probe-mem.js'; 1");
await ev("document.querySelector('#cwIssues .cwIssueMem').click(); 1");
const gone = await waitFor(async () => (await ev("document.querySelectorAll('#cwIssues .cwIssue').length")) === 1, 4000);
const toast = await ev("(() => { const ts = document.querySelectorAll('#toasts .toast'); return ts.length ? ts[ts.length - 1].textContent : ''; })()");
check("E4 点「误报」→ 卡片消失（2→1）+ toast 含「已记为误报」",
  gone === true && /已记为误报/.test(String(toast || "")),
  "toast=" + String(toast || "").slice(0, 120));

// ---------- 收尾：只清理本探针写入的记忆 + 关面板 ----------
const after = await memList();
const ours = (after.entries || []).filter((e) => e.fp === dFp || (e.file === "probe-mem.js" && /越界/.test(String(e.title || ""))));
for (const e of ours) { await jpost("/api/code/review/memory/clear", { fp: e.fp }); }
const after2 = await memList();
const remainOurs = (after2.entries || []).filter((e) => e.fp === dFp || e.file === "probe-mem.js").length;
await ev("cwResetReviewView(); cwDirty = false; cwApplyReviewOpen(false); document.getElementById('codeClose').click(); 1");
await sleep(400);
const panelClosed = (await ev("document.getElementById('codeModal').hidden")) === true;
check("收尾：本探针写入的记忆已清理 + 代码面板已关",
  remainOurs === 0 && panelClosed === true && errors.length === 0,
  "remainOurs=" + remainOurs + " panelClosed=" + panelClosed + " jsErrors=" + errors.length);

console.log("\n== 结果: " + pass + " 通过 / " + fail + " 失败 ==\n");
try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
ws.close();
process.exitCode = fail ? 1 : 0;
