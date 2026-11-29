// Temporary verification script (task-20): real-model SSE progress stats after regex fix. Not part of the repo.
import fs from "node:fs";
import path from "node:path";
const BASE = process.argv[2] || "http://127.0.0.1:8099";
const OUT = process.argv[3];
const SUFFIX = process.argv[4] || "sse-real-review-r2";
const CODE = [
  "// 订单折扣计算（v1.11.3 真实审查用样例，含 2–3 个明显 bug）",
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
  "// 尾部备注：测试 24 行",
].join("\n");
const lineCount = CODE.split("\n").length;
const st = await (await fetch(BASE + "/api/state")).json();
const token = String(st.localToken || "");
console.log("state: loaded=" + st.loaded + " ctx=" + st.context + " tokenLen=" + token.length + " codeLines=" + lineCount);
if (!token) { console.log("no local token"); process.exit(2); }
const t0 = Date.now();
const r = await fetch(BASE + "/api/code/review/stream", {
  method: "POST",
  headers: { "content-type": "application/json", "x-local-token": token },
  body: JSON.stringify({ code: CODE, lang: "js", file: "probe-track.js", intent: "审查这段代码", lineCount }),
});
console.log("HTTP " + r.status + " content-type=" + r.headers.get("content-type"));
const rawLines = [];
const events = [];
const deltas = [];
let buf = "";
const dec = new TextDecoder();
const reader = r.body.getReader();
let metaAt = 0, findingsAt = 0, doneAt = 0;
for (;;) {
  const step = await reader.read();
  if (step.done) break;
  buf += dec.decode(step.value, { stream: true });
  let cut;
  while ((cut = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, cut);
    buf = buf.slice(cut + 1);
    rawLines.push(line);
    if (!line.startsWith("data:")) continue;
    const raw = line.slice(5).trim();
    if (!raw) continue;
    let ev = null;
    try { ev = JSON.parse(raw); } catch { continue; }
    events.push(ev);
    const now = Date.now() - t0;
    if (ev.type === "meta" && !metaAt) metaAt = now;
    if (ev.type === "findings" && !findingsAt) findingsAt = now;
    if (ev.type === "done") doneAt = now;
    if (ev.type === "delta") deltas.push(String(ev.text || ""));
  }
}
const progress = events.filter((e) => e.type === "progress");
const reads = progress.filter((e) => e.phase === "read");
const findingsHB = progress.filter((e) => e.phase === "findings");
const readLines = reads.map((e) => Number(e.line) || 0).filter((n) => n > 0);
const withNote = reads.filter((e) => String(e.note || "").trim().length > 0);
const noNote = reads.filter((e) => String(e.note || "").trim().length === 0);
const idxOf = (pred) => events.findIndex(pred);
const stats = {
  codeLines: lineCount,
  totalEvents: events.length,
  deltaCount: deltas.length,
  progressTotal: progress.length,
  readCount: reads.length,
  findingsHeartbeats: findingsHB.length,
  lineMin: readLines.length ? Math.min(...readLines) : null,
  lineMax: readLines.length ? Math.max(...readLines) : null,
  distinctReadLines: [...new Set(readLines)].sort((a, b) => a - b),
  readWithNote: withNote.length,
  readWithoutNote: noNote.length,
  metaToFindingsSec: findingsAt && metaAt ? Number(((findingsAt - metaAt) / 1000).toFixed(1)) : null,
  totalSec: doneAt ? Number((doneAt / 1000).toFixed(1)) : null,
  eventOrder: { meta: idxOf((e) => e.type === "meta"), phase: idxOf((e) => e.type === "phase"), findings: idxOf((e) => e.type === "findings"), done: idxOf((e) => e.type === "done"), firstRead: idxOf((e) => e.type === "progress" && e.phase === "read"), lastProgress: events.map((e) => e.type).lastIndexOf("progress") },
  readSamples: reads.slice(0, 12).map((e) => ({ line: e.line, endLine: e.endLine, note: String(e.note || "").slice(0, 50) })),
};
const ws = JSON.stringify(stats, null, 1);
console.log("STATS " + ws);
fs.writeFileSync(path.join(OUT, SUFFIX + ".txt"), rawLines.join("\n") + "\n", "utf8");
fs.writeFileSync(path.join(OUT, SUFFIX + "-stats.json"), ws + "\n", "utf8");
fs.writeFileSync(path.join(OUT, SUFFIX + "-deltas.txt"), deltas.join(""), "utf8");
if (reads.length === 0) {
  const sample = events.filter((e) => e.type === "progress").slice(0, 6);
  console.log("NO-READ: progress samples=" + JSON.stringify(sample));
  console.log("NO-READ: delta head200=" + deltas.join("").slice(0, 200).replace(/\n/g, " | "));
}
