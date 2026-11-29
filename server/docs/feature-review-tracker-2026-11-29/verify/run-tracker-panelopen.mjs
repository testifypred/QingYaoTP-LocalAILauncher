// Temporary helper (task-17): open #codeModal like a user, then run probe-read-tracker unchanged.
import WebSocket from "ws";
import { spawnSync } from "node:child_process";
const BASE = process.argv[2] || "http://127.0.0.1:8099";
const CDP = process.argv[3] || "http://127.0.0.1:9333";
const PROBE = process.argv[4] || "probe-read-tracker.mjs";
const list = await (await fetch(CDP + "/json/list")).json();
const page = list.find((t) => t.type === "page" && String(t.url).startsWith(BASE.replace(/\/$/, "")));
if (!page) { console.log("no page at base"); process.exit(2); }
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
// user flow: click the 代码 button to actually open #codeModal
await ev("document.getElementById('codeBtn').click()");
for (let i = 0; i < 40; i++) { await sleep(250); if (await ev("!document.getElementById('codeModal').hidden")) break; }
console.log("pre-open: codeModal hidden=" + (await ev("document.getElementById('codeModal').hidden")) + " reviewPanel hidden=" + (await ev("document.getElementById('cwReviewPanel').hidden")));
const res = spawnSync(process.execPath, [PROBE, BASE, CDP], { stdio: "inherit", cwd: process.cwd() });
console.log("probe exit=" + res.status);
ws.close();
process.exit(res.status === 0 ? 0 : 1);
