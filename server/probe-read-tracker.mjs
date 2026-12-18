/**
 * 审查进度追踪探针（CDP UI，确定性；不需要真模型）
 *
 *   node probe-read-tracker.mjs [base] [cdp] [shotDir]
 *
 * 覆盖 v1.11.3「AI 正在读」追踪框 + 底栏浮条：
 *  A) 初始隐藏；B) progress(read) → 浮条出现、标题/段号/该行代码/问题文案正确；
 *  C) 行号前进 → 追踪框下移（top 单调增加）；D) 区间 20–24 → 标题带范围；
 *  E) 说明文案 → 「发现的问题」显示；F) findings 心跳 → 「正在整理审查结论」；
 *  G) hide / reset / cwResetReviewView 都能收干净；
 *  H) 不污染既有 DOM：不改 #cwReviewState、不动 .cwLine* 统计、不改 #cwReviewBody 滚动位置；
 *  I) 全程无未捕获 JS 异常；收尾还原。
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

const barState = () => ev("(() => { const b = document.getElementById('cwReadBar'); const box = document.getElementById('cwTrackBox'); return JSON.stringify({ bar: !!b && !b.hidden, title: (document.getElementById('cwReadTitle')||{}).textContent||'', seg: (document.getElementById('cwReadSeg')||{}).textContent||'', code: (document.getElementById('cwReadCode')||{}).textContent||'', issue: (document.getElementById('cwReadIssueText')||{}).textContent||'', box: !!box && box.classList.contains('on'), top: box ? Math.round(box.getBoundingClientRect().top) : -1, boxH: box ? Math.round(box.getBoundingClientRect().height) : -1 }); })()").then((s) => JSON.parse(s));

console.log("\n== 审查进度追踪探针 · " + BASE + " ==");
// ---------- 前置：打开代码面板并准备编辑器 ----------
await ev("document.getElementById('codeBtn').click()");
for (let i = 0; i < 30; i++) { if (await ev("!document.getElementById('codeModal').hidden")) break; await sleep(200); }
await ev("cwApplyReviewOpen(true)");
check("代码面板已打开", (await ev("!document.getElementById('codeModal').hidden")) === true);
// 打开面板是异步的（cwLoadLangs → cwLoadList → 自动打开上次文件），会晚一步覆盖编辑器：
// 这里先等列表就绪，再写测试代码并校验行数；被覆盖就重写（最多 10 次），消除 flaky。
await waitFor(async () => (await ev("!!document.getElementById('cwList') && (document.querySelectorAll('#cwList .cwFile').length > 0 || document.getElementById('cwList').children.length > 0)")) === true, 4000);
let wrote = false;
for (let i = 0; i < 10 && !wrote; i += 1) {
  await ev("(() => { cwEnsureEditor(); cwCM.setValue(" + JSON.stringify(CODE) + "); cwCM.clearHistory(); cwCM.refresh(); return cwCM.lineCount(); })()");
  await sleep(200);
  wrote = (await ev("cwCM && cwCM.lineCount()")) === 10;
}
check("编辑器已载入 10 行测试代码（面板异步加载已就绪）", wrote === true, "lineCount=" + (await ev("cwCM && cwCM.lineCount()")));
const baseline = JSON.parse(await ev("(() => { const n = (c) => document.querySelectorAll('#codeModal .' + c).length; return JSON.stringify({ state: (document.getElementById('cwReviewState')||{}).textContent||'', err: n('cwLineErr'), warn: n('cwLineWarn'), info: n('cwLineInfo'), bodyTop: document.getElementById('cwReviewBody').scrollTop }); })()"));

// ---------- A. 初始隐藏 ----------
await ev("cwTrackReset()");
let st = await barState();
check("A 初始：浮条隐藏、无追踪框", st.bar === false && st.box === false, JSON.stringify({ bar: st.bar, box: st.box }));

// ---------- B. 第一条 read 进度 ----------
await ev("cwTrackProgress({ phase: 'read', line: 3, endLine: 3, note: '' })");
await waitFor(async () => (await barState()).bar === true);
st = await barState();
check("B 浮条出现", st.bar === true);
check("B 标题含「AI 正在读：第 3 行」", /AI 正在读：第 3 行/.test(st.title), st.title);
check("B 段号从第 1 段开始", /第\s*1\s*段/.test(st.seg), st.seg);
check("B 代码内容 = 第 3 行原文", st.code.trim() === CODE.split("\n")[2].trim(), st.code.slice(0, 60));
check("B 无说明时显示「暂无问题」", /暂无问题/.test(st.issue), st.issue);
check("B 追踪框已显示且有高度", st.box === true && st.boxH > 10, "boxH=" + st.boxH + " top=" + st.top);
const top1 = st.top;

// ---------- C. 行号前进 → 框下移 ----------
const scroll1 = Number(await ev("cwCM.getScrollInfo().top")) || 0;
await ev("cwTrackProgress({ phase: 'read', line: 7, endLine: 7, note: '' })");
await waitFor(async () => /第 7 行/.test((await barState()).title));
// 框 top 有 0.16s transition：轮询到「真的动了」再断言，避免读到动画起始帧
const moved = await waitFor(async () => {
  const s = await barState();
  const sc = Number(await ev("cwCM.getScrollInfo().top")) || 0;
  return Math.abs(s.top - top1) >= 20 || Math.abs(sc - scroll1) >= 20;
}, 2500);
st = await barState();
const top2 = st.top;
const scroll2 = Number(await ev("cwCM.getScrollInfo().top")) || 0;
check("C 前进到第 7 行：标题更新", /第 7 行/.test(st.title), st.title);
check("C 段号递增到第 2 段", /第\s*2\s*段/.test(st.seg), st.seg);
check("C 追踪框随进度下移（框 top 变大，或编辑器为保持可见而滚动）", moved === true, "top1=" + top1 + " top2=" + top2 + " scroll=" + scroll1 + "→" + scroll2);

// ---------- D. 问题说明 ----------
await ev("cwTrackProgress({ phase: 'read', line: 7, endLine: 7, note: '循环条件 i <= list.length 会越界访问 list[i]' })");
await sleep(120);
st = await barState();
check("D 说明写进「发现的问题」", /越界访问/.test(st.issue), st.issue.slice(0, 60));
// ---------- D2. 增强：可疑点计数 + 已读/剩余估算 ----------
const extra = JSON.parse(await ev("(() => JSON.stringify({ count: (document.getElementById('cwReadCount')||{}).textContent||'', est: (document.getElementById('cwReadEst')||{}).textContent||'' })) ()"));
check("D2 可疑点计数：已发现 1 个", /已发现\s*1\s*个可疑点/.test(extra.count), extra.count);
check("D2 已读/剩余估算文案（已读 n/总 行 · 约剩 ns）", /已读\s*\d+\/\d+\s*行\s*·\s*约剩\s*\d+s/.test(extra.est), extra.est);

// ---------- E. 区间 ----------
await ev("cwTrackProgress({ phase: 'read', line: 3, endLine: 5, note: '' })");
await waitFor(async () => /第 3–5 行/.test((await barState()).title));
const grew = await waitFor(async () => (await barState()).boxH >= 50, 2500);
st = await barState();
const trackDump = await ev("JSON.stringify(cwTrack)");
check("E 区间标题为「第 3–5 行」", /第 3–5 行/.test(st.title), st.title);
check("E 区间高度覆盖多行（transition 落定后 ≥50px）", grew === true && st.boxH >= 50, "boxH=" + st.boxH + " track=" + String(trackDump).slice(0, 140));

// ---------- E2. 分段审查偏移：段内行号 + offset = 全文行号 ----------
await ev("cwTrack.offset = 10; cwTrackProgress({ phase: 'read', line: 3, endLine: 3, note: '' })");
await waitFor(async () => /第 13 行/.test((await barState()).title));
st = await barState();
check("E2 分段 offset：段内第 3 行 → 全文第 13 行", /第 13 行/.test(st.title), st.title);
await ev("cwTrack.offset = 0; cwTrackProgress({ phase: 'read', line: 3, endLine: 3, note: '' })");
await waitFor(async () => /AI 正在读：第 3 行$/.test((await barState()).title));
st = await barState();
check("E2 offset 复位后回到第 3 行", /^AI 正在读：第 3 行$/.test(st.title), st.title);

// ---------- E3. 增强：暂停跟随 + 点浮条恢复并跳行 ----------
await ev("cwTrack.follow = false; cwTrackPaint(); 1");
st = await barState();
const pausedInfo = JSON.parse(await ev("(() => JSON.stringify({ paused: document.getElementById('cwReadBar').classList.contains('paused') })) ()"));
const pausedBadge = JSON.parse(await ev("(() => { const b=document.getElementById('cwReadPaused'); return JSON.stringify({ shown: !!b && !b.hidden, text: b ? b.textContent.trim() : '' }); }) ()"));
check("E3 暂停跟随时显示「已暂停跟随」小标签", pausedBadge.shown === true && /已暂停跟随/.test(pausedBadge.text), JSON.stringify(pausedBadge));
check("E3 暂停跟随时浮条进入 paused 态", pausedInfo.paused === true, JSON.stringify(pausedInfo));
await ev("document.getElementById('cwReadBar').click(); 1");
const resumed = JSON.parse(await ev("(() => JSON.stringify({ follow: cwTrack.follow === true, cursor: cwCM.getCursor().line, title: (document.getElementById('cwReadTitle')||{}).textContent||'' })) ()"));
check("E3 点浮条恢复跟随", resumed.follow === true, JSON.stringify(resumed));
check("E3 点浮条跳到正在读的行", resumed.cursor === 2, "cursorLine=" + resumed.cursor);

// ---------- F. findings 心跳 ----------
await ev("cwTrackProgress({ phase: 'findings', line: 0, endLine: 0, note: '' })");
await sleep(120);
st = await barState();
check("F 整理阶段文案", /正在整理审查结论/.test(st.title), st.title);
check("F 整理阶段隐藏追踪框", st.box === false, "box=" + st.box);
// ---------- F2. 增强：已读热图 ----------
const heat = JSON.parse(await ev("(() => JSON.stringify({ lines: document.querySelectorAll('#codeModal .cwReadDone').length, tip: getComputedStyle(document.getElementById('cwTrackTip') || document.createElement('div')).display })) ()"));
check("F2 已读热图保留（读过 ≥3 行）", heat.lines >= 3, "heatLines=" + heat.lines);
check("F2 悬停提示默认收起", heat.tip === 'none' || heat.tip === '', "tipDisplay=" + heat.tip);

// ---------- G. hide / reset / cwResetReviewView ----------
await ev("cwTrackHide()");
st = await barState();
check("G cwTrackHide 收起浮条", st.bar === false);
await ev("cwTrackProgress({ phase: 'read', line: 4, endLine: 4, note: '' })");
await sleep(120);
check("G 重新喂进度后浮条又出现", (await barState()).bar === true);
await ev("cwResetReviewView()");
await sleep(120);
st = await barState();
check("G cwResetReviewView 一并清掉浮条与追踪框", st.bar === false && st.box === false, JSON.stringify({ bar: st.bar, box: st.box }));
const heatAfter = Number(await ev("document.querySelectorAll('#codeModal .cwReadDone').length"));
check("G 重置后已读热图被清掉", heatAfter === 0, "heatLines=" + heatAfter);

// ---------- H. 不污染既有 DOM ----------
const after = JSON.parse(await ev("(() => { const n = (c) => document.querySelectorAll('#codeModal .' + c).length; return JSON.stringify({ state: (document.getElementById('cwReviewState')||{}).textContent||'', err: n('cwLineErr'), warn: n('cwLineWarn'), info: n('cwLineInfo'), bodyTop: document.getElementById('cwReviewBody').scrollTop }); })()"));
check("H #cwReviewState 未被追踪器改写", after.state === baseline.state, "before=" + JSON.stringify(baseline.state) + " after=" + JSON.stringify(after.state));
check("H .cwLineErr/Warn/Info 计数不变", after.err === baseline.err && after.warn === baseline.warn && after.info === baseline.info, JSON.stringify(after));
check("H #cwReviewBody 滚动位置不变", Math.abs(after.bodyTop - baseline.bodyTop) <= 1, "before=" + baseline.bodyTop + " after=" + after.bodyTop);

// ---------- I. 无未捕获异常 ----------
check("I 全程无未捕获 JS 异常", errors.length === 0, errors.slice(0, 2).join(" | "));

// ---------- 收尾 ----------
// 先清掉 dirty，避免 closeCodePanel 顺手把测试代码自动保存到真实 workspace 文件
await ev("cwTrackReset(); cwDirty = false; cwApplyReviewOpen(false); document.getElementById('codeClose').click(); 1");
await sleep(400);
check("收尾：面板已关、追踪 UI 已清", (await ev("document.getElementById('codeModal').hidden")) === true);

console.log("\n== 结果: " + pass + " 通过 / " + fail + " 失败 ==\n");
ws.close();
process.exitCode = fail ? 1 : 0;
