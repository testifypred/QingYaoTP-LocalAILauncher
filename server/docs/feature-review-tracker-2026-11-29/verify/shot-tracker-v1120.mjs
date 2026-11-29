// Temporary verification script (task-22): v1.12.0 tracker enhancements screenshots. Not part of the repo.
import WebSocket from "ws";
import fs from "node:fs";
import path from "node:path";
const BASE = process.argv[2] || "http://127.0.0.1:8099";
const CDP = process.argv[3] || "http://127.0.0.1:9333";
const OUT = process.argv[4];
const CODE = [
  "// 订单折扣计算（v1.12.0 截图样例，含 2–3 个明显 bug）",
  "function applyDiscount(items, rate) {",
  "  let total = 0;",
  "  for (let i = 0; i <= items.length; i++) {",
  "    total += items[i].price;",
  "  }",
  "  if (rate > 1) { rate = rate / 100; }",
  "  const discounted = total - total * rate;",
  "  return discounted.toFixed(2);",
  "}",
  "function summarize(orders) {",
  "  let sum = 0;",
  "  for (const o of orders) {",
  "    sum += applyDiscount(o.items, o.rate);",
  "  }",
  "  return { count: orders.length, sum };",
  "}",
  "const data = [",
  "  { items: [{ price: 100 }, { price: 50 }], rate: 0.1 },",
  "  { items: [{ price: 20 }], rate: 120 },",
  "];",
  "console.log(summarize(data));",
].join("\n");
const list = await (await fetch(CDP + "/json/list")).json();
const page = list.find((t) => t.type === "page" && String(t.url).startsWith(BASE.replace(/\/$/, "")));
if (!page) { console.log("no page at base"); process.exit(2); }
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r) => ws.on("open", r));
let id = 0; const pend = new Map(); const errors = [];
ws.on("message", (raw) => { const m = JSON.parse(raw.toString()); if (m.method === "Runtime.exceptionThrown") errors.push(String(m.params?.exceptionDetails?.text || "err").slice(0, 120)); if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } });
const send = (m, p = {}) => new Promise((res) => { const i = ++id; pend.set(i, res); ws.send(JSON.stringify({ id: i, method: m, params: p })); });
const ev = async (e) => { const r = await send("Runtime.evaluate", { expression: e, returnByValue: true, awaitPromise: true }); if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description || "eval failed"); return r.result?.result?.value; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const shot = async (name) => { const r = await send("Page.captureScreenshot", { format: "png" }); const f = path.join(OUT, name); fs.writeFileSync(f, Buffer.from(r.result.data, "base64")); console.log("shot -> " + f); };
const barState = () => ev("(() => { const b=document.getElementById('cwReadBar'); const box=document.getElementById('cwTrackBox'); const tip=document.getElementById('cwTrackTip'); return JSON.stringify({ bar: !!b && !b.hidden, title: (document.getElementById('cwReadTitle')||{}).textContent||'', est: (document.getElementById('cwReadEst')||{}).textContent||'', count: (document.getElementById('cwReadCount')||{}).textContent||'', paused: !!b && b.classList.contains('paused'), box: !!box && box.classList.contains('on'), heat: document.querySelectorAll('#codeModal .cwReadDone').length, tip: !!tip && tip.style.display === 'block', tipText: tip ? (tip.textContent||'').slice(0,120) : '' }); })()").then((s) => JSON.parse(s));
fs.mkdirSync(OUT, { recursive: true });
await send("Page.enable"); await send("Runtime.enable");
await send("Page.reload", { ignoreCache: true });
await sleep(3500);
await ev("(() => { ['firstModal','readmeModal'].forEach((x) => { const el = document.getElementById(x); if (el) el.hidden = true; }); return 1; })()");
await ev("document.getElementById('codeBtn').click()");
for (let i = 0; i < 40; i++) { await sleep(200); if (await ev("!document.getElementById('codeModal').hidden")) break; }
await sleep(1200); // let openCodePanel async file-open settle (avoid race seen in probe-read-tracker)
await ev("cwApplyReviewOpen(true)");
await sleep(300);
await ev("(() => { cwEnsureEditor(); cwCM.setValue(" + JSON.stringify(CODE) + "); cwCM.clearHistory(); cwCM.refresh(); cwCM.setCursor({line:0,ch:0}); cwTrackReset(); return cwCM.lineCount(); })()");
await sleep(300);
const out = {};

// ---------- track-6-metrics: read stage with 已读 n/10 · 约剩 ns · 已发现 N ----------
await ev("cwTrack.t0 = Date.now() - 21000; 1");
for (const it of [[1,""],[2,""],[3,"第 3 行：total 初始化后若循环不执行则返回 0，逻辑上没问题"],[4,"第 4 行：i <= items.length 导致越界访问 items[items.length]"],[5,""],[6,"第 6 行：越界时 items[i] 为 undefined，.price 会抛 TypeError"],[7,""]]) {
  await ev("cwTrackProgress({ phase: 'read', line: " + it[0] + ", endLine: " + it[0] + ", note: " + JSON.stringify(it[1]) + " })");
}
await sleep(500);
out.metrics = await barState();
await shot("track-6-metrics.png");

// ---------- track-5-heat: findings -> heatmap + hover tip ----------
for (let i = 8; i <= 10; i += 1) {
  await ev("cwTrackProgress({ phase: 'read', line: " + i + ", endLine: " + i + ", note: " + JSON.stringify(i === 9 ? "第 9 行：toFixed(2) 返回字符串，后续参与加法会隐式转换" : "") + " })");
}
await sleep(300);
await ev("cwTrackProgress({ phase: 'findings' })");
await sleep(600);
out.heat = await barState();
await ev("(() => { const cm = cwCM; const coords = cm.charCoords({ line: 3, ch: 4 }, 'window'); cwTrackTipShow(coords, cwTrack.reviewed.get(4) || '第 4 行：i <= items.length 导致越界访问'); return 1; })()");
await sleep(300);
out.heatTip = await barState();
await shot("track-5-heat.png");

// ---------- track-7-paused: follow=false -> paused title + dashed border ----------
await ev("cwTrackReset(); cwTrack.t0 = Date.now() - 12000; cwTrackProgress({ phase: 'read', line: 4, endLine: 4, note: '第 4 行：i <= items.length 导致越界访问 items[items.length]' }); cwTrack.follow = false; cwTrackPaint(); 1");
await sleep(400);
out.paused = await barState();
await shot("track-7-paused.png");

await ev("cwTrackReset(); document.getElementById('codeModal').hidden = true; 1");
out.errors = errors.slice(0, 3);
fs.writeFileSync(path.join(OUT, "track-enhanced-states.json"), JSON.stringify(out, null, 1));
console.log("STATES " + JSON.stringify(out, null, 1));
ws.close();
