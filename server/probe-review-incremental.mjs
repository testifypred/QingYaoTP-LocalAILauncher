/**
 * 保存即审 / 增量审查 探针（v1.13.2）
 *
 *   node probe-review-incremental.mjs [base] [cdp]
 *
 * A) 纯函数 10 条：hashText+splitLines、新增/删除/修改、前后缀裁剪、maxLines 切块、
 *    hunkExcerpt（changed/context/删除段）、summarizeHunks、buildIncrementalPrompt（全文行号+>>）、clamp
 * B) plan API 4 条：403 无令牌、缺 code/baseline 400、正常返回结构、prompt 含全文行号与 >> 行
 * C) watch API 5 条：403、未开 tick 409、开→enabled、关→false、clear+GET 形状
 * D) 检测 5 条：save 造文件 → 开 watch 做基线 → 改内容 → tick → inbox 出现 path/hunks/summary；
 *    worker 无模型 → 条目变 error（预期）
 * E) UI 3 条：元素存在 + 勾选后服务端 enabled 变化、cwWatchRender 合成 done 条目、点条目打开文件+铺 findings
 * 另：前置 2 条、收尾 1 条（清 inbox/关 watch/删临时文件/关面板/无未捕获异常）
 *
 * 8099 需要是含 v1.13.2 的源码实例（Lead 已起，env LOCALAI_REVIEW_WATCH_MS=2000，未加载模型）；
 * UI 段需要 9333 Edge（用 run-probe-with-edge.ps1 起）。
 */
import WebSocket from "ws";
import {
  hashText, splitLines, computeHunks, hunkExcerpt, summarizeHunks,
  buildIncrementalPrompt, clampIncrementalIssues, INCREMENTAL_SYSTEM,
} from "./review-incremental.mjs";

const BASE = process.argv[2] || "http://127.0.0.1:8099";
const CDP = process.argv[3] || "http://127.0.0.1:9333";
const PORT = new URL(BASE).port || "8099";
const STAMP = String(Date.now());
const TEMP_PATH = "code/probe-incr-" + STAMP + ".js";
const TEMP_NAME = "probe-incr-" + STAMP + ".js";

