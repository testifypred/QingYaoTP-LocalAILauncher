/**
 * 多文件/整工作区审查驱动追踪框 探针（v1.13.3）
 *
 *   node probe-review-multi-tracker.mjs [base] [cdp]
 *
 * A) 模块 8 条（review-progress）：读至行 / 问题行 / 区间 / 非 - 行忽略 / 越界夹取 /
 *    分片行缓冲 / 同坐标去重 / finish 冲尾
 * B) 前端 DOM 9 条：plan 建卡 → file-start → progress 更新卡 meta「已读 x/y 行」；自动切文件后 cwDirty=false（B7b）；
 *    编辑器干净时 cwTrack 跟随、#cwReadBar 出现；cwDirty=true 时不动 cwTrack；
 *    progress 不写轨迹/热图；file-start 在干净且换文件时自动 cwOpenFile；
 *    结束时 cwTrackReset() 收起浮条。
 * C) 收尾 2 条：清理合成卡片/临时文件 + 无未捕获异常。
 *
 * 8099 需要含 v1.13.3 的源码实例（本探针不需要模型）；UI 段需要 9333 Edge（run-probe-with-edge.ps1 起）。
 */
import WebSocket from "ws";
import { parseProgressRow, createProgressParser } from "./review-progress.mjs";

const BASE = process.argv[2] || "http://127.0.0.1:8099";
const CDP = process.argv[3] || "http://127.0.0.1:9333";
const PORT = new URL(BASE).port || "8099";
const PATH_A = "code/probe-multi-track-a.js";
const PATH_B = "code/probe-multi-track-b.js";
const NAME_A = "probe-multi-track-a.js";
const NAME_B = "probe-multi-track-b.js";

