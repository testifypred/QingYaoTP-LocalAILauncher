/**
 * 首装模型目录（modelDir）引导探针
 *
 *   node probe-model-dir.mjs [base] [cdp]
 *
 * 覆盖：
 *  A) GET /api/model-dir：当前目录、config.ini 状态、候选目录（只读顶层、排除 mmproj）；
 *  B) /api/sysinfo.modelDirInfo 同口径；
 *  C) POST /api/model-dir：绝对路径校验、目录不存在/不是目录/换行拒绝、dryRun 不写盘、
 *     config.ini 存在时真实写盘并可恢复原值（mainDir 为空用 reset），开发目录不写盘并给出说明；
 *  D) 有 CDP 时：首启页模型目录卡片、选择弹窗、候选列表、相对路径报错、关闭与无 JS 异常。
 * 不加载模型、不碰会话；临时 fixture 建在系统 temp，跑完删除。
 */
import os from "node:os";
import path from "node:path";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { readFileSync } from "node:fs";
import WebSocket from "ws";

const BASE = process.argv[2] || "http://127.0.0.1:8099";
const CDP = process.argv[3] || "";
let pass = 0, fail = 0;
const ok = (n, c, d = "") => { if (c) { pass++; console.log("  ok   " + n + (d ? "  [" + d + "]" : "")); } else { fail++; console.log("  FAIL " + n + "  " + d); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function j(method, p, body) {
  const r = await fetch(BASE + p, {
    method,
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const t = await r.text();
  let data = null; try { data = JSON.parse(t); } catch {}
  return { status: r.status, data, text: t };
}
const errText = (r) => String(r?.data?.error?.message || r?.text || "").slice(0, 160);

console.log("\n== 目标 " + BASE + (CDP ? " / CDP " + CDP : "") + " ==\n");
let tmpRoot = "";
try {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), "qytp-modeldir-probe-"));
  const fixture = path.join(tmpRoot, "models");
  await mkdir(fixture, { recursive: true });
  await writeFile(path.join(fixture, "a.gguf"), Buffer.alloc(2048));
  await writeFile(path.join(fixture, "b.gguf"), Buffer.alloc(4096));
  await writeFile(path.join(fixture, "mmproj-x.gguf"), Buffer.alloc(1024));
  await writeFile(path.join(fixture, "note.txt"), "x");
  const notDir = path.join(tmpRoot, "not-a-dir.txt");
  await writeFile(notDir, "x");
  const missing = path.join(tmpRoot, "nope");

  console.log("== A. GET /api/model-dir ==");
  const st = await j("GET", "/api/state");
  const info0 = await j("GET", "/api/model-dir");
  const d0 = info0.data || {};
  ok("GET /api/model-dir -> 200 且 ok=true", info0.status === 200 && d0.ok === true, "HTTP " + info0.status + " " + errText(info0));
  ok("modelDir 与 /api/state 同口径", String(d0.modelDir || "").toLowerCase() === String(st.data?.modelDir || "").toLowerCase(), d0.modelDir);
  ok("字段齐全（configured/isDefault/pending/configWritable/configPath）", typeof d0.configured === "string" && typeof d0.isDefault === "boolean" && typeof d0.pending === "boolean" && typeof d0.configWritable === "boolean" && typeof d0.configPath === "string", JSON.stringify({ configured: d0.configured, isDefault: d0.isDefault, pending: d0.pending, configWritable: d0.configWritable }));
  ok("modelCount 与 /api/state 模型数一致", Number(d0.modelCount) === (Array.isArray(st.data?.models) ? st.data.models.length : -1), String(d0.modelCount) + "/" + (st.data?.models || []).length);
  ok("candidates 是数组且每项结构完整", Array.isArray(d0.candidates) && d0.candidates.every((c) => typeof c.dir === "string" && path.isAbsolute(c.dir) && Number.isInteger(c.modelCount) && c.modelCount > 0 && typeof c.sizeGB === "number"), "n=" + (d0.candidates || []).length);
  if (Number(d0.modelCount) > 0) {
    const curLow = String(d0.modelDir || "").toLowerCase();
    ok("候选包含当前模型目录（含模型时）", (d0.candidates || []).some((c) => String(c.dir).toLowerCase() === curLow), curLow);
  }
  const note0 = String(d0.note || "");
  ok("note 说明当前 modelDir 来源", d0.isDefault ? /默认|MODEL_DIR/.test(note0) : /modelDir/.test(note0), note0.slice(0, 80));

  console.log("\n== B. /api/sysinfo.modelDirInfo ==");
  const sy = await j("GET", "/api/sysinfo");
  const mi = sy.data?.modelDirInfo;
  ok("/api/sysinfo 带 modelDirInfo", sy.status === 200 && !!mi && typeof mi === "object", "HTTP " + sy.status);
  ok("modelDirInfo 与 /api/model-dir 同口径", !!mi && String(mi.modelDir).toLowerCase() === String(d0.modelDir).toLowerCase() && mi.isDefault === d0.isDefault && mi.configWritable === d0.configWritable && mi.pending === d0.pending);

  console.log("\n== C. POST /api/model-dir 校验 / dryRun / 保存 / 恢复 ==");
  const badEmpty = await j("POST", "/api/model-dir", {});
  ok("空目录被拒（400）", badEmpty.status === 400, "HTTP " + badEmpty.status + " " + errText(badEmpty));
  const badRel = await j("POST", "/api/model-dir", { dir: "relative\\models" });
  ok("相对路径被拒（400）且提示绝对路径", badRel.status === 400 && /绝对路径/.test(errText(badRel)), "HTTP " + badRel.status + " " + errText(badRel));
  const badNl = await j("POST", "/api/model-dir", { dir: "D:\\bad\nmodels" });
  ok("含换行路径被拒（400）", badNl.status === 400, "HTTP " + badNl.status + " " + errText(badNl));
  const badMissing = await j("POST", "/api/model-dir", { dir: missing });
  ok("不存在的目录被拒（400）", badMissing.status === 400 && /不存在/.test(errText(badMissing)), "HTTP " + badMissing.status + " " + errText(badMissing));
  const badFile = await j("POST", "/api/model-dir", { dir: notDir });
  ok("文件路径被拒（400）", badFile.status === 400 && /不是目录/.test(errText(badFile)), "HTTP " + badFile.status + " " + errText(badFile));

  const dry = await j("POST", "/api/model-dir", { dir: fixture, dryRun: true });
  ok("dryRun 200 且 ok/dryRun/saved 正确", dry.status === 200 && dry.data?.ok === true && dry.data?.dryRun === true && dry.data?.saved === false, "HTTP " + dry.status + " " + errText(dry));
  ok("dryRun 统计顶层 .gguf=2（排除 mmproj 与 txt）", dry.data?.modelCount === 2, String(dry.data?.modelCount));
  ok("dryRun 不写 config.ini", d0.configWritable !== true || String((await j("GET", "/api/model-dir")).data?.configured || "") === String(d0.configured || ""));

  const origConfigured = String(d0.configured || "");
  const origWritable = d0.configWritable === true;
  const saved = await j("POST", "/api/model-dir", { dir: fixture });
  ok("POST 保存 -> 200 且 ok=true", saved.status === 200 && saved.data?.ok === true, "HTTP " + saved.status + " " + errText(saved));
  ok("返回规范化后的绝对目录", String(saved.data?.dir || "").toLowerCase() === path.resolve(fixture).toLowerCase(), saved.data?.dir);
  ok("needRestart=true", saved.data?.needRestart === true);
  ok("saved 与 configWritable 一致", origWritable ? saved.data?.saved === true : saved.data?.saved === false, "configWritable=" + origWritable + " saved=" + saved.data?.saved);
  ok("modelCount=2（同 dryRun）", saved.data?.modelCount === 2, String(saved.data?.modelCount));
  if (origWritable) {
    const back = await j("GET", "/api/model-dir");
    ok("写盘后 GET configured 为新目录且 pending=true", String(back.data?.configured || "").toLowerCase() === path.resolve(fixture).toLowerCase() && back.data?.pending === true, JSON.stringify({ configured: back.data?.configured, pending: back.data?.pending }));
    let iniTxt = "";
    try { iniTxt = readFileSync(d0.configPath, "utf8"); } catch {}
    ok("config.ini 已写入 modelDir=<新目录>", iniTxt.includes("modelDir=" + path.resolve(fixture)), iniTxt.split(/\r?\n/).filter((l) => /^modelDir=/.test(l)).join(" | ").slice(0, 120));
  } else {
    const back = await j("GET", "/api/model-dir");
    ok("开发目录不写盘：configured 保持原值", String(back.data?.configured || "") === origConfigured, back.data?.configured);
    ok("不写盘时 note 给出 config.ini / 环境变量说明", /config\.ini|没写盘|环境变量/.test(String(saved.data?.note || "")), String(saved.data?.note || "").slice(0, 80));
  }
  const restored = origConfigured
    ? await j("POST", "/api/model-dir", { dir: origConfigured })
    : await j("POST", "/api/model-dir", { reset: true });
  ok("恢复原值 / reset -> 200 ok=true", restored.status === 200 && restored.data?.ok === true, "HTTP " + restored.status + " " + errText(restored));
  const after = await j("GET", "/api/model-dir");
  ok("恢复后 configured 回到原值", String(after.data?.configured || "") === origConfigured, after.data?.configured);
  if (!origConfigured) ok("恢复后 isDefault=true", after.data?.isDefault === true);

  // ---------------- D. UI（有 CDP 时） ----------------
  if (CDP) {
    console.log("\n== D. 首启页 / 选择弹窗（CDP） ==");
    const list = await (await fetch(CDP + "/json/list")).json();
    const page = list.find((t) => t.type === "page" && String(t.url).includes(BASE.replace(/^https?:\/\//, "")));
    if (!page) {
      ok("找到应用页面", false, "CDP 上找不到 " + BASE);
    } else {
      const ws = new WebSocket(page.webSocketDebuggerUrl, { perMessageDeflate: false });
      await new Promise((res, rej) => { ws.once("open", res); ws.once("error", rej); });
      let seq = 0; const pend = new Map(); const errors = [];
      ws.on("message", (raw) => {
        const m = JSON.parse(raw.toString());
        if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); }
        if (m.method === "Runtime.exceptionThrown") {
          const d = String(m.params?.exceptionDetails?.exception?.description || m.params?.exceptionDetails?.text || "");
          if (!/Could not establish connection|Receiving end does not exist/i.test(d)) errors.push(d.slice(0, 120));
        }
      });
      const send = (method, params = {}) => new Promise((res) => { const i = ++seq; pend.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
      const ev = async (expr) => { const r = await send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true }); if (r.result?.exceptionDetails) throw new Error(String(r.result.exceptionDetails.exception?.description || r.result.exceptionDetails.text).slice(0, 200)); return r.result?.result?.value; };
      await send("Runtime.enable");
      await ev("(() => { ['readmeModal','discoverModal','modelDirModal','firstModal'].forEach((id) => { const el = document.getElementById(id); if (el) el.hidden = true; }); return 1; })()");
      await ev("(async () => { document.getElementById('firstModal').hidden = false; await frLoadCatalog(); await frLoadSys(); await new Promise((r) => setTimeout(r, 400)); return 1; })()");
      const ui = await ev("(() => { const sec = document.getElementById('frMdSection'); const btn = document.getElementById('frMdPick'); return { hidden: sec ? sec.hidden : null, btn: !!btn, btnText: btn ? btn.textContent : '', txt: (document.getElementById('frMdText') || {}).textContent || '', state: (document.getElementById('frMdState') || {}).textContent || '' }; })()");
      const shouldShow = d0.isDefault === true || d0.pending === true;
      ok("首启页模型目录卡片按状态显示（modelDir 空/待重启时显示）", ui.hidden === !shouldShow, "shouldShow=" + shouldShow + " hidden=" + ui.hidden);
      if (shouldShow) {
        ok("首启页有选择按钮且文案含模型目录", ui.btn === true && /模型目录/.test(String(ui.btnText)), String(ui.btnText));
        ok("首启页文案包含当前/已配置目录", String(ui.txt).includes(String(d0.modelDir || "")) || (!!d0.configured && String(ui.txt).includes(String(d0.configured))), String(ui.txt).slice(0, 80));
      }
      await ev("document.getElementById('frMdPick').click(); 1");
      await sleep(900);
      const modal = await ev("(() => ({ hidden: document.getElementById('modelDirModal').hidden, cur: (document.getElementById('mdCurrent') || {}).textContent || '', candRows: document.querySelectorAll('#mdCandidates .mdCand').length, useBtns: document.querySelectorAll('#mdCandidates .mdUseBtn').length, hasInput: !!document.getElementById('mdInput'), hasApply: !!document.getElementById('mdApply'), hasReset: !!document.getElementById('mdReset') }))()");
      ok("点击选择按钮打开模型目录弹窗", modal.hidden === false, "hidden=" + modal.hidden);
      ok("弹窗显示当前生效目录", String(modal.cur).toLowerCase() === String(d0.modelDir || "").toLowerCase(), modal.cur);
      ok("候选目录行数与 /api/model-dir 一致", modal.candRows === (d0.candidates || []).length && modal.useBtns === modal.candRows, modal.candRows + "/" + (d0.candidates || []).length);
      ok("弹窗有输入框 / 保存 / 恢复默认按钮", modal.hasInput && modal.hasApply && modal.hasReset);
      await ev("document.getElementById('mdInput').value = 'relative\\\\dir'; document.getElementById('mdApply').click(); 1");
      await sleep(700);
      const badNote = await ev("(document.getElementById('mdNote') || {}).textContent || ''");
      ok("UI 相对路径被拒并显示原因", /绝对路径|失败|请填写/.test(String(badNote)), String(badNote).slice(0, 80));
      if (!origWritable) {
        await ev("document.getElementById('mdInput').value = " + JSON.stringify(fixture) + "; document.getElementById('mdApply').click(); 1");
        await sleep(900);
        const note2 = await ev("(document.getElementById('mdNote') || {}).textContent || ''");
        ok("开发目录 UI 保存给出不写盘说明", /config\.ini|没写盘|环境变量/.test(String(note2)), String(note2).slice(0, 90));
      }
      await ev("(() => { document.getElementById('modelDirModal').hidden = true; document.getElementById('firstModal').hidden = true; return 1; })()");
      ok("UI 全程无未捕获 JS 异常", errors.length === 0, errors.join(" | ").slice(0, 160));
      ws.close();
    }
  } else {
    console.log("\n（未提供 CDP，跳过 UI 段）");
  }

  console.log("\nRESULT " + pass + "/" + (pass + fail));
} catch (e) {
  fail += 1;
  console.log("  FAIL 探针异常中断：" + String(e && e.message ? e.message : e).slice(0, 200));
} finally {
  if (tmpRoot) { try { await rm(tmpRoot, { recursive: true, force: true }); } catch {} }
}
process.exitCode = fail ? 1 : 0;
