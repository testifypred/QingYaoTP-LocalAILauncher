// Temporary diagnosis (task-19): why does probe-review-scroll see zero geometry after probe-read-tracker?
import WebSocket from "ws";
const BASE = process.argv[2] || "http://127.0.0.1:8099";
const CDP = process.argv[3] || "http://127.0.0.1:9333";
const list = await (await fetch(CDP + "/json/list")).json();
const page = list.find((t) => t.type === "page" && String(t.url).startsWith(BASE.replace(/\/$/, "")));
if (!page) { console.log("no page"); process.exit(2); }
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r) => ws.on("open", r));
let id = 0; const pend = new Map();
ws.on("message", (raw) => { const m = JSON.parse(raw.toString()); if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } });
const send = (m, p = {}) => new Promise((res) => { const i = ++id; pend.set(i, res); ws.send(JSON.stringify({ id: i, method: m, params: p })); });
const ev = async (e) => { const r = await send("Runtime.evaluate", { expression: e, returnByValue: true, awaitPromise: true }); if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description || "eval failed"); return r.result?.result?.value; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
await send("Page.enable"); await send("Runtime.enable");
await send("Page.reload", { ignoreCache: true });
await sleep(3500);
await ev("(() => { ['firstModal','readmeModal'].forEach((x) => { const el = document.getElementById(x); if (el) el.hidden = true; }); return 1; })()");
await ev("document.getElementById('codeBtn').click()");
for (let i = 0; i < 30; i++) { await sleep(200); if (await ev("!document.getElementById('codeModal').hidden")) break; }
// mimic probe-read-tracker tail
await ev("(() => { cwEnsureEditor(); cwCM.setValue(['function a(){return 1}','function b(){return 2}'].join(String.fromCharCode(10))); cwApplyReviewOpen(true); cwTrackProgress({phase:'read',line:3}); cwTrackReset(); cwApplyReviewOpen(false); document.getElementById('codeClose').click(); return 1; })()");
for (let i = 0; i < 20; i++) { await sleep(100); if (await ev("document.getElementById('codeModal').hidden")) break; }
await sleep(800);
const dump = (tag) => ev("(() => {" +
  " const m=document.getElementById('codeModal'); const p=document.getElementById('cwReviewPanel'); const b=document.getElementById('cwReviewBody'); const th=document.getElementById('cwThink'); const pre=document.getElementById('cwThinkText'); const body=m.querySelector('.cwBody');" +
  " const rect=(el)=>{ if(!el) return null; const r=el.getBoundingClientRect(); return {w:Math.round(r.width),h:Math.round(r.height)}; };" +
  " return JSON.stringify({tag:'" + tag + "', codeModalHidden:m.hidden, codeModalDisplay:getComputedStyle(m).display, codeModalStyle:m.getAttribute('style'), panelHidden:p.hidden, panelStyle:p.getAttribute('style'), panelDisplay:getComputedStyle(p).display, bodyRect:rect(body), bodyDisplay:getComputedStyle(body).display, reviewBodyRect:rect(b), reviewBodyDisplay:getComputedStyle(b).display, reviewBodyScrollH:b?b.scrollHeight:-1, thinkHidden:th.hidden, thinkOpen:th.open, thinkDisplay:getComputedStyle(th).display, thinkRect:rect(th), preRect:rect(pre), preScrollH:pre?pre.scrollHeight:-1, children:b?b.children.length:-1, cwDirty: typeof cwDirty!=='undefined'?cwDirty:'?', modalZ:getComputedStyle(m).zIndex});" +
"})()");
const a = JSON.parse(await dump("after-tracker"));
console.log("A_AFTER_TRACKER " + JSON.stringify(a, null, 1));
// mimic probe-review-scroll pageSetup
await ev("(() => { const modal=document.querySelector('#codeModal'); modal.hidden=false; modal.style.cssText='display:block;position:fixed;left:0;top:0;width:900px;height:600px;z-index:99999;background:#fff'; const panel=document.querySelector('#cwReviewPanel'); panel.style.cssText='display:flex;flex-direction:column;height:420px;width:360px'; const think=document.querySelector('#cwThink'); think.hidden=false; think.open=true; document.querySelector('#cwThinkText').style.cssText='max-height:120px;overflow:auto'; cwThinkBegin('测试审查思路'); return 1; })()");
await sleep(300);
const b = JSON.parse(await dump("after-setup"));
console.log("B_AFTER_SETUP " + JSON.stringify(b, null, 1));
// add 5 rows and measure
const c = await ev("(() => { for (let i=0;i<5;i++) cwThinkAppend('第 ' + i + ' 行：这是一段测试审查思路文本。\\n'); const body=document.querySelector('#cwReviewBody'); const pre=document.querySelector('#cwThinkText'); return JSON.stringify({bodyScrollH:body.scrollHeight, bodyClientH:body.clientHeight, preScrollH:pre.scrollHeight, preClientH:pre.clientHeight}); })()");
console.log("C_AFTER_APPEND " + c);
ws.close();
