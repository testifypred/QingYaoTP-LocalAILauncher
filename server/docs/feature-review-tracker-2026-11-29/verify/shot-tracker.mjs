// Temporary verification script (task-17): screenshots of #cwReadBar + #cwTrackBox. Not part of the repo.
import WebSocket from "ws";
import fs from "node:fs";
import path from "node:path";
const BASE = process.argv[2] || "http://127.0.0.1:8099";
const CDP = process.argv[3] || "http://127.0.0.1:9333";
const OUT = process.argv[4];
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
const page = list.find((t) => t.type === "page" && String(t.url).startsWith(BASE.replace(/\/$/, "")));
if (!page) { console.log("no page at base"); process.exit(2); }
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r) => ws.on("open", r));
let id = 0; const pend = new Map(); const errors = [];
ws.on("message", (raw) => { const m = JSON.parse(raw.toString()); if (m.method === "Runtime.exceptionThrown") errors.push(String(m.params?.exceptionDetails?.text || "err").slice(0, 120)); if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } });
const send = (m, p = {}) => new Promise((res) => { const i = ++id; pend.set(i, res); ws.send(JSON.stringify({ id: i, method: m, params: p })); });
const ev = async (e) => { const r = await send("Runtime.evaluate", { expression: e, returnByValue: true, awaitPromise: true }); if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description || "eval failed"); return r.result?.result?.value; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
fs.mkdirSync(OUT, { recursive: true });
await send("Page.enable"); await send("Runtime.enable");
await send("Page.reload", { ignoreCache: true });
await sleep(3500);
await ev("(() => { ['firstModal','readmeModal'].forEach((x) => { const el = document.getElementById(x); if (el) el.hidden = true; }); return 1; })()");
// user flow: click 代码 button to open panel
await ev("document.getElementById('codeBtn').click()");
for (let i = 0; i < 30; i++) { await sleep(300); if (await ev("!document.getElementById('codeModal').hidden")) break; }
await ev("cwApplyReviewOpen(true)");
await sleep(400);
await ev("(() => { cwEnsureEditor(); cwCM.setValue(" + JSON.stringify(CODE) + "); cwCM.clearHistory(); cwCM.refresh(); cwCM.setCursor({ line: 0, ch: 0 }); return cwCM.lineCount(); })()");
await sleep(400);
const bar = () => ev("(() => { const b=document.getElementById('cwReadBar'); const t=document.getElementById('cwReadTitle'); const s=document.getElementById('cwReadSeg'); const c=document.getElementById('cwReadCode'); const i=document.getElementById('cwReadIssueText'); const box=document.getElementById('cwTrackBox'); return JSON.stringify({ bar: !!b && !b.hidden, title: t?t.textContent:'', seg: s?s.textContent:'', code: c?c.textContent:'', issue: i?i.textContent:'', box: !!box && box.classList.contains('on'), top: box ? Math.round(box.getBoundingClientRect().top) : -1, boxH: box ? Math.round(box.getBoundingClientRect().height) : -1 }); })()").then((x) => JSON.parse(x));
const steps = [
  ["track-1", "{ phase: 'read', line: 3 }"],
  ["track-2", "{ phase: 'read', line: 7, note: '循环条件 i <= list.length 会越界访问 list[i]' }"],
  ["track-3", "{ phase: 'read', line: 3, endLine: 5 }"],
  ["track-4", "{ phase: 'findings' }"],
];
console.log("panelOpen=" + (await ev("!document.getElementById('codeModal').hidden")) + " inner=" + (await ev("window.innerWidth + 'x' + window.innerHeight")));
for (const [name, arg] of steps) {
  await ev("cwTrackProgress(" + arg + ")");
  await sleep(450);
  const st = await bar();
  const r = await send("Page.captureScreenshot", { format: "png" });
  const file = path.join(OUT, name + ".png");
  fs.writeFileSync(file, Buffer.from(r.result.data, "base64"));
  console.log(name + " -> " + file + "  state=" + JSON.stringify(st));
}
await ev("cwTrackReset(); cwApplyReviewOpen(false); document.getElementById('codeModal').hidden = true; 1");
console.log("errors=" + JSON.stringify(errors.slice(0, 3)));
ws.close();
