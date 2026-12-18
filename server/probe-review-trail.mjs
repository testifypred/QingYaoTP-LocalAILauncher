/**
 * 审查轨迹 / 回放 / 证据链 探针（CDP UI，确定性；不需要真模型）
 *
 *   node probe-review-trail.mjs [base] [cdp]
 *
 * 覆盖 v1.13.0 CONTRACT §6 A–F：
 *   A) 空态：#cwTrail 隐藏、无轨迹行；
 *   B) 记录：4 条 progress（3 行 / 7 行带 note / 3–5 行区间 / 重复 7 行）→ findings 渲染轨迹面板，
 *      行数 3（按 line:endLine 去重）、表头「审查轨迹（3 段 · x.xs）」、首行格式 01 · 读至第 3 行 · x.xs；
 *   C) 点第 2 条轨迹 → 编辑器光标到第 7 行、该行 .sel、#cwThinkText 存在且可滚位置 ≥0；
 *   D) 回放：▶ 回放 → ■ 停止 → #cwTrackBox.on 出现 → 再点回 ▶ 回放（计时器已清）；
 *   E) 证据链：.cwIssueTrace「依据」→ 对应轨迹行 .sel + toast 含「依据」；越界 issue → toast 含「最近依据」；
 *   F) cwResetReviewView()：面板隐藏、轨迹行/数据清空、.cwLine* 计数 0、#cwReviewState 与基线一致；
 *   另：前置（打开代码面板 + 载入 10 行测试代码）、收尾（cwTrailStop + cwDirty=false + 关面板）、全程无未捕获异常。
 */
import WebSocket from "ws";

const BASE = process.argv[2] || "http://127.0.0.1:8099";
const CDP = process.argv[3] || "http://127.0.0.1:9333";
const PORT = new URL(BASE).port || "8099";

let pass = 0, fail = 0;
const check = (n, c, d = "") => { if (c) { pass++; console.log("ok   " + n + (d ? "  [" + d + "]" : "")); } else { fail++; console.log("FAIL " + n + "  " + d); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** 轮询直到条件成立（避免固定 sleep 踩 CSS transition / 布局抖动） */
async function waitFor(fn, timeout = 2500, interval = 80) {
  const t0 = Date.now();
  for (;;) {
    try { if (await fn()) return true; } catch {}
    if (Date.now() - t0 > timeout) return false;
    await sleep(interval);
  }
}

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

const list = await (await fetch(CDP + "/json/list")).json();
const page = list.find((t) => t.type === "page" && t.url.includes("127.0.0.1:" + PORT));
if (!page) { console.log("no page for " + BASE); process.exit(2); }
const ws = new WebSocket(page.webSocketDebuggerUrl, { perMessageDeflate: false });
await new Promise((r, j) => { ws.once("open", r); ws.once("error", j); });
let id = 0; const pend = new Map();
const errors = [];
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
  if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description || "eval failed");
  return r.result?.result?.value;
};
await send("Runtime.enable");
await send("Page.enable");

/** 轨迹面板状态 */
const trailState = () => ev("(() => {" +
  "  const box = document.getElementById('cwTrail');" +
  "  const rows = [...document.querySelectorAll('#cwTrail .cwTrailRow')].map((r) => ({ i: r.dataset.i, line: r.dataset.line, text: r.textContent, sel: r.classList.contains('sel') }));" +
  "  const head = box && box.querySelector('.cwTrailHead') ? box.querySelector('.cwTrailHead').textContent : '';" +
  "  const play = document.getElementById('cwTrailPlay');" +
  "  return JSON.stringify({ exists: !!box, hidden: box ? box.hidden : null, head, play: play ? play.textContent : '', rows, trailLen: (typeof cwTrack !== 'undefined' && cwTrack.trail ? cwTrack.trail.length : -1) });" +
  "})()").then((s) => JSON.parse(s));

/** 页面 UI 基线（#cwReviewState / 行高亮计数 / 轨迹面板） */
const uiState = () => ev("(() => {" +
  "  const n = (c) => document.querySelectorAll('#codeModal .' + c).length;" +
  "  const box = document.getElementById('cwTrail');" +
  "  return JSON.stringify({ state: (document.getElementById('cwReviewState') || {}).textContent || '', err: n('cwLineErr'), warn: n('cwLineWarn'), info: n('cwLineInfo'), trailHidden: !!box && box.hidden === true, rows: document.querySelectorAll('#cwTrail .cwTrailRow').length });" +
  "})()").then((s) => JSON.parse(s));

console.log("\n== 审查轨迹探针 · " + BASE + " ==");

