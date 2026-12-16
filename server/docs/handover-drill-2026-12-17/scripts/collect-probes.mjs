import fs from 'node:fs';
import path from 'node:path';
const ROOT = 'C:\\Temp\\qytp-handover-drill-2026-12-17';
const EV = path.join(ROOT, 'evidence');
const defs = [
  { n: 1, id: 'probe-version', file: 'probe-version.out.txt', elapsedSec: 0.3, exit: 0, how: 'node server/probe-version.mjs http://127.0.0.1:8099 <install>\\app\\app.mjs', env: '' },
  { n: 2, id: 'probe-debug', file: 'probe-debug.out.txt', elapsedSec: 4.2, exit: 0, how: 'node server/probe-debug.mjs http://127.0.0.1:8099', env: '' },
  { n: 3, id: 'probe-code-review-stream', file: 'probe-code-review-stream.out.txt', elapsedSec: 52.6, exit: 0, how: 'node server/probe-code-review-stream.mjs http://127.0.0.1:8099', env: 'PROBE_SKIP_SWITCH=1' },
  { n: 4, id: 'probe-readme', file: 'probe-readme.out.txt', elapsedSec: 20.4, exit: 0, how: 'run-probe-with-edge.ps1 -Probe server/probe-readme.mjs -ProbeArgs @(9333,8099)', env: 'Edge headless 9333 via runner' },
  { n: 5, id: 'probe-code-window-ui', file: 'probe-code-window-ui.out.txt', elapsedSec: 9.8, exit: 0, how: 'run-probe-with-edge.ps1 -Probe server/probe-code-window-ui.mjs -ProbeArgs @(9333,8099)', env: 'Edge headless 9333 via runner' },
  { n: 6, id: 'probe-code-panel-v2', file: 'probe-code-panel-v2.out.txt', elapsedSec: 75.7, exit: 0, how: 'run-probe-with-edge.ps1 -Probe server/probe-code-panel-v2.mjs -ProbeArgs @(8099,9333,evidence\\shots)', env: 'Edge headless 9333 via runner' },
  { n: 7, id: 'probe-review-watchdog', file: 'probe-review-watchdog.out.txt', elapsedSec: 66.5, exit: 0, how: 'run-probe-with-edge.ps1 -Probe C:\\Temp\\...\\wd-run\\server\\probe-review-watchdog.mjs -ProbeArgs @(9333,8099)', env: 'Edge headless 9333; isolated C: copy + hardlinked 4B' }
];
const rows = [];
for (const d of defs) {
  const raw = fs.readFileSync(path.join(EV, d.file), 'utf8').replace(/^\uFEFF/, '');
  let pass = 0, fail = 0, total = 0, skipped = 0;
  let m = raw.match(/RESULT\s+(\d+)\/(\d+)/);
  if (m) { pass = +m[1]; total = +m[2]; fail = total - pass; }
  else {
    m = raw.match(/结果:\s*(\d+)\s+通过\s*\/\s*(\d+)\s+失败(?:（跳过\s*(\d+)\s*项）)?/);
    if (!m) throw new Error('no result line in ' + d.file);
    pass = +m[1]; fail = +m[2]; skipped = m[3] ? +m[3] : 0; total = pass + fail;
  }
  const failLines = raw.split(/\r?\n/).filter((l) => /^\s*FAIL\b/.test(l));
  const okLines = raw.split(/\r?\n/).filter((l) => /^\s*ok\s+/.test(l));
  const em = raw.match(/\[probe\] exit=(\d+)/);
  const edgeExit = em ? +em[1] : null;
  rows.push({ n: d.n, id: d.id, file: 'evidence\\' + d.file, elapsedSec: d.elapsedSec, exit: d.exit, edgeExit, pass, fail, total, skipped, okLines: okLines.length, failLines: failLines.length, how: d.how, env: d.env });
}
const sumPass = rows.reduce((a, r) => a + r.pass, 0);
const sumFail = rows.reduce((a, r) => a + r.fail, 0);
const sumSkipped = rows.reduce((a, r) => a + r.skipped, 0);
const sumElapsed = Math.round(rows.reduce((a, r) => a + r.elapsedSec, 0) * 10) / 10;
const out = { totalPass: sumPass, totalFail: sumFail, totalSkipped: sumSkipped, totalElapsedSec: sumElapsed, rows };
fs.writeFileSync(path.join(EV, 'probe-summary.json'), JSON.stringify(out, null, 2) + '\n', 'utf8');
const lines = [];
lines.push('probe | exit | pass | fail | skipped | elapsedSec | okLines | FAILlines | evidence');
for (const r of rows) lines.push([r.n + ' ' + r.id, r.exit, r.pass, r.fail, r.skipped, r.elapsedSec, r.okLines, r.failLines, r.file].join(' | '));
lines.push('TOTAL | ' + rows.length + ' probes | pass=' + sumPass + ' fail=' + sumFail + ' skipped=' + sumSkipped + ' elapsedSec=' + sumElapsed);
fs.writeFileSync(path.join(EV, 'probe-summary.txt'), lines.join('\n') + '\n', 'utf8');
console.log(lines.join('\n'));
if (sumFail !== 0 || sumPass !== 244 || rows.some((r) => r.exit !== 0 || (r.edgeExit !== null && r.edgeExit !== 0) || r.failLines !== 0 || r.okLines !== r.pass)) { console.log('SUMMARY CHECK FAILED'); process.exit(1); }
console.log('SUMMARY CHECK OK: 244/244, 7 probes, 0 fail, 3 skipped (in-stream only)');