let pass = 0, fail = 0;
const check = (n, c, d = "") => { if (c) { pass++; console.log("ok   " + n + (d ? "  [" + d + "]" : "")); } else { fail++; console.log("FAIL " + n + "  " + d); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, timeout = 4000, interval = 80) {
  const t0 = Date.now();
  for (;;) {
    try { if (await fn()) return true; } catch {}
    if (Date.now() - t0 > timeout) return false;
    await sleep(interval);
  }
}

const CODE12 = [
  "function sum(list) {",
  "  let total = 0;",
  "  for (let i = 0; i < list.length; i++) {",
  "    total += list[i];",
  "  }",
  "  return total;",
  "}",
  "const out = sum([1, 2, 3]);",
  "console.log(out);",
  "const empty = sum([]);",
  "console.log(empty);",
  "// 尾部备注",
].join("\n");

let apiToken = "";
const hdrs = () => ({ "content-type": "application/json", ...(apiToken ? { "x-local-token": apiToken } : {}) });
async function jreq(method, p, body) {
  const opt = { method, headers: hdrs() };
  if (body !== undefined) opt.body = JSON.stringify(body);
  const r = await fetch(BASE + p, opt);
  let j = null; try { j = await r.json(); } catch {}
  return { status: r.status, j };
}
const jget = (p) => jreq("GET", p);
const jpost = (p, b) => jreq("POST", p, b);

console.log("\n== 多文件审查追踪 探针 · " + BASE + " ==");

// ---------- A. 模块 8 条 ----------
const hitRead = parseProgressRow("- 读至第 5 行", 10);
check("A1 读至行：- 读至第 N 行 → {line:N,endLine:N,note:''}",
  !!hitRead && hitRead.line === 5 && hitRead.endLine === 5 && hitRead.note === "",
  JSON.stringify(hitRead));
const hitIssue = parseProgressRow("- 第 5 行：循环条件越界", 10);
check("A2 问题行：- 第 N 行：说明 → note 取冒号后文本",
  !!hitIssue && hitIssue.line === 5 && hitIssue.endLine === 5 && hitIssue.note === "循环条件越界",
  JSON.stringify(hitIssue));
const rHyphen = parseProgressRow("- 第 3-5 行：区间问题", 10);
const rDash = parseProgressRow("- 第 3–5 行：区间问题", 10);
check("A3 区间：a-b 与 a–b 都解析为 line..endLine",
  !!rHyphen && rHyphen.line === 3 && rHyphen.endLine === 5 && !!rDash && rDash.line === 3 && rDash.endLine === 5,
  JSON.stringify({ hyphen: rHyphen, dash: rDash }));
check("A4 非 - 开头 / 空行 / 标题 → 忽略（null）",
  parseProgressRow("读至第 5 行", 10) === null && parseProgressRow("## 标题", 10) === null && parseProgressRow("", 10) === null,
  "nonDash=" + String(parseProgressRow("读至第 5 行", 10)) + " empty=" + String(parseProgressRow("", 10)));
const c0 = parseProgressRow("- 读至第 0 行", 10);
const c99 = parseProgressRow("- 第 99 行：x", 10);
const cRange = parseProgressRow("- 第 5-99 行：x", 10);
check("A5 越界夹取到 [1,lineCount]（0→1、99→10、5-99→5..10）",
  !!c0 && c0.line === 1 && !!c99 && c99.line === 10 && !!cRange && cRange.line === 5 && cRange.endLine === 10,
  JSON.stringify({ zero: c0, big: c99, range: cRange }));

const emitted = [];
const parser1 = createProgressParser({ lineCount: 10, path: "code/a.js", emit: (e) => emitted.push(e) });
parser1.feed("- 读至第 3 行");
const beforeNL = emitted.length;
const partialBuf = parser1.buffer;
parser1.feed("\n");
const afterNL = emitted.length;
parser1.feed("- 第 7 行：说");
parser1.feed("明\n");
check("A6 分片行缓冲：无换行不发、一行拆两次喂能拼成整行、buffer 暴露未完成行",
  beforeNL === 0 && /读至第 3 行/.test(String(partialBuf || "")) && afterNL === 1 &&
  emitted.length === 2 && emitted[1].line === 7 && emitted[1].note === "说明",
  JSON.stringify({ beforeNL, buf: String(partialBuf || "").slice(0, 20), emits: emitted.length }));

const emitted2 = [];
const parser2 = createProgressParser({ lineCount: 10, emit: (e) => emitted2.push(e) });
parser2.feed("- 读至第 3 行\n- 读至第 3 行\n- 第 3 行：n\n- 第 8 行：m\n");
check("A7 同坐标去重：3:3 只发一次、8:8 发一次（共 2 条）",
  emitted2.length === 2 && emitted2[0].line === 3 && emitted2[0].endLine === 3 && emitted2[1].line === 8,
  JSON.stringify(emitted2.map((e) => [e.line, e.endLine])));

const emitted3 = [];
const parser3 = createProgressParser({ lineCount: 10, emit: (e) => emitted3.push(e) });
parser3.feed("- 读至第 9 行");
const midCount = emitted3.length;
parser3.finish();
const endCount = emitted3.length;
parser3.finish();
check("A8 finish 冲尾：尾部无换行也解析、buffer 清空、重复 finish 不重复发",
  midCount === 0 && endCount === 1 && emitted3[0].line === 9 && parser3.buffer === "" && emitted3.length === 1,
  JSON.stringify({ midCount, endCount, buf: parser3.buffer }));
console.log("\n-- A 模块 8 条完成 --");

// ---------- 前置（不计入契约条数）：token + 造两份真实临时文件 ----------
const st = await jget("/api/state");
apiToken = (st.j && st.j.localToken) || "";
await jpost("/api/workspace/save", { path: PATH_A, content: CODE12 });
await jpost("/api/workspace/save", { path: PATH_B, content: CODE12 });

// ---------- B. 前端 DOM 8 条（CDP） ----------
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

await ev("document.getElementById('codeBtn').click()");
for (let i = 0; i < 30; i++) { if (await ev("!document.getElementById('codeModal').hidden")) break; await sleep(200); }
await waitFor(async () => (await ev("!!document.getElementById('cwMultiFiles') && typeof cwMultiApplyProgress === 'function'")) === true, 5000);
// 面板是异步加载的（cwLoadList → 自动打开上次文件），会晚一步覆盖编辑器：等列表就绪后重试写入，直到 cwCurrent 稳定为目标文件
await waitFor(async () => (await ev("!!document.getElementById('cwList') && document.getElementById('cwList').children.length > 0")) === true, 5000);
let loadedOk = false;
for (let i = 0; i < 10 && !loadedOk; i += 1) {
  await ev("cwEnsureEditor(); cwLoadIntoEditor(" + JSON.stringify(PATH_A) + ", " + JSON.stringify(CODE12) + "); 1");
  await sleep(250);
  loadedOk = (await ev("cwCurrent === " + JSON.stringify(PATH_A))) === true;
}
await ev("cwTrackReset(); cwMultiReset(); 1");
await sleep(120);


const PLAN = {
  reviewable: [PATH_A, PATH_B],
  skipped: [],
  files: [
    { path: PATH_A, name: NAME_A, lang: "js", chars: CODE12.length, lines: 12, ok: true },
    { path: PATH_B, name: NAME_B, lang: "js", chars: CODE12.length, lines: 12, ok: true },
  ],
};
await ev("cwMultiApplyPlan(" + JSON.stringify(PLAN) + "); 1");
await sleep(150);
const planUi = JSON.parse(await ev("(() => JSON.stringify({ cards: document.querySelectorAll('#cwMultiFiles .cwMultiFile').length, hasA: cwMultiCardEls.has(" + JSON.stringify(PATH_A) + "), hasB: cwMultiCardEls.has(" + JSON.stringify(PATH_B) + "), metaA: (cwMultiCardEls.get(" + JSON.stringify(PATH_A) + ") || {}).metaEl ? cwMultiCardEls.get(" + JSON.stringify(PATH_A) + ").metaEl.textContent : '', dataPath: (document.querySelector('#cwMultiFiles .cwMultiFile') || {}).dataset ? document.querySelector('#cwMultiFiles .cwMultiFile').dataset.path : '' })) ()"));
check("B1 plan → 逐文件卡片出现（2 张、cwMultiCardEls 有 A/B、meta「行 12 · 待审查」、data-path 正确）",
  planUi.cards === 2 && planUi.hasA === true && planUi.hasB === true && planUi.metaA === "行 12 · 待审查" && planUi.dataPath === PATH_A,
  JSON.stringify(planUi));

await ev("cwMultiApplyFileStart({ index: 1, total: 2, path: " + JSON.stringify(PATH_A) + ", name: " + JSON.stringify(NAME_A) + ", lang: 'js', lines: 12 }); 1");
await sleep(150);
const startUi = JSON.parse(await ev("(() => { const c = cwMultiCardEls.get(" + JSON.stringify(PATH_A) + "); return JSON.stringify({ on: c.card.classList.contains('on'), meta: c.metaEl.textContent, base: c.metaEl.dataset.base, prog: cwMultiProgress && { i: cwMultiProgress.index, t: cwMultiProgress.total, p: cwMultiProgress.path } }); }) ()"));
check("B2 file-start → 卡片 .on、meta「行 12 · 审查中…」、dataset.base=「行 12」、cwMultiProgress 记录 i/total/path",
  startUi.on === true && startUi.meta === "行 12 · 审查中…" && startUi.base === "行 12" &&
  !!startUi.prog && startUi.prog.i === 1 && startUi.prog.t === 2 && startUi.prog.p === PATH_A,
  JSON.stringify(startUi));

await ev("cwMultiApplyProgress({ phase: 'read', path: " + JSON.stringify(PATH_A) + ", index: 1, total: 2, line: 5, endLine: 5, note: '', lineCount: 12 }); 1");
await sleep(150);
const progUi = JSON.parse(await ev("(() => { const c = cwMultiCardEls.get(" + JSON.stringify(PATH_A) + "); const bar = document.getElementById('cwReadBar'); return JSON.stringify({ meta: c.metaEl.textContent, line: cwTrack.line, endLine: cwTrack.endLine, seg: cwTrack.seg, segTotal: cwTrack.segTotal, barShown: !!bar && !bar.hidden, dirty: cwDirty, cur: cwCurrent, want: " + JSON.stringify(PATH_A) + ", same: cwCurrent === " + JSON.stringify(PATH_A) + " }); }) ()"));
check("B3 progress（编辑器干净且就是该文件）→ 卡 meta 含「已读 5/12 行」",
  /行 12 · 已读 5\/12 行/.test(progUi.meta), progUi.meta);
check("B4 progress → cwTrack 跟随（line=5/seg=1/segTotal=2）且 #cwReadBar 出现",
  progUi.line === 5 && progUi.endLine === 5 && progUi.seg === 1 && progUi.segTotal === 2 && progUi.barShown === true,
  JSON.stringify(progUi));

await ev("cwDirty = true; cwMultiApplyProgress({ phase: 'read', path: " + JSON.stringify(PATH_A) + ", index: 1, total: 2, line: 10, endLine: 10, note: '', lineCount: 12 }); 1");
await sleep(150);
const dirtyUi = JSON.parse(await ev("(() => { const c = cwMultiCardEls.get(" + JSON.stringify(PATH_A) + "); return JSON.stringify({ meta: c.metaEl.textContent, line: cwTrack.line }); }) ()"));
check("B5 cwDirty=true：卡 meta 仍更新「已读 10/12 行」，但 cwTrack 不动（仍 5）",
  /已读 10\/12 行/.test(dirtyUi.meta) && dirtyUi.line === 5,
  JSON.stringify(dirtyUi));
const noTrail = JSON.parse(await ev("(() => { const t = document.getElementById('cwTrail'); return JSON.stringify({ trailLen: (cwTrack.trail || []).length, trailHidden: !!t && t.hidden === true }); }) ()"));
check("B6 多文件 progress 不写轨迹/热图（cwTrack.trail 0、#cwTrail 仍 hidden）",
  noTrail.trailLen === 0 && noTrail.trailHidden === true,
  JSON.stringify(noTrail));

await ev("cwDirty = false; cwMultiApplyFileStart({ index: 2, total: 2, path: " + JSON.stringify(PATH_B) + ", name: " + JSON.stringify(NAME_B) + ", lang: 'js', lines: 12 }); 1");
const switched = await waitFor(async () => (await ev("cwCurrent === " + JSON.stringify(PATH_B))) === true, 5000);
const dirtyAfterOpen = await ev("cwDirty === true");
const curAfterOpen = await ev("cwCurrent === " + JSON.stringify(PATH_B));
check("B7b 自动 cwOpenFile 之后 cwDirty === false（程序化载入不算未保存改动；v1.13.3 修）",
  dirtyAfterOpen === false && curAfterOpen === true,
  JSON.stringify({ cur: curAfterOpen, dirty: dirtyAfterOpen }));
await ev("cwMultiApplyProgress({ phase: 'read', path: " + JSON.stringify(PATH_B) + ", index: 2, total: 2, line: 3, endLine: 3, note: '越界', lineCount: 12 }); 1");
await sleep(150);
const switchUi = JSON.parse(await ev("(() => { const c = cwMultiCardEls.get(" + JSON.stringify(PATH_B) + "); return JSON.stringify({ cur: cwCurrent, meta: c.metaEl ? c.metaEl.textContent : '', line: cwTrack.line, note: cwTrack.note, seg: cwTrack.seg }); }) ()"));
check("B7 file-start（干净且换文件）自动 cwOpenFile → cwCurrent=B；随后 progress B 驱动 cwTrack（line=3/note=越界/seg=2）",
  switched === true && switchUi.cur === PATH_B && /已读 3\/12 行/.test(switchUi.meta) && switchUi.line === 3 && switchUi.note === "越界" && switchUi.seg === 2,
  JSON.stringify({ ...switchUi, dirtyAfterOpen: dirtyAfterOpen }));

await ev("cwTrackReset(); 1");
await sleep(150);
const resetUi = JSON.parse(await ev("(() => { const bar = document.getElementById('cwReadBar'); const t = document.getElementById('cwTrail'); return JSON.stringify({ barHidden: !!bar && bar.hidden === true, line: cwTrack.line, trailLen: (cwTrack.trail || []).length, trailHidden: !!t && t.hidden === true }); }) ()"));
check("B8 cwTrackReset() → 浮条隐藏、cwTrack.line=0、轨迹仍为空",
  resetUi.barHidden === true && resetUi.line === 0 && resetUi.trailLen === 0 && resetUi.trailHidden === true,
  JSON.stringify(resetUi));
console.log("\n-- B 前端 DOM 9 条完成 --");

// ---------- C. 收尾 2 条 ----------
await ev("cwMultiReset(); cwResetReviewView(); cwDirty = false; cwApplyReviewOpen(false); document.getElementById('codeClose').click(); 1");
await sleep(400);
const cleanUi = JSON.parse(await ev("(() => JSON.stringify({ cards: document.querySelectorAll('#cwMultiFiles .cwMultiFile').length, mapSize: cwMultiCardEls.size, modal: document.getElementById('codeModal').hidden })) ()"));
const delA = await jpost("/api/workspace/delete", { path: PATH_A });
const delB = await jpost("/api/workspace/delete", { path: PATH_B });
const readA = await jget("/api/workspace/read?path=" + encodeURIComponent(PATH_A));
check("C1 清理：合成卡片/状态清空（0 卡、map 空）、面板已关、临时文件已删（read→400）",
  cleanUi.cards === 0 && cleanUi.mapSize === 0 && cleanUi.modal === true && delA.status === 200 && delB.status === 200 && readA.status === 400,
  JSON.stringify({ cleanUi, delA: delA.status, delB: delB.status, readA: readA.status }));
check("C2 全程无未捕获 JS 异常", errors.length === 0, errors.slice(0, 2).join(" | "));

console.log("\n== 结果: " + pass + " 通过 / " + fail + " 失败 ==\n");
ws.close();
process.exitCode = fail ? 1 : 0;
