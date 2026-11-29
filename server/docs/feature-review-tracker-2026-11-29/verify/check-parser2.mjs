// Temporary analysis (task-19): verify escape damage and simulate corrected parser.
import fs from "node:fs";
const APP = process.argv[2];
const DELTAS = process.argv[3];
const lines = fs.readFileSync(APP, "utf8").split("\n");
console.log("=== app.mjs lines with 读至 / mIssue / mRead ===");
lines.forEach((l, i) => { if (l.includes("读至") || l.includes("mIssue") || l.includes("mRead") || l.includes("trackParseRow")) console.log((i + 1) + ": " + l.trim()); });
console.log("=== suspicious literal escape losses (s* / d+ / .  patterns in regex-ish lines) ===");
lines.forEach((l, i) => { if (/\/(\^|.*)s\*/.test(l) && /regex|test\(|\.exec\(/.test(l)) console.log((i + 1) + ": " + l.trim()); });
const txt = fs.readFileSync(DELTAS, "utf8");
const rows = txt.split("\n").map((r) => r.trim()).filter((r) => r.startsWith("-"));
const reRead = /^-\s*读至第\s*(\d+)\s*行/;
const reIssue = /^-\s*第\s*(\d+)\s*(?:[~～–—-]\s*(\d+))?\s*行\s*[:：]?\s*(.*)$/;
const reads = [], issues = [];
for (const t of rows) {
  const mr = reRead.exec(t);
  if (mr) { reads.push(Number(mr[1])); continue; }
  const mi = reIssue.exec(t);
  if (mi) issues.push({ from: Number(mi[1]), to: Number(mi[2] || mi[1]), note: String(mi[3] || "").slice(0, 50) });
}
const keys = new Set();
for (const n of reads) keys.add(n + ":" + n);
for (const it of issues) keys.add(it.from + ":" + it.to);
console.log("=== corrected-regex simulation ===");
console.log(JSON.stringify({ rows: rows.length, readMarkers: reads, readMarkerCount: reads.length, issueRows: issues.length, uniqueProgressKeys: keys.size, firstIssues: issues.slice(0, 3) }, null, 1));