// ---------- 前置：打开代码面板并准备编辑器 ----------
await ev("document.getElementById('codeBtn').click()");
for (let i = 0; i < 30; i++) { if (await ev("!document.getElementById('codeModal').hidden")) break; await sleep(200); }
await ev("cwApplyReviewOpen(true)");
check("前置：代码面板已打开", (await ev("!document.getElementById('codeModal').hidden")) === true);
// 面板是异步加载的（cwLoadLangs → cwLoadList → 自动打开上次文件），先等列表就绪，再写测试代码并校验行数；被覆盖就重写。
await waitFor(async () => (await ev("!!document.getElementById('cwList') && document.getElementById('cwList').children.length > 0")) === true, 4000);
let wrote = false;
for (let i = 0; i < 10 && !wrote; i += 1) {
  await ev("(() => { cwEnsureEditor(); cwCM.setValue(" + JSON.stringify(CODE) + "); cwCM.clearHistory(); cwCM.refresh(); return cwCM.lineCount(); })()");
  await sleep(200);
  wrote = (await ev("cwCM && cwCM.lineCount()")) === 10;
}
check("前置：编辑器已载入 10 行测试代码", wrote === true, "lineCount=" + (await ev("cwCM && cwCM.lineCount()")));
const baseline = await uiState();

// ---------- A. 空态 ----------
await ev("cwTrackReset()");
await sleep(120);
let st = await trailState();
check("A 空态：reset 后 #cwTrail 隐藏", st.hidden === true, JSON.stringify({ hidden: st.hidden, rows: st.rows.length }));
check("A 空态：无轨迹行 / 数据为空", st.rows.length === 0 && st.trailLen === 0, "rows=" + st.rows.length + " trailLen=" + st.trailLen);

// ---------- B. 记录（4 条 progress → findings 渲染，去重 3 行）----------
await ev("(() => {" +
  "  cwTrackProgress({ phase: 'read', line: 3, endLine: 3, note: '' });" +
  "  cwTrackProgress({ phase: 'read', line: 7, endLine: 7, note: '第 7 行：循环条件 i <= list.length 会越界访问 list[i]' });" +
  "  cwTrackProgress({ phase: 'read', line: 3, endLine: 5, note: '' });" +
  "  cwTrackProgress({ phase: 'read', line: 7, endLine: 7, note: '' });" +
  "  cwTrackProgress({ phase: 'findings' });" +
  "  return 1;" +
  "})()");
await sleep(150);
st = await trailState();
check("B findings 后轨迹面板显示", st.hidden === false && st.exists === true, JSON.stringify({ hidden: st.hidden }));
check("B 表头「审查轨迹（3 段 · x.xs）」", /审查轨迹（3 段 · \d+\.\ds）/.test(st.head), st.head);
check("B 行数 3（重复第 7 行已去重）", st.rows.length === 3, "n=" + st.rows.length);
const row1 = st.rows[0] || {};
check("B 第 1 行格式「01 · 读至第 3 行 · x.xs」", /^01 · 读至第 3 行 · \d+\.\ds$/.test(row1.text || ""), row1.text);
const noteRow = st.rows.find((r) => r.line === "7") || {};
check("B 带 note 的行含判断文本", /越界访问/.test(noteRow.text || "") && /第 7 行/.test(noteRow.text || ""), noteRow.text);
const rangeRow = st.rows.find((r) => r.i === "3") || {};
check("B 区间行显示「3–5」", /3–5/.test(rangeRow.text || ""), rangeRow.text);
check("B 每行 data-i / data-line 齐全", st.rows.every((r) => /^\d+$/.test(r.i) && /^\d+$/.test(r.line)), JSON.stringify(st.rows.map((r) => [r.i, r.line])));

// ---------- C. 点击第 2 条轨迹 → 定位第 7 行 ----------
await ev("document.querySelector('#cwTrail .cwTrailRow[data-i=\\\"2\\\"]').click()");
await sleep(220);
const cState = JSON.parse(await ev("(() => JSON.stringify({" +
  "  cursor: cwCM.getCursor().line," +
  "  sel: (() => { const r = document.querySelector('#cwTrail .cwTrailRow[data-i=\\\"2\\\"]'); return !!r && r.classList.contains('sel'); })()," +
  "  think: !!document.getElementById('cwThinkText')," +
  "  thinkTop: Number((document.getElementById('cwThinkText') || {}).scrollTop) || 0," +
  "  trackLine: cwTrack.line" +
  "})) ()"));
check("C 点第 2 条轨迹 → 光标到第 7 行（0 起始 = 6）", cState.cursor === 6, "cursorLine=" + cState.cursor + " trackLine=" + cState.trackLine);
check("C 该轨迹行进入 .sel 选中态", cState.sel === true);
check("C #cwThinkText 存在且 scrollTop ≥ 0", cState.think === true && cState.thinkTop >= 0, "top=" + cState.thinkTop);

