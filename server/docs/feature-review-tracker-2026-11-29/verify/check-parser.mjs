// Temporary analysis (task-19): why did real SSE emit 0 read progress? Test backend regex offline.
import fs from "node:fs";
const APP = process.argv[2];
const DELTAS = process.argv[3];
const app = fs.readFileSync(APP, "utf8").split("\n");
const lineRead = app.find((l) => l.includes("mRead ="));
const lineIssue = app.find((l) => l.includes("mIssue ="));
console.log("mRead source: " + JSON.stringify(lineRead));
console.log("mIssue source: " + JSON.stringify(lineIssue));
function extract(re) { const a = re.indexOf("/"); const b = re.indexOf(".exec("); return re.slice(a, b); }
const srcRead = extract(lineRead);
const srcIssue = extract(lineIssue);
const reRead = eval(srcRead);
const reIssue = eval(srcIssue);
console.log("reRead=" + reRead + " reIssue=" + reIssue);
const txt = fs.readFileSync(DELTAS, "utf8");
const rows = txt.split("\n");
let hitsRead = 0, hitsIssue = 0;
const sampleRead = [], sampleIssue = [];
for (const row of rows) {
  const t = String(row ?? "").trim();
  if (!t.startsWith("-")) continue;
  if (reRead.test(t)) { hitsRead++; if (sampleRead.length < 5) sampleRead.push(t.slice(0, 80)); }
  if (reIssue.test(t)) { hitsIssue++; if (sampleIssue.length < 5) sampleIssue.push(t.slice(0, 80)); }
}
console.log("rows starting with '-': " + rows.filter((r) => String(r).trim().startsWith("-")).length);
console.log("hitsRead=" + hitsRead + " hitsIssue=" + hitsIssue);
console.log("sampleRead=" + JSON.stringify(sampleRead, null, 1));
console.log("sampleIssue=" + JSON.stringify(sampleIssue, null, 1));
const idx = txt.indexOf("读至");
console.log("读至 context: " + JSON.stringify(txt.slice(Math.max(0, idx - 100), idx + 100)));
