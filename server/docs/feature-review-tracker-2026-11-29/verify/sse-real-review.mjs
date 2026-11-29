// Temporary evidence script (task-19): real-model SSE review progress stats. Not part of the repo.
import fs from "node:fs";
import path from "node:path";
const BASE = process.argv[2] || "http://127.0.0.1:8099";
const OUT = process.argv[3];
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
const stats = {
  codeLines: lineCount,
  totalEvents: events.length,
  deltaCount: deltas.length,
  progressTotal: progress.length,
  readCount: reads.length,
  findingsHeartbeats: findingsHB.length,
  lineMin: readLines.length ? Math.min(...readLines) : null,
  lineMax: readLines.length ? Math.max(...readLines) : null,
  readWithNote: withNote.length,
  readWithoutNote: noNote.length,
  secondsMetaToFindings: findingsAt && metaAt ? Number(((findingsAt - metaAt) / 1000).toFixed(1)) : null,
  secondsTotal: doneAt ? Number((doneAt / 1000).toFixed(1)) : null,
  readSamples: reads.slice(0, 8).map((e) => ({ line: e.line, endLine: e.endLine, note: String(e.note || "").slice(0, 60), lineCount: e.lineCount })),
};
const ws = JSON.stringify(stats, null, 1);
console.log("STATS " + ws);
fs.writeFileSync(path.join(OUT, "sse-real-review.txt"), rawLines.join("\n") + "\n", "utf8");
fs.writeFileSync(path.join(OUT, "sse-real-review-stats.json"), ws + "\n", "utf8");
fs.writeFileSync(path.join(OUT, "sse-real-review-deltas.txt"), deltas.join(""), "utf8");
console.log("--- delta preview ---");
const joined = deltas.join("");
console.log(joined.slice(0, 400).replace(/\n/g, " | ") + " ...");
console.log("delta total chars=" + joined.length);