// ---------- D. 回放 ----------
st = await trailState();
check("D 回放按钮初始文案「▶ 回放」", /▶ 回放/.test(st.play || ""), st.play);
await ev("document.getElementById('cwTrailPlay').click()");
const toStop = await waitFor(async () => /■ 停止/.test((await trailState()).play || ""), 1200);
check("D 点回放 → 文案变「■ 停止」", toStop === true, (await trailState()).play);
const boxOn = await waitFor(async () => (await ev("(() => { const b = document.getElementById('cwTrackBox'); return !!(b && b.classList.contains('on')); })()")) === true, 1800);
check("D 回放中追踪框 #cwTrackBox.on 出现", boxOn === true);
await ev("document.getElementById('cwTrailPlay').click()");
const backPlay = await waitFor(async () => /▶ 回放/.test((await trailState()).play || ""), 1500);
check("D 再点一次 → 文案回「▶ 回放」", backPlay === true, (await trailState()).play);
const timerNull = await ev("typeof cwTrailTimer === 'undefined' ? 'na' : (cwTrailTimer === null)");
check("D 回放计时器已清（cwTrailTimer === null）", timerNull === true, String(timerNull));

// ---------- E. 证据链 ----------
await ev("cwIssues = [{ line: 7, endLine: 7, severity: 'warn', title: 't', detail: 'd', fix: 'f' }]; cwRenderIssues(cwIssues); 1");
await sleep(120);
const traceBtn = JSON.parse(await ev("(() => { const b = document.querySelector('.cwIssueTrace'); return JSON.stringify({ n: document.querySelectorAll('.cwIssueTrace').length, text: b ? b.textContent.trim() : '' }); }) ()"));
check("E 问题卡片出现「依据」按钮 .cwIssueTrace", traceBtn.n === 1 && /依据/.test(traceBtn.text), JSON.stringify(traceBtn));
await ev("document.querySelector('.cwIssueTrace').click(); 1");
await sleep(220);
const eSel = JSON.parse(await ev("(() => { const r = document.querySelector('#cwTrail .cwTrailRow.sel'); const ts = document.querySelectorAll('#toasts .toast'); return JSON.stringify({ i: r ? r.dataset.i : '', toast: ts.length ? ts[ts.length - 1].textContent : '' }); }) ()"));
check("E 点「依据」→ 对应轨迹行 .sel（第 7 行 = 第 2 条）", eSel.i === "2", JSON.stringify(eSel));
check("E toast 含「依据：第 7 行」", /依据/.test(eSel.toast || "") && /第 7 行/.test(eSel.toast || ""), eSel.toast);
await ev("cwIssues = [{ line: 999, endLine: 999, severity: 'info', title: 't2', detail: 'd2', fix: 'f2' }]; cwRenderIssues(cwIssues); 1");
await sleep(120);
await ev("document.querySelector('.cwIssueTrace').click(); 1");
await sleep(220);
const toast2 = await ev("(() => { const ts = document.querySelectorAll('#toasts .toast'); return ts.length ? ts[ts.length - 1].textContent : ''; })()");
check("E 越界 issue（line 999）→ toast 含「最近依据」", /最近依据/.test(toast2 || ""), toast2);

// ---------- F. 清理（cwResetReviewView）----------
await ev("cwResetReviewView(); 1");
await sleep(180);
const f = await uiState();
const fTrail = await trailState();
check("F reset 后 #cwTrail 隐藏", f.trailHidden === true, JSON.stringify({ hidden: f.trailHidden }));
check("F reset 后轨迹行 / 数据清空", f.rows === 0 && fTrail.trailLen === 0, "rows=" + f.rows + " trailLen=" + fTrail.trailLen);
check("F reset 后 .cwLineErr/Warn/Info 计数 0", f.err === 0 && f.warn === 0 && f.info === 0, JSON.stringify({ err: f.err, warn: f.warn, info: f.info }));
check("F #cwReviewState 与基线一致", f.state === baseline.state, "before=" + JSON.stringify(baseline.state) + " after=" + JSON.stringify(f.state));
check("F 全程无未捕获 JS 异常", errors.length === 0, errors.slice(0, 2).join(" | "));

// ---------- 收尾 ----------
// 先停回放计时器 + 清 dirty，避免 closeCodePanel 顺手把测试代码自动保存到真实 workspace 文件
await ev("cwTrailStop(); cwTrackReset(); cwDirty = false; cwApplyReviewOpen(false); document.getElementById('codeClose').click(); 1");
await sleep(400);
check("收尾：代码面板已关、轨迹 UI 已清", (await ev("document.getElementById('codeModal').hidden")) === true);

console.log("\n== 结果: " + pass + " 通过 / " + fail + " 失败 ==\n");
ws.close();
process.exitCode = fail ? 1 : 0;