let pass = 0, fail = 0;
const check = (n, c, d = "") => { if (c) { pass++; console.log("ok   " + n + (d ? "  [" + d + "]" : "")); } else { fail++; console.log("FAIL " + n + "  " + d); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, timeout = 3000, interval = 100) {
  const t0 = Date.now();
  for (;;) {
    try { if (await fn()) return true; } catch {}
    if (Date.now() - t0 > timeout) return false;
    await sleep(interval);
  }
}

const V1 = [
  "const a = 1;",
  "function f(x) {",
  "  return x + 1;",
  "}",
  "const b = f(2);",
  "console.log(a, b);",
].join("\n");
const V2 = V1.replace("  return x + 1;", "  return x + 2;");

let apiToken = "";
const hdrs = (withToken = true) => {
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
const watchState = async () => (await jget("/api/code/watch")).j || {};
const inboxItem = (st) => (Array.isArray(st && st.inbox) ? st.inbox.find((x) => x.path === TEMP_PATH) : undefined);

console.log("\n== 保存即审 / 增量审查探针 · " + BASE + " ==");

// ---------- 前置 1：服务 / 令牌 / 模块 / 初始 watch 状态 ----------
const st0 = await jget("/api/state", false);
apiToken = (st0.j && st0.j.localToken) || "";
check("前置：8099 /api/state 200 + 本地令牌 + 模块可 import",
  st0.status === 200 && apiToken.length > 0 && typeof hashText === "function" && typeof INCREMENTAL_SYSTEM === "string" && INCREMENTAL_SYSTEM.length > 0,
  "version=" + (st0.j && st0.j.version));
const inv0 = await watchState();
const beforeWatched = Number(inv0.watched) || 0;
const beforeEnabled = inv0.enabled === true;
const beforeInbox = Array.isArray(inv0.inbox) ? inv0.inbox.length : -1;
check("前置：GET /api/code/watch 形状正确（enabled/intervalMs/inbox/watched）",
  inv0.ok === true && typeof inv0.enabled === "boolean" && Number(inv0.intervalMs) >= 1500 && Array.isArray(inv0.inbox) && Number.isFinite(Number(inv0.watched)),
  JSON.stringify({ enabled: beforeEnabled, intervalMs: inv0.intervalMs, inbox: beforeInbox, watched: beforeWatched }));

// ---------- A. 纯函数 10 条 ----------
const h1 = hashText(V1);
const sl = splitLines("a\r\nb\nc");
check("A1 hashText 16 hex（同文同 hash、异文异 hash）+ splitLines 拆 \r\n/\n 且保留末尾空行",
  /^[0-9a-f]{16}$/.test(h1) && h1 === hashText(V1) && h1 !== hashText(V1 + " ") &&
  sl.length === 3 && sl[0] === "a" && sl[1] === "b" && sl[2] === "c" &&
  splitLines("a\n").length === 2 && splitLines("a\n")[1] === "" && splitLines("").length === 1,
  h1);

const hAdd = computeHunks("a\nb", "a\nb\nc");
const hDel = computeHunks("a\nb\nc", "a\nb");
const hMod = computeHunks(V1, V2);
check("A2 纯新增：type=add、from=to=3、added=1/removed=0、context 记录",
  hAdd.length === 1 && hAdd[0].type === "add" && hAdd[0].from === 3 && hAdd[0].to === 3 && hAdd[0].added === 1 && hAdd[0].removed === 0 && hAdd[0].context === 3,
  JSON.stringify(hAdd[0] || {}));
check("A3 纯删除：type=delete、to=from-1、removed=1",
  hDel.length === 1 && hDel[0].type === "delete" && hDel[0].from === 3 && hDel[0].to === 2 && hDel[0].added === 0 && hDel[0].removed === 1,
  JSON.stringify(hDel[0] || {}));
check("A4 修改：type=modify、只覆盖第 3 行、added=removed=1；相同内容 → 无 hunk",
  hMod.length === 1 && hMod[0].type === "modify" && hMod[0].from === 3 && hMod[0].to === 3 && hMod[0].added === 1 && hMod[0].removed === 1 &&
  computeHunks(V1, V1).length === 0,
  JSON.stringify(hMod[0] || {}));

const lines10 = Array.from({ length: 10 }, (_, i) => "line" + (i + 1));
const lines10b = lines10.slice();
lines10b[4] = "line5-changed";
const hCut = computeHunks(lines10.join("\n"), lines10b.join("\n"));
check("A5 前缀/后缀裁剪：10 行只改第 5 行 → hunk.from=to=5",
  hCut.length === 1 && hCut[0].from === 5 && hCut[0].to === 5 && hCut[0].type === "modify",
  JSON.stringify(hCut[0] || {}));

const bigOld = "p";
const bigNew = "p\n" + Array.from({ length: 500 }, (_, i) => "n" + (i + 1)).join("\n");
const hBig = computeHunks(bigOld, bigNew, { maxLines: 400 });
check("A6 maxLines 切块：新增 500 行 → 2 块（2–401 / 402–501，各 400/100 行）",
  hBig.length === 2 && hBig[0].type === "add" && hBig[0].from === 2 && hBig[0].to === 401 && hBig[0].added === 400 &&
  hBig[1].from === 402 && hBig[1].to === 501 && hBig[1].added === 100,
  JSON.stringify(hBig.map((h) => [h.from, h.to, h.added])));

const ex = hunkExcerpt(splitLines(V2), hMod[0], 2);
const exDel = hunkExcerpt(splitLines("a\nb"), hDel[0], 1);
const changedLines = ex.lines.filter((x) => x.changed).map((x) => x.n);
check("A7 hunkExcerpt：changed 只覆盖第 3 行、范围含上下文、删除段无 changed",
  ex.from === 1 && ex.to === 5 && changedLines.length === 1 && changedLines[0] === 3 &&
  ex.lines.every((x) => typeof x.n === "number" && typeof x.text === "string") &&
  exDel.lines.every((x) => x.changed === false),
  JSON.stringify({ from: ex.from, to: ex.to, changed: changedLines }));

check("A8 summarizeHunks：「N 处变更（+a / −r）」+ 空 → 没有变更",
  summarizeHunks([{ added: 3, removed: 1 }, { added: 2, removed: 2 }]) === "2 处变更（+5 / −3）" && summarizeHunks([]) === "没有变更",
  summarizeHunks([{ added: 3, removed: 1 }, { added: 2, removed: 2 }]));

const prompt = buildIncrementalPrompt({ file: TEMP_NAME, lang: "js", intent: "只审改动", codeLines: splitLines(V2), hunks: hMod, context: 2 });
check("A9 buildIncrementalPrompt：全文行数 + 变更标题 + >> 前缀 + 不含范围外未改行",
  /【全文行数】6/.test(prompt) && /=== 变更 1：第 3–3 行（新增 1 \/ 删除 1）===/.test(prompt) &&
  /^>> +\d+ \|   return x \+ 2;$/m.test(prompt) &&
  !prompt.includes("console.log(a, b);") &&
  /只审上面标 >> 的变更行/.test(prompt) && prompt.includes("【变更】1 处变更（+1 / −1）"),
  prompt.split("\n").filter((l) => /变更|>>/.test(l)).join(" / ").slice(0, 160));

const clamped = clampIncrementalIssues([
  { line: 0, endLine: 0, title: "a" },
  { line: 99, endLine: 1, title: "b" },
  { line: 4, endLine: 99, title: "c" },
], 6);
check("A10 clampIncrementalIssues：line/endLine 夹到 1..6 且 endLine>=line",
  clamped.length === 3 && clamped[0].line === 1 && clamped[0].endLine === 1 &&
  clamped[1].line === 6 && clamped[1].endLine === 6 && clamped[2].line === 4 && clamped[2].endLine === 6,
  JSON.stringify(clamped.map((x) => [x.line, x.endLine])));
console.log("\n-- A 纯函数 10 条完成 --");

// ---------- B. plan API 4 条 ----------
const b403 = await jpost("/api/code/review/incremental/plan", { code: V2, baseline: V1 }, false);
check("B1 plan 无令牌 → 403", b403.status === 403, "status=" + b403.status);
const bNoCode = await jpost("/api/code/review/incremental/plan", { baseline: V1 });
const bNoBase = await jpost("/api/code/review/incremental/plan", { code: V2 });
check("B2 plan 缺 code / 缺 baseline → 400", bNoCode.status === 400 && bNoBase.status === 400, "noCode=" + bNoCode.status + " noBaseline=" + bNoBase.status);
const bOk = await jpost("/api/code/review/incremental/plan", { path: TEMP_PATH, code: V2, baseline: V1 });
const bj = bOk.j || {};
check("B3 plan 正常返回：ok/hunks/summary/lineCount/promptChars/prompt",
  bOk.status === 200 && bj.ok === true && Array.isArray(bj.hunks) && bj.hunks.length === 1 &&
  bj.summary === "1 处变更（+1 / −1）" && bj.lineCount === 6 &&
  Number(bj.promptChars) === String(bj.prompt || "").length && bj.promptChars > 0 && typeof bj.prompt === "string",
  JSON.stringify({ hunks: (bj.hunks || []).length, summary: bj.summary, lineCount: bj.lineCount, promptChars: bj.promptChars }));
check("B4 plan 的 prompt 含全文行数与 >> 变更行（全文行号口径）",
  /【全文行数】6/.test(String(bj.prompt || "")) && />> +3 \| /m.test(String(bj.prompt || "")),
  String(bj.prompt || "").split("\n").filter((l) => l.startsWith(">>")).join(" / ").slice(0, 120));
console.log("\n-- B plan API 4 条完成 --");

// ---------- C. watch API 5 条 ----------
const c403g = await jget("/api/code/watch", false);
const c403s = await jpost("/api/code/watch", { enabled: true }, false);
const c403t = await jpost("/api/code/watch/tick", {}, false);
check("C1 watch 三端点无令牌 → 403", c403g.status === 403 && c403s.status === 403 && c403t.status === 403,
  "GET=" + c403g.status + " set=" + c403s.status + " tick=" + c403t.status);
if (beforeEnabled) { await jpost("/api/code/watch", { enabled: false }); }
const c409 = await jpost("/api/code/watch/tick", {});
check("C2 未开启时 tick → 409", c409.status === 409, "status=" + c409.status);
const cOn = await jpost("/api/code/watch", { enabled: true });
check("C3 开启 → enabled=true 且 intervalMs>=1500", cOn.status === 200 && cOn.j && cOn.j.enabled === true && Number(cOn.j.intervalMs) >= 1500,
  JSON.stringify({ enabled: cOn.j && cOn.j.enabled, intervalMs: cOn.j && cOn.j.intervalMs }));
const cOff = await jpost("/api/code/watch", { enabled: false });
check("C4 关闭 → enabled=false", cOff.status === 200 && cOff.j && cOff.j.enabled === false, JSON.stringify({ enabled: cOff.j && cOff.j.enabled }));
const cClr = await jpost("/api/code/watch/clear", {});
const cg = await watchState();
check("C5 clear → inbox 清空且 GET 形状稳定", cClr.status === 200 && Array.isArray(cg.inbox) && cg.inbox.length === 0 && cg.ok === true,
  JSON.stringify({ after: cg.inbox.length, intervalMs: cg.intervalMs }));
console.log("\n-- C watch API 5 条完成 --");

// ---------- D. 检测 5 条（save → watch 基线 → save → tick → inbox） ----------
const save1 = await jpost("/api/workspace/save", { path: TEMP_PATH, content: V1 });
check("D1 /api/workspace/save 造临时文件成功", save1.status === 200 && save1.j && save1.j.path === TEMP_PATH, JSON.stringify(save1.j));
const enableAt = Date.now();
await jpost("/api/code/watch", { enabled: true });
// 基线判定：必须有一次 tick 在开启之后完成（该 tick 会把新文件写成基线快照；watched 数量不可靠：会同时清理已删快照）
const baselineOk = await waitFor(async () => {
  const w = await watchState();
  return w.enabled === true && Number(w.lastTickAt) > enableAt && Number(w.watched) > 0;
}, 6000);
const wBase = await watchState();
check("D2 开启后有 tick 完成（lastTickAt > 开启时刻）→ 新文件已建立基线", baselineOk === true,
  "enableAt=" + enableAt + " lastTick=" + wBase.lastTickAt + " watched=" + wBase.watched);
// 等开启时那一轮异步 tick 把含临时文件在内的快照都收进基线，避免保存落在 tick 处理中
await sleep(500);
const save2 = await jpost("/api/workspace/save", { path: TEMP_PATH, content: V2 });
check("D3 保存新内容（第 3 行改动）", save2.status === 200, "size=" + (save2.j && save2.j.size));
const tick = await jpost("/api/code/watch/tick", {});
const tState = tick.j || {};
const item = inboxItem(tState);
check("D4 tick 后 inbox 出现该 path，hunks 非空、summary 匹配「N 处变更」",
  tick.status === 200 && !!item && Array.isArray(item.hunks) && item.hunks.length >= 1 && /处变更（\+\d+ \/ −\d+）/.test(String(item.summary || "")),
  JSON.stringify({ inbox: (tState.inbox || []).length, summary: item && item.summary, hunks: item && (item.hunks || []).length }));
// 模型无关：条目必须出现且字段正确；worker 最终离开 pending/running（无模型→error，有模型→done，都算通过）
const settled = await waitFor(async () => {
  const it = inboxItem(await watchState());
  return !!it && (it.status === "done" || it.status === "error");
}, 60000);
const itEnd = inboxItem(await watchState()) || {};
const statusOk = ["pending", "running", "done", "error"].includes(String(itEnd.status));
const errOk = itEnd.status !== "error" || !!String(itEnd.error || "").trim();
const doneOk = itEnd.status !== "done" || Array.isArray(itEnd.issues);
check("D5 条目字段：path/name/hunks 为全文行号（第 3 行 modify）、status 合法；worker 最终离开 pending/running（error 需 error 文案、done 需 issues 数组）",
  !!item && item.path === TEMP_PATH && item.name === TEMP_NAME &&
  item.hunks[0].from === 3 && item.hunks[0].to === 3 && item.hunks[0].type === "modify" &&
  statusOk && errOk && doneOk && settled === true,
  JSON.stringify({ path: item && item.path, status: itEnd.status, error: String(itEnd.error || "").slice(0, 40), issuesIsArray: Array.isArray(itEnd.issues) }));
console.log("\n-- D 检测 5 条完成 --");

// ---------- E. UI 3 条（CDP） ----------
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

await jpost("/api/code/watch", { enabled: false });
await jpost("/api/code/watch/clear", {});
await ev("document.getElementById('codeBtn').click()");
for (let i = 0; i < 30; i++) { if (await ev("!document.getElementById('codeModal').hidden")) break; await sleep(200); }
await waitFor(async () => (await ev("!!document.getElementById('cwWatchChk') && !!document.getElementById('cwInbox')")) === true, 5000);
const uiReady = JSON.parse(await ev("(() => JSON.stringify({ modal: !document.getElementById('codeModal').hidden, bar: !!document.getElementById('cwWatchBar'), chk: !!document.getElementById('cwWatchChk') && document.getElementById('cwWatchChk').type === 'checkbox', state: !!document.getElementById('cwWatchState'), btn: !!document.getElementById('cwInboxBtn'), box: !!document.getElementById('cwInbox') })) ()"));
await ev("cwWatchBoot(); 1");
await ev("cwWatchRender({ enabled: false, intervalMs: 2000, watched: 0, busy: false, lastError: '', inbox: [] }); 1");
await ev("document.getElementById('cwWatchChk').click(); 1");
const onOk = await waitFor(async () => (await watchState()).enabled === true, 4000);
const onTextOk = await waitFor(async () => /已开启/.test(await ev("String((document.getElementById('cwWatchState')||{}).textContent || '')")), 2000);
await ev("document.getElementById('cwWatchChk').click(); 1");
const offOk = await waitFor(async () => (await watchState()).enabled === false, 4000);
check("E1 开关/收件箱元素就位；勾选 #cwWatchChk → 服务端 enabled=true（文案「已开启」），再点 → false",
  uiReady.modal === true && uiReady.bar === true && uiReady.chk === true && uiReady.state === true && uiReady.btn === true && uiReady.box === true &&
  onOk === true && onTextOk === true && offOk === true,
  JSON.stringify({ uiReady, on: onOk, onText: onTextOk, off: offOk }));

// 等 E1 的 cwWatchSet / 在途 cwWatchPoll 落地：它们会在 fetch 返回后用服务端空 inbox 覆盖 DOM（竞态）
await sleep(500);
await ev("if (cwWatchTimer) { clearInterval(cwWatchTimer); cwWatchTimer = null; } try { cwWatchPoll = async function () {}; } catch (e) {} 1");
await sleep(200);
const synthetic = {
  enabled: true, intervalMs: 2000, watched: 6, busy: false, lastError: "",
  inbox: [{
    id: "inc-probe", path: TEMP_PATH, name: TEMP_NAME, at: Date.now(), status: "done",
    summary: "1 处变更（+1 / −1） · 测试摘要", hunks: [{ from: 3, to: 3, added: 1, removed: 1, type: "modify", context: 3 }],
    issues: [{ line: 3, endLine: 3, severity: "warn", title: "测试问题", detail: "d", fix: "f" }],
    memorySkipped: 0, seconds: 0.5, model: "test", error: "",
  }],
};
let inboxUi = { n: 0, done: false, text: "", btn: "", shown: false };
for (let i = 0; i < 4 && inboxUi.n !== 1; i += 1) {
  await ev("cwWatchRender(" + JSON.stringify(synthetic) + "); 1");
  await sleep(200);
  inboxUi = JSON.parse(await ev("(() => { const rows = [...document.querySelectorAll('#cwInbox .cwInboxItem')]; const r = rows[0]; return JSON.stringify({ n: rows.length, done: !!r && r.classList.contains('done'), text: r ? r.textContent : '', btn: (document.getElementById('cwInboxBtn')||{}).textContent || '', shown: !!document.getElementById('cwInbox') && !document.getElementById('cwInbox').hidden }); }) ()"));
}
check("E2 cwWatchRender(合成 done item) → .cwInboxItem 渲染（done 状态、含 path/summary、按钮计数）",
  inboxUi.n === 1 && inboxUi.done === true && inboxUi.text.includes(TEMP_PATH) && /1 处变更/.test(inboxUi.text) && inboxUi.shown === true && /收件箱 1/.test(inboxUi.btn),
  JSON.stringify({ n: inboxUi.n, text: inboxUi.text.slice(0, 100) }));

await ev("cwDirty = false; document.querySelector('#cwInbox .cwInboxItem').click(); 1");
const opened = await waitFor(async () => (await ev("(() => cwCurrent === " + JSON.stringify(TEMP_PATH) + ")()")) === true, 5000);
const openedState = JSON.parse(await ev("(() => JSON.stringify({ cur: cwCurrent, file: (document.getElementById('cwFile')||{}).textContent || '', issues: document.querySelectorAll('#cwIssues .cwIssue').length, summary: (document.getElementById('cwReviewSummary')||{}).textContent || '' })) ()"));
check("E3 点收件箱条目 → 打开该文件（cwCurrent 切换）+ 铺 findings（问题卡片 ≥1、摘要含「保存即审」）",
  opened === true && openedState.cur === TEMP_PATH && /probe-incr-/.test(openedState.file) && openedState.issues >= 1 && /保存即审/.test(openedState.summary),
  JSON.stringify({ cur: openedState.cur, issues: openedState.issues }));
console.log("\n-- E UI 3 条完成 --");

// ---------- 收尾 1 条 ----------
await jpost("/api/code/watch/clear", {});
await jpost("/api/code/watch", { enabled: false });
await ev("cwResetReviewView(); cwDirty = false; cwApplyReviewOpen(false); document.getElementById('codeClose').click(); 1");
await sleep(400);
const del = await jpost("/api/workspace/delete", { path: TEMP_PATH });
const readAfter = await jget("/api/workspace/read?path=" + encodeURIComponent(TEMP_PATH));
const wEnd = await watchState();
const panelClosed = (await ev("document.getElementById('codeModal').hidden")) === true;
check("收尾：watch 已关、inbox 已清、临时文件已删（read→400）、面板已关、无未捕获异常",
  wEnd.enabled === false && Array.isArray(wEnd.inbox) && wEnd.inbox.length === 0 &&
  del.status === 200 && readAfter.status === 400 && panelClosed === true && errors.length === 0,
  JSON.stringify({ del: del.status, read: readAfter.status, panelClosed: panelClosed, jsErrors: errors.length }));

console.log("\n== 结果: " + pass + " 通过 / " + fail + " 失败 ==\n");
ws.close();
process.exitCode = fail ? 1 : 0;
