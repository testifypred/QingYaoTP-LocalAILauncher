// Temporary evidence script (task-28): export markdown with/without trail. Not part of the repo.
const BASE = process.argv[2] || "http://127.0.0.1:8099";
const st = await (await fetch(BASE + "/api/state")).json();
const token = String(st.localToken || "");
if (!token) { console.log("no token"); process.exit(2); }
const basePayload = {
  kind: "review",
  meta: { file: "demo.js", model: "qwen3-5-4B-Q4_K_M.gguf", at: Date.now() },
  primary: { summary: "本地审查摘要", issues: [{ line: 3, endLine: 3, severity: "error", title: "越界", detail: "d", fix: "f" }] },
  cross: null,
  cloud: null,
  compare3: null,
  challenge: { history: [] },
};
async function exp(payload) {
  const r = await fetch(BASE + "/api/code/review/export", {
    method: "POST",
    headers: { "content-type": "application/json", "x-local-token": token },
    body: JSON.stringify(payload),
  });
  const j = await r.json();
  return { status: r.status, markdown: String(j.markdown || ""), filename: j.filename, bytes: j.bytes };
}
const a = await exp(basePayload);
const trail = [
  { i: 1, line: 3, endLine: 3, note: "", t: 1200 },
  { i: 2, line: 7, endLine: 7, note: "循环条件 i <= list.length 会越界访问 | 需修", t: 3400 },
  { i: 3, line: 3, endLine: 5, note: "", t: 5200 },
];
const b = await exp({ ...basePayload, trail });
const hasSections = (md) => ["## 一、本地审查", "## 二、他人复审", "## 三、云端复审", "## 四、三方对照", "## 五、质询记录", "## 说明"].every((s) => md.includes(s));
const out = {
  withoutTrail: {
    status: a.status, filename: a.filename, bytes: a.bytes,
    hasTrailSection: a.markdown.includes("## 六、审查轨迹"),
    hasOldSixSections: hasSections(a.markdown),
    charLen: a.markdown.length,
  },
  withTrail: {
    status: b.status, filename: b.filename, bytes: b.bytes,
    hasTrailSection: b.markdown.includes("## 六、审查轨迹"),
    hasTrailTableHeader: b.markdown.includes("| # | 行 | 判断 | 用时 |"),
    hasOldSixSections: hasSections(b.markdown),
    escapedPipe: b.markdown.includes("\\|") || b.markdown.includes("\\|"),
    rows: (b.markdown.match(/^\| \d+ \|/gm) || []).length,
    charLen: b.markdown.length,
  },
  deltaBytes: b.bytes - a.bytes,
};
console.log(JSON.stringify(out, null, 1));
console.log("--- withTrail trail section ---");
const i = b.markdown.indexOf("## 六、审查轨迹");
console.log(b.markdown.slice(i, i + 420));
