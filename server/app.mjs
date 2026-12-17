/**
 * QingYaoTP AILauncher（本地 AI）桌面应用 —— 模型管理器 + OpenAI 兼容服务 + 内置界面
 *
 * 设计要点：
 *  - 单进程管理一个模型目录（MODEL_DIR）下的所有 .gguf，一次只加载一个模型（显存/内存友好）
 *    开发态默认取 server 的上一级；发布包由 Launcher.cs 按 config.ini 注入 → 不写死盘符/绝对路径
 *  - 对外仍暴露 OpenAI 兼容接口 (/v1/chat/completions)，Cherry Studio / DSH 可直接接
 *  - 界面通过 /api/* 控制加载与卸载
 */
import http from "node:http";
import os from "node:os";
import { randomUUID, createHash } from "node:crypto";
import { readFile, readdir, stat, statfs, writeFile, mkdir, unlink, link, copyFile, open, mkdtemp, rm, rename, rmdir } from "node:fs/promises";
import { unlinkSync, existsSync, createWriteStream, watch, statSync, readdirSync } from "node:fs";
import https from "node:https";
import { spawn, spawnSync } from "node:child_process";
import { extractTextBuffer } from "./doc-extract.mjs";
// 审查记忆 / 误报抑制（v1.13.1）：纯函数 + 本地 json 存储
import { loadMemory, saveMemory, markMemory, clearMemory, applyReviewMemory, issueFingerprint, normalizeText, emptyMemory } from "./review-memory.mjs";
// 保存即审 / 增量审查（v1.13.2）：变更段计算 + 提示词（纯函数），watch 收件箱在 app.mjs 里
import { computeHunks, buildIncrementalPrompt, clampIncrementalIssues, hashText, splitLines, summarizeHunks, INCREMENTAL_SYSTEM } from "./review-incremental.mjs";
// 审查进度解析（v1.13.3）：单文件/多文件共用同一套「读至/问题」解析
import { createProgressParser } from "./review-progress.mjs";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";
import { getLlama, resolveChatWrapper, LlamaChatSession, TokenMeter, defineChatSessionFunction, DraftSequenceTokenPredictor } from "node-llama-cpp";
import { recommendConfig, CATALOG_MODELS } from "./config-recommend.mjs";
import { zipStore, sha256 as zipSha256 } from "./diag-zip.mjs";
// 视觉增强包（v1.6.0）：把 101MB 的 llama.cpp sidecar 从主包拆出去，做成可选安装的 zip
import { installVisionPack, removeVisionPack, visionPackInfo, listAvailablePacks, MAX_PACK_BYTES } from "./vision-pack.mjs";
// 多文件 / 整工作区一起审查（v1.10.0）：纯函数模块，探针可直接 import 复算（契约 §1）
import { buildMultiPlan, normalizeMultiPaths, isUnderCodeDir, multiReviewPrompt, issueLineTexts, normalizeCrossFindings, multiCrossPrompt, aggregateMultiReview, buildMultiReviewMarkdown, MULTI_MAX_INPUT_FILES, MULTI_CROSS_SYSTEM } from "./code-review-multi.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
/** 审查记忆落盘位置（v1.13.1）：<程序目录>\data\review-memory.json；LOCALAI_REVIEW_MEMORY 可覆盖（探针用临时目录） */
const REVIEW_MEMORY_FILE = process.env.LOCALAI_REVIEW_MEMORY || path.join(HERE, "..", "data", "review-memory.json");
/** 保存即审（v1.13.2）：盯 workspace\code，保存后只审「变了的段」；默认关（自动调模型，用户显式开） */
const REVIEW_WATCH_MS = Math.max(1500, Math.min(60000, Number(process.env.LOCALAI_REVIEW_WATCH_MS) || 4000));
const REVIEW_INBOX_MAX = Math.max(5, Math.min(200, Number(process.env.LOCALAI_REVIEW_INBOX_MAX) || 50));
const REVIEW_WATCH_MAX_CHARS = 200 * 1024;
const reviewWatch = { enabled: false, timer: null, snaps: new Map(), inbox: [], seq: 0, busy: false, lastTickAt: 0, lastError: "" };
/**
 * 模型目录：环境变量 MODEL_DIR 优先（发布包由 Launcher.cs 按 config.ini 注入，留空＝<安装目录>\models）；
 * 开发态退化成 server 的上一级（本仓库里就是仓库根）——不写死任何盘符或绝对路径。
 */
const MODEL_DIR = process.env.MODEL_DIR ?? path.resolve(HERE, "..");
const PORT = Number(process.env.PORT ?? 8099);
const AUTO_LOAD = process.env.AUTO_LOAD ?? "";
const DEFAULT_CONTEXT = Number(process.env.CONTEXT_SIZE ?? 16384);
/** 未提供 system 消息时使用的默认提示词，避免 node-llama-cpp 的英文默认提示词污染中文回答 */
const DEFAULT_SYSTEM =
  process.env.DEFAULT_SYSTEM ?? "你是一个乐于助人的中文助手。回答要准确、简洁，用中文回答。";

const UI = path.join(HERE, "app.html");
/** 调试面板：独立页面（Debugging Tool），由本服务托管，也可以被独立程序 localai-debug.mjs 拉起 */
const DEBUG_UI = path.join(HERE, "debug.html");
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

/** 版本号：发版只改这一处；server\package.json 的 version 必须与它一致（probe-version 会查） */
const APP_VERSION = "1.13.4";
/** 产品正式名（2026-11-01 起）：QingYaoTP AILauncher；QingYaoTP = QingYaoTestifypred */
const APP_NAME = "QingYaoTP AILauncher";
const APP_SUB = "本地 AI";
/** 进程启动时刻：配合版本号回答「你现在跑的到底是哪一版、几点起来的」 */
const STARTED_AT = new Date().toISOString();

// ---------------------------------------------------------------- 视觉 sidecar（图片入口）
/**
 * node-llama-cpp 3.22.x 没有视觉 API（mmproj/mtmd 只在 llama.cpp 底层层面上有），
 * 所以带图请求转给官方 llama-server.exe：独立进程、独立端口（默认 8101），主服务只做转发。
 *
 * 路径优先级：环境变量 LOCALAI_LLAMA_DIR → 发布包 app/llama → 开发目录 server/../tools/llama.cpp
 * （发布包里由 build-portable.ps1 把 tools/llama.cpp 拷成 app/llama）
 */
function llamaDir() {
  const env = String(process.env.LOCALAI_LLAMA_DIR || "").trim();
  if (env) return path.resolve(env);
  const packed = path.join(HERE, "llama");
  if (existsSync(path.join(packed, "llama-server.exe"))) return packed;
  return path.join(HERE, "..", "tools", "llama.cpp");
}
/**
 * 视觉增强包的安装目标：打包后 = <安装目录>\app\llama；开发态 = server\llama（LOCALAI_LLAMA_DIR 可覆盖）。
 * 注意这是「装到哪里」，跟 llamaDir() 的「现在用哪套」是两件事：开发态默认用仓库的 tools\llama.cpp，
 * 那套是仓库资产，**不能**在界面里一键卸载。
 */
const VISION_PACK_TARGET = path.resolve(
  String(process.env.LOCALAI_LLAMA_DIR || "").trim() || path.join(HERE, "llama"),
);
const llamaServerPath = () => path.join(llamaDir(), "llama-server.exe");
/** 找 *.zip 视觉增强包的目录：LOCALAI_VISION_PACK_DIR（; 分隔）优先；默认安装目录上一级 / app\vision-pack / 开发态 dist */
function visionPackSearchDirs() {
  const env = String(process.env.LOCALAI_VISION_PACK_DIR || "").trim();
  if (env) return env.split(";").map((s) => s.trim()).filter(Boolean).map((s) => path.resolve(s));
  // 默认找：安装目录本身 / 安装目录下的 vision-pack\ / 安装目录上一级 / 再上一级（发布 dist\ 那一层）/ 上一级的 dist\。
  // 用户最常把「主包 + 增强包 zip」一起解压到同一个下载或发布目录，所以往外多看一层（2026-11-15 发布包冒烟实测补的）。
  return [...new Set([
    path.resolve(HERE, ".."),
    path.join(HERE, "vision-pack"),
    path.resolve(HERE, "..", ".."),
    path.resolve(HERE, "..", "..", "dist"),
  ])];
}
/** 视觉 sidecar 监听端口：固定 8101（契约定死，状态接口也按这个显示） */
const VISION_PORT = Number(process.env.VISION_PORT ?? 8101);
const VISION_HOST = "127.0.0.1";
/**
 * sidecar 上下文：默认 32K（2026-11-08 起；8K 装不下「多图 / 长对话 + 图」）。
 * config.ini 的 visionContext 或环境变量 VISION_CTX 可改，范围 2048–131072。
 */
const VISION_CONTEXT_DEFAULT = 32768;
const VISION_CONTEXT_MIN = 2048;
const VISION_CONTEXT_MAX = 131072;

/** 实际使用的视觉上下文：环境变量 > config.ini > 默认（每次启动 sidecar 时读一遍） */
async function visionContextSize() {
  const fromEnv = Math.floor(Number(process.env.VISION_CTX));
  if (Number.isFinite(fromEnv) && fromEnv >= VISION_CONTEXT_MIN) return Math.min(VISION_CONTEXT_MAX, fromEnv);
  try {
    const cfg = await readConfigIni();
    const n = Math.floor(Number(cfg.visionContext));
    if (Number.isFinite(n) && n >= VISION_CONTEXT_MIN) return Math.min(VISION_CONTEXT_MAX, n);
  } catch {}
  return VISION_CONTEXT_DEFAULT;
}

/**
 * 闲置自动退出：sidecar 空闲这么久就停掉，把内存还回去（下一张图再自动拉起）。
 * config.ini 的 visionIdleSec / 环境变量 VISION_IDLE_SEC 可改；0 = 永不自动退出。
 */
const VISION_IDLE_DEFAULT_SEC = 300;

async function visionIdleSec() {
  const fromEnv = Number(process.env.VISION_IDLE_SEC);
  if (Number.isFinite(fromEnv) && fromEnv >= 0) return Math.min(3600, Math.floor(fromEnv));
  try {
    const cfg = await readConfigIni();
    const n = Number(cfg.visionIdleSec);
    if (Number.isFinite(n) && n >= 0) return Math.min(3600, Math.floor(n));
  } catch {}
  return VISION_IDLE_DEFAULT_SEC;
}

/**
 * 视觉编码线程数：config.ini 的 visionThreads 显式指定时才传 -t，否则 0 = 交给 llama.cpp 自己选。
 * 2026-11-08 实测（Qwen3.5-9B + 1036 image token，同机同图）：
 *   默认（程序自选 16 线程）25.2 tok/s ≈ 41s；强行 -t 20 → 18.7 tok/s ≈ 56s（慢 35%）。
 * 这台机器上多塞线程会抢核反而变慢，所以默认不传。
 */
async function visionThreads() {
  try {
    const cfg = await readConfigIni();
    const n = Math.floor(Number(cfg.visionThreads));
    if (Number.isFinite(n) && n >= 1) return Math.min(64, n);
  } catch {}
  return 0;
}
/**
 * offload 到 GPU 的层数：默认 0 = CPU。
 * 实测 Vulkan 后端在 mtmd 图像编码时会 device lost（0xC0000005，ggml_vulkan: device lost on Vulkan0），
 * 先默认 CPU 保全稳定；想开 GPU 对比用环境变量 VISION_NGL=99。
 */
const VISION_NGL = Math.max(0, Math.min(999, Math.floor(Number(process.env.VISION_NGL ?? 0)) || 0));
/**
 * mmproj（图像编码）用哪个设备：默认 "none" = 强制 CPU。
 * 关键：-ngl 只影响文本层，mmproj 不受它管；不显式给 -mmdev none 时图像编码会走 Vulkan。
 * 2026-11-08 实测：1440×900 截图（约 1036 image token）在核显上 ggml_vulkan: device lost
 * → mtmd_batch_encode 失败 → HTTP 500「failed to process mtmd chunk」。320×180 小图能糊过去，
 * 所以之前的小图探针一直没暴露。想再试 GPU 用 VISION_MMPROJ_DEVICE=vulkan0。
 */
const VISION_MMPROJ_DEVICE = String(process.env.VISION_MMPROJ_DEVICE ?? "none").trim() || "none";
/** 启动等待上限：模型加载约 16s，留足余量；超时杀进程回 504 */
const VISION_START_TIMEOUT_MS = 120000;
/** 单次视觉请求最长等 10 分钟（流式大回答兜底） */
const VISION_REQUEST_TIMEOUT_MS = 600000;
/** 视觉请求排队上限：同一时刻只允许一个请求进 sidecar，第二个最多等 180s */
const VISION_QUEUE_TIMEOUT_MS = 180000;
/** sidecar 日志：发布包 <安装目录>/logs/vision.log，开发目录 <工作目录>/logs/vision.log */
const VISION_LOG_DIR = path.resolve(HERE, "..", "logs");
const VISION_LOG = path.join(VISION_LOG_DIR, "vision.log");

/**
 * 构建标识。开发目录里有 .git 就取短哈希（报问题能直接对上哪次提交）；
 * 发布包里没有 .git，退回 app.mjs 自己的修改时间（≈打包那一刻）。
 * 拿不到也不报错：版本信息只用于对账，不该拦住启动。
 */
const BUILD = (() => {
  const git = (args) => spawnSync("git", args, { cwd: HERE, encoding: "utf8", timeout: 3000, windowsHide: true });
  try {
    const rev = git(["rev-parse", "--short", "HEAD"]);
    // 只有「这份文件本身被 git 跟踪」时才认这个哈希：
    // 发布包是拷贝出来的，它可能恰好躺在某个仓库子目录里（dist\ 就在本仓库下），
    // 那样 rev-parse 会报出仓库的提交，而包里跑的其实是另一份代码 —— 宁可报打包时间。
    const tracked = git(["ls-files", "--error-unmatch", "app.mjs"]);
    if (rev?.status === 0 && rev.stdout.trim() && tracked?.status === 0) {
      const at = git(["log", "-1", "--format=%cI"]);
      // 有未提交改动时也照样报哈希，但标出来 —— 免得拿「脏工作区」当发版依据
      const dirty = git(["diff", "--quiet", "HEAD", "--", "app.mjs"])?.status === 1;
      return {
        commit: rev.stdout.trim(),
        commitAt: at?.status === 0 ? at.stdout.trim() : "",
        builtAt: "",
        source: "git",
        dirty,
      };
    }
  } catch {}
  try {
    return { commit: "", commitAt: "", builtAt: statSync(fileURLToPath(import.meta.url)).mtime.toISOString(), source: "mtime", dirty: false };
  } catch {
    return { commit: "", commitAt: "", builtAt: "", source: "unknown", dirty: false };
  }
})();

/** 版本信息：界面「关于」页与排障共用这一份，避免多处各写一遍 */
function versionInfo() {
  return {
    version: APP_VERSION,
    commit: BUILD.commit,
    commitAt: BUILD.commitAt,
    builtAt: BUILD.builtAt,
    buildSource: BUILD.source,
    dirty: BUILD.dirty,
    startedAt: STARTED_AT,
    node: process.version,
    dir: HERE,
    pid: process.pid,
    port: PORT,
  };
}


// ---------------------------------------------------------------- 调试面板（Debugging Tool）
// 目标：一台机器上的 QingYaoTP AILauncher（本地 AI）出问题时，先在这里看清「哪一层坏了」，
// 而不是让用户去翻 app.log。检查项要能直接给出处置建议（fix 字段）。

/** 日志候选路径：发布包在 <root>\logs\app.log，开发目录常见 server\app.log */
function logCandidates() {
  return [
    path.join(HERE, "..", "logs", "app.log"),
    path.join(HERE, "app.log"),
    path.join(HERE, "logs", "app.log"),
  ].map((p) => path.resolve(p));
}

/** 诊断历史：每次体检落一行（节流），回答「这个问题从什么时候开始、是不是刚变坏」 */
const DIAG_HISTORY = path.join(HERE, "..", "logs", "diag-history.jsonl");
const DIAG_HISTORY_MAX = 500;
const DIAG_HISTORY_MIN_MS = 10 * 60 * 1000;
/** 检查项 → 分组（页面按这六组分节显示；新检查项忘了登记就落到「其他」） */
const DIAG_GROUP = {
  server: "服务", bind: "服务", busy: "服务", version: "服务",
  msvcp: "系统", node: "系统", mem: "系统", disk: "系统", logs: "系统", webview2: "系统", config: "系统",
  backend: "推理", vkdevices: "推理", crash: "推理", models: "推理", loaded: "推理", kv: "推理", kvquant: "推理", vision: "推理",
  sessions: "数据", backup: "数据", rag: "数据", ragfresh: "数据",
  plugins: "扩展",
  dist: "发布",
};
const LV_CODE = { ok: "o", warn: "w", error: "e" };
const CODE_LV = { o: "ok", w: "warn", e: "error" };
let diagTrack = new Map();       // id → { level, since, changedAt, count }
let diagLines = [];              // 历史记录（最近 DIAG_HISTORY_MAX 条）
let diagLoaded = false;
let diagLastSig = "";
let diagLastWriteAt = 0;
let diagHistoryWrite = Promise.resolve();
const diagTitles = new Map();    // id → title（历史变更列表用）

function lvOf(code) { return code ? (CODE_LV[code] || "ok") : null; }

/** 读历史尾部，恢复每项「当前 level 从什么时候开始」（重启后徽标不回零） */
async function loadDiagHistory() {
  if (diagLoaded) return;
  diagLoaded = true;
  try {
    const raw = await readFile(DIAG_HISTORY, "utf8");
    const parsed = [];
    for (const line of raw.split(/\r?\n/).filter(Boolean).slice(-DIAG_HISTORY_MAX)) {
      try { const r = JSON.parse(line); if (r && r.t && r.l && typeof r.l === "object") parsed.push(r); } catch {}
    }
    diagLines = parsed;
    const cur = new Map();
    for (let i = diagLines.length - 1; i >= 0; i--) {
      const rec = diagLines[i];
      for (const [id, code] of Object.entries(rec.l)) {
        const level = lvOf(code);
        if (!level) continue;
        const prev = cur.get(id);
        if (!prev) { cur.set(id, { level, since: rec.t, changedAt: rec.t, count: 0 }); continue; }
        if (prev.level === level) { prev.since = rec.t; prev.changedAt = rec.t; }
      }
    }
    diagTrack = cur;
  } catch { diagLines = []; }
}

/** 相邻两次体检对比出来的 level 变化（只报 ok↔warn↔error，不报新增/消失） */
function diagHistoryChanges(points) {
  const out = [];
  let prev = null;
  for (const r of points) {
    const l = r.l || {};
    if (prev) {
      for (const id of new Set([...Object.keys(prev), ...Object.keys(l)])) {
        const from = lvOf(prev[id]);
        const to = lvOf(l[id]);
        if (!from || !to || from === to) continue;
        out.push({ t: r.t, id, title: diagTitles.get(id) || id, from, to });
      }
    }
    prev = l;
  }
  return out.slice(-8);
}

function diagHistoryView(hours = 24, limit = 200) {
  const h = Math.max(1, Math.min(24 * 30, Number(hours) || 24));
  const n = Math.max(1, Math.min(DIAG_HISTORY_MAX, Number(limit) || 200));
  const cut = Date.now() - h * 3600 * 1000;
  const points = diagLines.filter((r) => Date.parse(r.t) >= cut).slice(-n);
  return { file: DIAG_HISTORY, exists: diagLines.length > 0, total: diagLines.length, hours: h, points, changes: diagHistoryChanges(points) };
}

/**
 * 落一条历史：启动后首次 / 任一检查项 level 变化 / 距上次 ≥10 分钟，三者之一才写。
 * 页面 5 秒轮询一次，不节流的话一天能写两万行。
 */
async function recordDiagHistory(checks, summary) {
  const sig = checks.map((c) => c.id + ":" + c.level).join("|");
  const now = Date.now();
  if (sig === diagLastSig && now - diagLastWriteAt < DIAG_HISTORY_MIN_MS) return;
  diagLastSig = sig;
  diagLastWriteAt = now;
  diagLines.push({
    t: new Date(now).toISOString(),
    e: summary.error, w: summary.warn, o: summary.ok,
    l: Object.fromEntries(checks.map((c) => [c.id, LV_CODE[c.level] || "o"])),
  });
  if (diagLines.length > DIAG_HISTORY_MAX) diagLines = diagLines.slice(-DIAG_HISTORY_MAX);
  diagHistoryWrite = diagHistoryWrite.then(async () => {
    try {
      await mkdir(path.dirname(DIAG_HISTORY), { recursive: true });
      await writeFile(DIAG_HISTORY, diagLines.map((x) => JSON.stringify(x)).join("\n") + "\n", "utf8");
    } catch {}
  });
  await diagHistoryWrite;
}

/** 「12 分钟前」这种人话；时间戳缺失/未来时间都归到「刚刚」 */
function fmtAgo(ts) {
  const t = Number(ts);
  if (!Number.isFinite(t) || t <= 0) return "—";
  const ms = Date.now() - t;
  if (ms < 60 * 1000) return "刚刚";
  const m = Math.floor(ms / 60000);
  if (m < 60) return m + " 分钟前";
  const h = Math.floor(m / 60);
  if (h < 24) return h + " 小时前";
  return Math.floor(h / 24) + " 天前";
}

/** 时长人话：「12 分钟」「3.2 小时」「2.1 天」 */
function fmtSpan(ms) {
  const v = Math.max(0, Number(ms) || 0);
  if (v < 60 * 1000) return "不到 1 分钟";
  const m = Math.round(v / 60000);
  if (m < 60) return m + " 分钟";
  const h = v / 3600000;
  if (h < 48) return h.toFixed(1) + " 小时";
  return (h / 24).toFixed(1) + " 天";
}

/** WebView2 运行时（主界面窗口和调试窗口都靠它；没装时只能退化成浏览器标签页） */
function webview2Runtime() {
  const roots = [process.env["ProgramFiles(x86)"], process.env.ProgramFiles].filter(Boolean);
  for (const root of roots) {
    const dir = path.join(root, "Microsoft", "EdgeWebView", "Application");
    try {
      const vs = readdirSync(dir).filter((v) => /^\d+\.\d+\.\d+\.\d+$/.test(v));
      if (vs.length) {
        vs.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
        return { dir, version: vs[vs.length - 1] };
      }
    } catch {}
  }
  return { dir: "", version: "" };
}

/** RAG 新鲜度：workspace 里可索引文件的最新 mtime（节流 60 秒，别每 5 秒扫一遍盘） */
const ragFreshCache = { at: 0, val: null };
async function ragFreshness() {
  // 空结果只缓存 15 秒：服务刚起时索引可能还没从磁盘加载完，别把「0 个文件」缓存一分钟导致 ragfresh 短暂消失
  if (ragFreshCache.val && Date.now() - ragFreshCache.at < (ragFreshCache.val.files ? 60000 : 15000)) return ragFreshCache.val;
  try { await ragLoadPersisted(); } catch {} // 索引是从磁盘懒加载的，先确保读进来再报「有几个文件」
  const rs = ragStatus();
  let newest = 0;
  try {
    for (const f of await ragWalk()) if (f.mtimeMs > newest) newest = f.mtimeMs;
  } catch {}
  const val = { files: rs.files, chunks: rs.chunks, builtAt: rs.builtAt, newest };
  ragFreshCache.at = Date.now();
  ragFreshCache.val = val;
  return val;
}

/**
 * 读文件尾部：只读最后 128KB，别把几百 MB 的日志整份读进内存。
 * 编码要嗅探：启动器写的是 UTF-8，但 PowerShell 重定向（run-server.cmd）写的是 UTF-16LE，
 * 一律按 UTF-8 解会得到一堆夹着空字符的乱码——日志面板就废了。
 */
async function tailText(file, lines = 200) {
  let fh;
  try {
    fh = await open(file, "r");
    const st = await fh.stat();
    const CHUNK = 128 * 1024;
    const head = Buffer.alloc(2);
    if (Number(st.size) >= 2) await fh.read(head, 0, 2, 0);
    const utf16 = (head[0] === 0xff && head[1] === 0xfe) || (head[0] === 0xfe && head[1] === 0xff) || (head[0] !== 0 && head[1] === 0);
    let start = Math.max(0, Number(st.size) - CHUNK);
    if (utf16) start -= start % 2; // 从偶数偏移读，避免把一个 UTF-16 字符切成两半
    const len = Number(st.size) - start;
    const buf = Buffer.alloc(Math.max(0, len));
    if (len > 0) await fh.read(buf, 0, len, start);
    let text;
    if (utf16) {
      const le = !(head[0] === 0xfe && head[1] === 0xff);
      text = (le ? buf.toString("utf16le") : Buffer.from(buf).swap16().toString("utf16le")).replace(/^\uFEFF/, "");
    } else {
      text = buf.toString("utf8").replace(/^\uFEFF/, "");
    }
    const arr = text.split(/\r?\n/);
    return { text: arr.slice(-lines).join("\n"), size: Number(st.size), truncated: start > 0, encoding: utf16 ? "utf-16" : "utf-8" };
  } catch (e) {
    return { text: "", size: 0, truncated: false, error: String(e?.message ?? e) };
  } finally {
    try { await fh?.close(); } catch {}
  }
}

async function fileHash(p) {
  try {
    const buf = await readFile(p);
    return createHash("sha256").update(buf).digest("hex");
  } catch {
    return "";
  }
}

/** 诊断快照：一次扫完，返回「人话结论 + 机器可读字段」 */
async function buildDiag() {
  const checks = [];
  const add = (id, level, title, detail, fix) =>
    checks.push({ id, level, title, detail: detail == null ? "" : String(detail), fix: fix || "", group: DIAG_GROUP[id] || "其他" });
  // 返回体里给页面的三块汇总（检查项里也会重复显示关键信息）
  let visPublic = null, bkPublic = null, cfgPublic = null;

  const totalGB = Number((os.totalmem() / 2 ** 30).toFixed(1));
  const freeGB = Number((os.freemem() / 2 ** 30).toFixed(1));

  // ---- 服务 ----
  const upMin = Number(((Date.now() - process.uptime() * 1000) / 60000).toFixed(0));
  add("server", "ok", "服务在跑", `127.0.0.1:${PORT} · pid ${process.pid} · 运行 ${process.uptime() < 3600 ? Math.max(1, Math.round(process.uptime() / 60)) + " 分钟" : upMin + " 分钟"}`);
  add("bind", "ok", "只绑回环地址", "127.0.0.1（外部机器连不进来）");
  add("busy", activeChats > 0 ? "warn" : "ok", "并发对话", activeChats > 0 ? `${activeChats} 个进行中（此时切模型/卸载会被拒绝）` : "空闲（0 个进行中）");

  // ---- 版本 ----
  add("version", "ok", "版本", `v${APP_VERSION}${BUILD.commit ? " · " + BUILD.commit + (BUILD.dirty ? "（有未提交改动）" : "") : BUILD.builtAt ? " · 打包 " + BUILD.builtAt.slice(0, 16).replace("T", " ") : ""}`);

  // ---- 运行库 / 系统 ----
  add("msvcp", hasMsvcp() ? "ok" : "error", "VC++ 运行库",
    hasMsvcp() ? "msvcp140.dll 已安装" : "System32 里找不到 msvcp140.dll",
    hasMsvcp() ? "" : "装安装目录里的 vc_redist.x64.exe（或 aka.ms/vs/17/release/vc_redist.x64.exe），否则 llama 原生模块加载会失败");
  add("node", "ok", "运行时", `node ${process.version} · ${os.platform()} ${os.arch()} · ${os.cpus().length} 核`);
  add("mem", freeGB < 2 ? "error" : freeGB < 5 ? "warn" : "ok", "内存", `共 ${totalGB} GB · 可用 ${freeGB} GB`,
    freeGB < 2 ? "可用内存太少，加载 7B 级模型会失败；先卸载模型（/api/unload）或关掉其它程序" : freeGB < 5 ? "可用内存偏紧，尽量别同时预加载第二个模型" : "");

  // ---- 磁盘 ----
  try {
    const st = await statfs(MODEL_DIR);
    const freeDestGB = Number(((st.bavail * st.bsize) / 2 ** 30).toFixed(1));
    add("disk", freeDestGB < 2 ? "error" : freeDestGB < 5 ? "warn" : "ok", "磁盘余量", `${MODEL_DIR} · 剩 ${freeDestGB} GB`,
      freeDestGB < 2 ? "剩余不足 2GB：下载模型会失败，会话快照也可能写不进去" : "");
  } catch (e) {
    add("disk", "warn", "磁盘余量", "读不到模型目录: " + String(e?.message ?? e));
  }

  // ---- 后端 / 崩溃 ----
  const gpu = state.gpu || "?";
  const crashInfo = await recentCrashes();
  if (gpu === "vulkan") {
    add("backend", "ok", "推理后端", "Vulkan（核显加速）");
  } else {
    add("backend", "warn", "推理后端", `CPU（慢，但稳定）${backendNote.text ? " · " + backendNote.text : ""}`,
      crashInfo.length >= 2 ? "最近 10 分钟 Vulkan 崩过 ≥2 次，程序自己切了 CPU；确认稳定后可删掉 server\\vulkan-crash.log 再重启恢复 Vulkan" : "");
  }
  {
    const vis = String(process.env.GGML_VK_VISIBLE_DEVICES ?? "").trim();
    const names = gpuDeviceNames;
    if (!names.length) add("vkdevices", "warn", "显卡选择", "没有可选的 Vulkan 设备（CPU 后端）");
    else add("vkdevices", "ok", "显卡选择",
      vis ? `只用设备 ${vis}：${names.join(" / ")}` : `自动：全部 ${names.length} 个设备（${names.join(" / ")}）`,
      vis ? "" : "核显+独显的机器可在「设置 → 显卡」里指定独显（写 config.ini 的 vkDevices，重启生效）");
  }
  if (crashInfo.length) {
    add("crash", "warn", "崩溃记录", `最近 ${crashInfo.length} 次（10 分钟内计数）`,
      "生成中途断开（点停止/关窗口）会触发 Vulkan device lost；这也是「崩两次自动切 CPU」的依据");
  } else {
    add("crash", "ok", "崩溃记录", "最近 10 分钟没有崩溃");
  }

  // ---- 模型 ----
  let models = [];
  try { models = await scanModels(); } catch (e) { add("models", "error", "模型扫描", String(e?.message ?? e)); }
  add("models", models.length ? "ok" : "warn", "模型库", `${models.length} 个 .gguf · ${MODEL_DIR}`,
    models.length ? "" : "模型目录里没有 .gguf：用「模型 → 添加模型」嗅探，或下载一个入门模型");
  const kvActual = kvCacheInfo();
  if (state.file) {
    const ok = existsSync(path.join(MODEL_DIR, state.file));
    add("loaded", ok ? "ok" : "error", "已加载模型",
      `${state.file} · 上下文 ${state.contextSize} · ${state.layers} 层`,
      ok ? "" : "文件不见了：模型目录被移动/删除，请重新加载");
    const cached = state.sequence?.nextTokenIndex ?? 0;
    add("kv", "ok", "KV 缓存", `常驻序列 ${Number(cached) || 0} token · 复用 ${KV_REUSE ? "开" : "关"}`,
      KV_REUSE ? "" : "KV 复用关着（kvReuse=0）：每轮都会整段重算，慢但不影响正确性");
    const kvQ = state.kvQuant;
    const kvOk = kvQ === "q8_0" && kvActual.key === "q8_0";
    add("kvquant",
      kvOk ? "ok" : KV_QUANT_ON && kvActual.key === "f16" ? "warn" : "ok",
      "KV 缓存量化",
      kvActual.key ? `实际 ${kvActual.key}（请求 ${kvQ || "—"}）${kvActual.flashAttention === true ? " · flash attention 开" : ""}` : "未加载",
      !kvOk && KV_QUANT_ON
        ? (state.kvQuantFallback ? "量化没生效：" + state.kvQuantFallback : "请求 q8_0 但实际是 " + (kvActual.key || "未知") + "（后端可能不支持 flash attention）") + "；可试 KV_QUANT=q4_0"
        : "");
  } else {
    add("loaded", "warn", "已加载模型", "未加载（连界面都不能问答）", "点左上角「∫ 模型」选一个加载，或看「模型」页");
  }

  // ---- 会话 ----
  let files = [];
  try { files = (await readdir(SESSION_DIR)).filter((x) => x.endsWith(".json")); } catch {}
  let bad = 0, bytes = 0, maxBytes = 0;
  for (const f of files) {
    try {
      const st = await stat(path.join(SESSION_DIR, f));
      bytes += st.size;
      if (st.size > maxBytes) maxBytes = st.size;
      JSON.parse(await readFile(path.join(SESSION_DIR, f), "utf8"));
    } catch { bad++; }
  }
  add("sessions", bad ? "error" : "ok", "会话",
    `${files.length} 个 · ${(bytes / 1024).toFixed(0)} KB${bad ? ` · ${bad} 个损坏` : ""}`,
    bad ? "有会话文件不是合法 JSON（多半是写盘时被打断）：坏的会被列表跳过，建议先备份再删" : "");

  // ---- 备份 ----
  try {
    const bk = await backupConfig();
    add("backup", bk.enabled && bk.dir ? "ok" : "warn", "会话备份",
      bk.enabled && bk.dir ? `开 · ${bk.dir}` : "未开启（会话只在这台机器上）",
      bk.enabled ? "" : "设置 → 工具 → 会话备份：指向另一块盘/U 盘，防整盘坏");
  } catch {}

  // ---- 文档检索 ----
  try {
    const rs = ragStatus();
    add("rag", rs.files ? "ok" : "warn", "文档检索",
      `${rs.files} 个文件 / ${rs.chunks} 段`,
      rs.files ? "" : "workspace 里还没有可索引的文档（md/txt/docx/pdf）");
  } catch {}

  // ---- 插件 ----
  try {
    const items = pluginState.items || [];
    const errs = items.filter((x) => !x.ok);
    add("plugins", errs.length ? "error" : "ok", "插件",
      `${activePlugins().length} 个可用 / ${items.length} 个文件${errs.length ? " · " + errs.length + " 个加载失败" : ""}`,
      errs.length ? errs.map((x) => x.file + ": " + x.error).join(" | ") : "");
  } catch {}


  // ---- 日志体积（日志只增不减，跑几个月能到几百 MB；调试包只取尾部）----
  try {
    const lf = logCandidates().find((p) => existsSync(p));
    if (!lf) {
      add("logs", "ok", "日志体积", "还没有 app.log（服务启动后才写第一行）");
    } else {
      const st = await stat(lf);
      const mb = st.size / 1024 / 1024;
      add("logs", mb > 200 ? "error" : mb > 50 ? "warn" : "ok", "日志体积",
        lf + " · " + (mb < 1 ? Math.max(1, Math.round(st.size / 1024)) + " KB" : mb.toFixed(1) + " MB") +
        " · 最后写入 " + new Date(st.mtimeMs).toISOString().slice(0, 16).replace("T", " "),
        mb > 50 ? "日志偏大：确认没有要回查的内容后可以删掉这个文件（服务重启会新建）；调试工具导出诊断包只取尾部 500 行" : "");
    }
  } catch (e) {
    add("logs", "warn", "日志体积", "读不到日志：" + String(e?.message ?? e));
  }

  // ---- WebView2 运行时（主界面窗口、调试窗口都靠它）----
  {
    const wv2 = webview2Runtime();
    add("webview2", wv2.version ? "ok" : "warn", "WebView2 运行时",
      wv2.version ? "v" + wv2.version + " · " + wv2.dir : "没找到 WebView2 运行时（Microsoft Edge WebView2 Runtime）",
      wv2.version ? "" : "装 Evergreen WebView2 Runtime（aka.ms/webview2）；缺了它主界面窗口和调试窗口都开不了，只能退化成浏览器标签页");
  }

  // ---- config.ini（便携包的关键配置都在这里；写错了只会表现为「怎么老是 CPU / 端口不对」）----
  {
    const cfgFile = path.join(HERE, "..", "config.ini");
    let cfg = {};
    try { cfg = await readConfigIni(); } catch {}
    const problems = [];
    const notes = [];
    const exists = existsSync(cfgFile);
    if (!exists) {
      notes.push("开发目录没有 config.ini（走环境变量/默认值，模型目录 " + MODEL_DIR + "）");
    } else {
      notes.push("modelDir=" + (String(cfg.modelDir || "").trim() || "（空 = 便携默认，实际 " + MODEL_DIR + "）"));
      notes.push("port=" + (cfg.port || PORT));
      if (cfg.gpu) notes.push("gpu=" + cfg.gpu);
      if (cfg.vkDevices) notes.push("vkDevices=" + cfg.vkDevices);
      const cfgPort = Number(cfg.port);
      if (Number.isFinite(cfgPort) && cfgPort !== PORT) problems.push("port=" + cfg.port + " 与实际监听 " + PORT + " 不一致（启动器或环境变量覆盖了它）");
      for (const [k, label] of [["visionModel", "视觉模型"], ["visionMmproj", "视觉投影"]]) {
        const v = String(cfg[k] || "").trim();
        if (!v) continue;
        const abs = path.isAbsolute(v) ? v : path.join(MODEL_DIR, v);
        if (!existsSync(abs)) problems.push(label + "（config.ini 的 " + k + "）指向不存在的文件：" + v);
      }
      const devs = Array.isArray(gpuDeviceNames) ? gpuDeviceNames.length : 0;
      const picked = String(cfg.vkDevices || "").split(",").map((x) => Number(x.trim())).filter((n) => Number.isFinite(n));
      if (devs && picked.some((n) => n < 0 || n >= devs)) problems.push("vkDevices=" + cfg.vkDevices + " 超出可用设备（共 " + devs + " 个）");
    }
    const missingFile = problems.some((p) => p.indexOf("不存在的文件") >= 0);
    add("config", missingFile ? "error" : problems.length ? "warn" : "ok", "配置",
      cfgFile + " · " + notes.join(" · "),
      problems.length ? problems.join("；") + "（改完要重启应用才生效）" : "");
    cfgPublic = {
      file: cfgFile, exists,
      modelDir: String(cfg.modelDir || ""), port: String(cfg.port || ""), gpu: String(cfg.gpu || ""),
      vkDevices: String(cfg.vkDevices || ""), visionModel: String(cfg.visionModel || ""), visionMmproj: String(cfg.visionMmproj || ""),
    };
  }

  // ---- 视觉 sidecar（v1.3.x 的主打能力；发图 500 时这里是第一现场）----
  try {
    const vis = await visionState();
    const comp = existsSync(llamaServerPath());
    const packInfo = vis.pack || {};
    const pair = vis.selected ? vis.selected.model + " + " + vis.selected.mmproj : "";
    const detail = "8101 · " +
      (vis.running ? "运行中 pid " + vis.pid + (vis.model ? " · " + path.basename(vis.model) : "") : "未运行（发图时自动拉起，首图 6–12s）") +
      " · 配对 " + (pair || "无") + " · 上下文 " + vis.context +
      (vis.idleExitSec ? " · 闲置 " + vis.idleExitSec + " 秒退出" : " · 闲置不退出") +
      (vis.autoRestoreSec ? " · 看完图 " + vis.autoRestoreSec + " 秒装回文本模型" : "") +
      " · 增强包 " + (comp ? { pack: "已安装", legacy: "老版本自带", tools: "开发目录" }[packInfo.source] || "已安装" : "未安装（可选）");
    let level = "ok", fix = "";
    if (!comp) {
      // v1.6.0：视觉组件不再是主包的一部分，没装只是「可选能力未启用」，不是故障
      level = "warn";
      fix = "视觉增强包未安装（可选，约 40MB）：设置 → 视觉 → 安装视觉增强包；不看图可以忽略";
    } else if (!pair) {
      level = "warn";
      fix = "没有可用的「模型 + mmproj」组合：把 mmproj 放到 " + path.join(MODEL_DIR, "mmproj") + " 下，或在 config.ini 指定 visionModel / visionMmproj";
    } else if (vis.error) {
      level = "warn";
      fix = "上次视觉启动/请求失败：" + String(vis.error).slice(0, 160) + "；点「重读」或查看日志尾部（vision.log）";
    }
    add("vision", level, "视觉 sidecar", detail, fix);
    visPublic = {
      running: vis.running, port: vis.port, pid: vis.pid || null, model: vis.model, mmproj: vis.mmproj,
      pairs: Array.isArray(vis.pairs) ? vis.pairs.length : 0, selected: vis.selected || null,
      context: vis.context, idleExitSec: vis.idleExitSec, autoRestoreSec: vis.autoRestoreSec,
      error: vis.error || "", component: comp, note: vis.note || "", pack: packInfo,
    };
  } catch (e) {
    add("vision", "warn", "视觉 sidecar", "读不到状态：" + String(e?.message ?? e));
  }

  // ---- 会话备份（2026-11-10 修：这里原来调用了不存在的 backupConfig()，
  //      异常被空 catch 吞掉，导致「会话备份」这项从 11-04 起就没出现在页面上）----
  try {
    const bk = await readBackupConfig();
    let lastAt = backupState.lastRunAt || 0;
    if (bk.enabled && bk.dir) {
      try {
        const meta = JSON.parse(await readFile(path.join(resolveBackupDir(bk.dir), "backup.json"), "utf8"));
        if (Number(meta.updatedAt) > lastAt) lastAt = Number(meta.updatedAt);
      } catch {}
    }
    const last = backupState.lastResult;
    if (!bk.enabled || !bk.dir) {
      add("backup", "warn", "会话备份", "未开启（会话只在这台机器上）",
        "设置 → 工具 → 会话备份：指向另一块盘/U 盘，防整盘坏或误删");
    } else if (last && last.ok === false) {
      add("backup", "warn", "会话备份",
        bk.dir + " · 上次失败：" + String(last.error || last.skipped || "未知") + (lastAt ? " · " + fmtAgo(lastAt) : ""),
        "检查备份目录是否可写、网络盘是否在线；备份失败不会打断对话");
    } else {
      add("backup", lastAt ? "ok" : "warn", "会话备份",
        bk.dir + (lastAt ? " · 最近成功 " + fmtAgo(lastAt) : " · 还没跑过第一次") + " · 每 " + bk.intervalMin + " 分钟",
        lastAt ? "" : "启动后 1 分钟内会自动跑第一次；也可以在设置里点「立即备份」");
    }
    bkPublic = { enabled: !!bk.enabled, dir: bk.dir || "", lastRunAt: lastAt, lastOk: last ? last.ok !== false : null, error: String(last?.error || ""), intervalMin: bk.intervalMin };
  } catch (e) {
    add("backup", "warn", "会话备份", "读备份配置失败：" + String(e?.message ?? e));
  }

  // ---- 文档索引新鲜度（有索引才报；ragWalk 结果缓存 60 秒）----
  try {
    const fr = await ragFreshness();
    if (fr.files > 0) {
      const lag = Number(fr.newest) - Number(fr.builtAt);
      add("ragfresh", lag > 60 * 1000 ? "warn" : "ok", "索引新鲜度",
        (fr.builtAt ? "索引 " + new Date(fr.builtAt).toISOString().slice(0, 16).replace("T", " ") : "索引时间未知") +
        " · 最新文档 " + (fr.newest ? new Date(fr.newest).toISOString().slice(0, 16).replace("T", " ") : "—") +
        " · " + fr.files + " 文件 / " + fr.chunks + " 段",
        lag > 60 * 1000 ? "workspace 里有比索引更新的文档（新了 " + fmtSpan(lag) + "）：点「重建文档索引」，或等下一次检索自动增量同步" : "");
    }
  } catch (e) {
    add("ragfresh", "warn", "索引新鲜度", "算不出来：" + String(e?.message ?? e));
  }

  // ---- 源码与发布包一致性 ----
  const distApp = path.join(MODEL_DIR, "dist", "QingYaoTP AILauncher", "app");
  if (existsSync(distApp)) {
    const pairs = ["app.mjs", "app.html", "doc-extract.mjs", "debug.html", "localai-debug.mjs", "diag-zip.mjs"];
    const drifted = [];
    for (const name of pairs) {
      const a = await fileHash(path.join(HERE, name));
      const b = await fileHash(path.join(distApp, name));
      if (a && b && a !== b) drifted.push(name);
    }
    add("dist", drifted.length ? "warn" : "ok", "发布包与源码",
      drifted.length ? `${drifted.join("、")} 与 dist 不一致` : "六份文件哈希一致",
      drifted.length ? "改完源码要拷进 dist\\QingYaoTP AILauncher\\app\\，否则发布包跑的是旧代码" : "");
  }

  const summary = {
    error: checks.filter((c) => c.level === "error").length,
    warn: checks.filter((c) => c.level === "warn").length,
    ok: checks.filter((c) => c.level === "ok").length,
  };
  // 「这项从什么时候开始坏/好」：进程内追踪 + 历史文件恢复（重启后徽标不回零）
  await loadDiagHistory();
  const nowIso = new Date().toISOString();
  for (const c of checks) {
    diagTitles.set(c.id, c.title);
    const prev = diagTrack.get(c.id);
    if (!prev) diagTrack.set(c.id, { level: c.level, since: nowIso, changedAt: nowIso, count: 1 });
    else if (prev.level !== c.level) { prev.level = c.level; prev.since = nowIso; prev.changedAt = nowIso; prev.count = 1; }
    else prev.count = (Number(prev.count) || 0) + 1;
    const tr = diagTrack.get(c.id);
    c.since = tr.since;
    c.changedAt = tr.changedAt;
    c.streak = tr.count;
  }
  await recordDiagHistory(checks, summary);
  const hist = diagHistoryView(24, 200);

  return {
    now: new Date().toISOString(),
    version: { version: APP_VERSION, commit: BUILD.commit, dirty: BUILD.dirty, builtAt: BUILD.builtAt },
    server: { port: PORT, pid: process.pid, uptimeSec: Math.round(process.uptime()), activeChats, gpu, backendNote: backendNote.text },
    model: { file: state.file || "", context: state.contextSize || 0, layers: state.layers || 0, cachedTokens: state.sequence?.nextTokenIndex ?? 0, kvReuse: KV_REUSE, kvQuant: state.kvQuant, kvQuantFallback: state.kvQuantFallback, kvQuantActual: kvActual, count: models.length },
    system: { totalGB, freeGB, cpus: os.cpus().length, platform: os.platform(), arch: os.arch(), node: process.version },
    paths: { dir: HERE, modelDir: MODEL_DIR, sessions: SESSION_DIR, logs: logCandidates().find((p) => existsSync(p)) || logCandidates()[0], crashLog: CRASH_LOG },
    checks,
    summary,
    history: { points: diagLines.length, since: diagLines.length ? diagLines[0].t : null, changes: hist.changes },
    vision: visPublic,
    backup: bkPublic,
    config: cfgPublic,
  };
}


/**
 * 人话诊断报告：调试页「复制报告」的文本版 + 导出包里 REPORT.txt 用同一份格式。
 * 重点是每条检查都带 fix —— 拿到报告的人不用再问「那我该怎么办」。
 */
function diagReportText(diag, res) {
  const L = [];
  const lm = (ts) => new Date(ts).toISOString().slice(0, 16).replace("T", " ");
  L.push("QingYaoTP AILauncher（本地 AI）· Debugging Tool 诊断报告");
  L.push("生成时间: " + lm(Date.now()));
  L.push("版本: v" + diag.version.version + (diag.version.commit ? " (" + diag.version.commit + (diag.version.dirty ? " 未提交" : "") + ")" : diag.version.builtAt ? " 打包 " + diag.version.builtAt.slice(0, 16).replace("T", " ") : ""));
  L.push("服务: 127.0.0.1:" + diag.server.port + " · pid " + diag.server.pid + " · 已运行 " + fmtSpan((diag.server.uptimeSec || 0) * 1000) + " · 后端 " + diag.server.gpu);
  L.push("系统: " + diag.system.platform + " " + diag.system.arch + " · " + diag.system.cpus + " 核 · 内存 " + diag.system.totalGB + " GB（可用 " + diag.system.freeGB + "） · node " + diag.system.node);
  L.push("模型: " + (diag.model.file || "未加载") + " · 上下文 " + diag.model.context + " · " + diag.model.layers + " 层 · KV 常驻 " + diag.model.cachedTokens + " token");
  if (res) {
    const c = res.cpu || {}, m = res.mem || {}, p = res.proc || {}, d = res.disk;
    L.push("实时资源: CPU " + (typeof c.usagePct === "number" ? c.usagePct + "%" : "—") +
      " · 内存 " + m.usedGB + "/" + m.totalGB + " GB (" + m.usedPct + "%)" +
      " · 进程 RSS " + p.rssMB + " MB · 磁盘剩余 " + (d && d.path ? d.freeGB + " GB" : "—"));
  }
  if (diag.config) L.push("配置: " + diag.config.file + (diag.config.exists ? "（modelDir=" + (diag.config.modelDir || "空=便携默认") + "）" : "（不存在，用默认值）"));
  if (diag.vision) L.push("视觉: 8101 " + (diag.vision.running ? "运行中 pid " + diag.vision.pid : "未运行") + " · 配对 " + (diag.vision.selected ? diag.vision.selected.model + " + " + diag.vision.selected.mmproj : "无") + " · 上下文 " + diag.vision.context);
  if (diag.backup) L.push("备份: " + (diag.backup.enabled ? diag.backup.dir + (diag.backup.lastRunAt ? " · 最近成功 " + fmtAgo(diag.backup.lastRunAt) : " · 还没跑过") : "未开启"));
  L.push("");
  L.push("--- 检查（错误 " + diag.summary.error + " / 警告 " + diag.summary.warn + " / 正常 " + diag.summary.ok + "）---");
  for (const c of diag.checks) {
    const tag = c.level === "error" ? "[错误]" : c.level === "warn" ? "[警告]" : "[正常]";
    L.push(tag + " " + c.title + " — " + c.detail + (c.fix ? "\n      → " + c.fix : ""));
  }
  L.push("");
  L.push("--- 说明 ---");
  L.push("这个包由 QingYaoTP AILauncher 的 Debugging Tool 生成，内容：本报告、diag.json（原始数据）、");
  L.push("app.log/崩溃日志/视觉日志的尾部、消毒后的 config.ini（模型目录替换成 <MODEL_DIR>）。");
  L.push("排查够用；如果要把包发给别人，自己再看一眼 logs 里有没有私人内容。");
  return L.join("\n");
}

/** 导出诊断包：REPORT + diag.json + 日志尾部 + 消毒 config，打成零依赖 store zip */
async function buildDiagBundle() {
  const diag = await buildDiag();
  let resources = null;
  try { resources = await buildResources(); } catch {}
  const pad = (n) => String(n).padStart(2, "0");
  const now = new Date();
  const stamp = now.getFullYear() + pad(now.getMonth() + 1) + pad(now.getDate()) + "-" + pad(now.getHours()) + pad(now.getMinutes()) + pad(now.getSeconds());
  const entries = [];
  const push = (name, data) => entries.push({ name, data: Buffer.isBuffer(data) ? data : Buffer.from(String(data ?? ""), "utf8") });

  push("README.txt", [
    "QingYaoTP AILauncher · 诊断包",
    "生成时间: " + now.toISOString(),
    "版本: v" + APP_VERSION + (BUILD.commit ? " (" + BUILD.commit + ")" : ""),
    "",
    "怎么用：把整个 zip 交给维护者（或自己留着回溯）。",
    "  REPORT.txt   人话报告（先看这个）",
    "  diag.json    机器可读的完整诊断（检查项 + 实时资源）",
    "  logs/        应用日志 / 崩溃记录 / 视觉 sidecar 日志的尾部",
    "  config.ini.sanitized  当前 config.ini（模型目录已替换成 <MODEL_DIR>，本机绝对路径不外泄）",
    "  manifest.json 文件清单与 sha256",
    "",
    "隐私：日志里可能有你的提问片段；发出去前先扫一眼。",
  ].join("\n"));

  push("REPORT.txt", diagReportText(diag, resources));
  push("diag.json", JSON.stringify({ diag, resources }, null, 2));

  const appLog = logCandidates().find((p) => existsSync(p));
  if (appLog) {
    const t = await tailText(appLog, 500);
    push("logs/app.tail.txt", "# " + (t.file || appLog) + "\n" + (t.text || ""));
  }
  if (existsSync(CRASH_LOG)) {
    try { push("logs/crash.log", await readFile(CRASH_LOG)); } catch {}
  }
  if (existsSync(VISION_LOG)) {
    const t = await tailText(VISION_LOG, 200);
    push("logs/vision.tail.txt", "# " + VISION_LOG + "\n" + (t.text || ""));
  }
  {
    const cfgFile = path.join(HERE, "..", "config.ini");
    if (existsSync(cfgFile)) {
      let text = await readFile(cfgFile, "utf8");
      text = text.split(MODEL_DIR).join("<MODEL_DIR>");
      try { text = text.split(os.homedir()).join("<HOME>"); } catch {}
      push("config.ini.sanitized", text);
    } else {
      push("config.ini.sanitized", "（这份程序目录里没有 config.ini：开发目录或尚未生成）\n实际模型目录: <MODEL_DIR>\n");
    }
  }

  const manifest = {
    app: "QingYaoTP AILauncher",
    kind: "diagnostics",
    version: APP_VERSION,
    commit: BUILD.commit || "",
    createdAt: now.toISOString(),
    summary: diag.summary,
    files: entries.map((e) => ({ name: e.name, bytes: e.data.length, sha256: zipSha256(e.data) })),
  };
  push("manifest.json", JSON.stringify(manifest, null, 2));

  return { zip: zipStore(entries, now), name: "qy-diagnostics-" + stamp + ".zip", stamp, entries: entries.length };
}

/**
 * 实时资源快照（Debugging Tool 的「实时资源」卡用，2 秒轮询）。
 * CPU 占用率用两次 os.cpus() 的 delta 计算；服务刚起来第一次调用没有基准，usagePct 为 null。
 */
let cpuPrev = null;
function cpuUsagePct() {
  const cpus = os.cpus();
  let idle = 0, total = 0;
  for (const c of cpus) {
    const t = c.times || {};
    idle += t.idle || 0;
    total += (t.user || 0) + (t.nice || 0) + (t.sys || 0) + (t.idle || 0) + (t.irq || 0);
  }
  let pct = null;
  if (cpuPrev) {
    const dTotal = total - cpuPrev.total;
    const dIdle = idle - cpuPrev.idle;
    if (dTotal > 0) pct = Math.min(100, Math.max(0, Math.round((1 - dIdle / dTotal) * 100)));
  }
  cpuPrev = { idle, total };
  return { pct, model: (cpus[0]?.model || "").trim(), cores: cpus.length };
}

/** 进程 + 系统 + 模型的实时占用：给调试页画条、给 CLI 看数字 */
async function buildResources() {
  const memTotal = os.totalmem();
  const memFree = os.freemem();
  const used = Math.max(0, memTotal - memFree);
  const cpu = cpuUsagePct();
  const proc = process.memoryUsage();
  let disk = null;
  try {
    const st = await statfs(MODEL_DIR);
    disk = {
      path: MODEL_DIR,
      totalGB: +((st.blocks * st.bsize) / 2 ** 30).toFixed(1),
      freeGB: +((st.bavail * st.bsize) / 2 ** 30).toFixed(1),
    };
  } catch {}
  return {
    now: new Date().toISOString(),
    cpu: { usagePct: cpu.pct, cores: cpu.cores, model: cpu.model },
    mem: {
      totalGB: +(memTotal / 2 ** 30).toFixed(2),
      usedGB: +(used / 2 ** 30).toFixed(2),
      freeGB: +(memFree / 2 ** 30).toFixed(2),
      usedPct: Math.round((used / memTotal) * 100),
    },
    proc: {
      pid: process.pid,
      uptimeSec: Math.round(process.uptime()),
      rssMB: Math.round(proc.rss / 2 ** 20),
      heapUsedMB: Math.round(proc.heapUsed / 2 ** 20),
      externalMB: Math.round(proc.external / 2 ** 20),
    },
    disk,
    model: {
      file: state.file || "",
      context: state.contextSize || 0,
      layers: state.layers || 0,
      gpu: state.gpu || "",
      kvQuant: state.kvQuant || "",
      kvQuantActual: kvCacheInfo(),
      kvReuse: KV_REUSE,
      cachedTokens: state.sequence?.nextTokenIndex ?? 0,
      activeChats,
    },
    crash: (await recentCrashes()).length,
  };
}

// ---------------------------------------------------------------- 首次启动：自动检查用户配置
let gpuCache = null;
/** GPU 列表（名称 + 显存）：Windows 用 CIM 查；只查一次，失败返回空数组 */
function detectGpus() {
  if (gpuCache) return gpuCache;
  gpuCache = [];
  try {
    const ps = spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command",
      "Get-CimInstance Win32_VideoController | Select-Object Name,AdapterRAM | ConvertTo-Json -Compress"],
      { encoding: "utf8", timeout: 6000, windowsHide: true });
    const raw = String(ps.stdout || "").trim();
    if (raw) {
      const arr = JSON.parse(raw);
      for (const g of Array.isArray(arr) ? arr : [arr]) {
        const name = String(g?.Name || "").trim();
        if (!name) continue;
        const bytes = Number(g?.AdapterRAM) || 0;
        gpuCache.push({ name, vramGB: bytes > 0 ? +(bytes / 1024 ** 3).toFixed(1) : null });
      }
    }
  } catch {}
  return gpuCache;
}

/** 读 config.ini 的 key=value（没有该文件时返回 {}；开发目录就是这样） */
async function readConfigIni() {
  const file = path.join(HERE, "..", "config.ini");
  if (!existsSync(file)) return {};
  try {
    const out = {};
    for (const line of (await readFile(file, "utf8")).split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*?)\s*$/);
      if (m) out[m[1]] = m[2];
    }
    return out;
  } catch { return {}; }
}

/** 写 config.ini：只更新已知 key，保留注释；没有该文件（开发目录）就不写 */
async function updateConfigFile(file, patch) {
  if (!existsSync(file)) return { wrote: false, reason: "没有 config.ini（开发目录），跳过" };
  const text = await readFile(file, "utf8");
  const lines = text.split(/\r?\n/);
  const want = new Map(Object.entries(patch));
  const out = lines.map((line) => {
    const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=/);
    if (m && want.has(m[1])) {
      const val = String(want.get(m[1]));
      want.delete(m[1]);
      return m[1] + "=" + val;
    }
    return line;
  });
  for (const [k, v] of want) out.push(k + "=" + v);
  while (out.length && out[out.length - 1].trim() === "") out.pop();
  await writeFile(file, out.join("\r\n") + "\r\n", "utf8");
  return { wrote: true, path: file };
}

async function buildSysinfo() {
  const totalGB = os.totalmem() / 1024 ** 3;
  const freeGB = os.freemem() / 1024 ** 3;
  const cpus = os.cpus();
  const models = await scanModels().catch(() => []);
  const gpus = detectGpus();
  const gpuVramGB = gpus.reduce((m, g) => Math.max(m, Number(g.vramGB) || 0), 0) || null;
  let disk = null;
  try {
    const st = await statfs(MODEL_DIR);
    disk = {
      path: MODEL_DIR,
      freeGB: +((st.bavail * st.bsize) / 2 ** 30).toFixed(1),
      totalGB: +((st.blocks * st.bsize) / 2 ** 30).toFixed(1),
    };
  } catch {}
  const rec = recommendConfig({
    ramTotalGB: +totalGB.toFixed(1),
    ramFreeGB: +freeGB.toFixed(1),
    vramGB: gpuVramGB || 0,
    hasVulkan: state.gpu === "vulkan",
    cpuCores: cpus.length,
    models,
  });
  const vc = hasMsvcp();
  const checks = [
    { id: "cpu", level: "ok", title: "CPU", detail: `${(cpus[0]?.model ?? "unknown").trim()} · ${cpus.length} 核` },
    { id: "ram", level: totalGB < 8 ? "error" : totalGB < 12 ? "warn" : "ok", title: "内存", detail: `共 ${totalGB.toFixed(1)}GB · 可用 ${freeGB.toFixed(1)}GB`, fix: totalGB < 8 ? "低于 8GB 只能跑 0.5B 级小模型" : "" },
    { id: "gpu", level: gpus.length ? "ok" : "warn", title: "显卡", detail: gpus.length ? gpus.map((g) => g.name + (g.vramGB ? "（" + g.vramGB + "GB）" : "（共享内存）")).join(" / ") : "没读到显卡信息", fix: "" },
    { id: "vulkan", level: state.gpu === "vulkan" ? "ok" : "warn", title: "推理后端", detail: state.gpu === "vulkan" ? "Vulkan 可用（GPU 加速）" : `CPU（${backendNote.text || "Vulkan 不可用"}）`, fix: "" },
    { id: "vc", level: vc ? "ok" : "error", title: "VC++ 运行库", detail: vc ? "msvcp140.dll 已安装" : "缺少 msvcp140.dll", fix: vc ? "" : "装安装目录里的 vc_redist.x64.exe（或 aka.ms/vs/17/release/vc_redist.x64.exe）" },
    { id: "disk", level: !disk ? "warn" : disk.freeGB < 2 ? "error" : disk.freeGB < 5 ? "warn" : "ok", title: "磁盘", detail: disk ? `${disk.path} · 剩 ${disk.freeGB}GB` : "读不到模型目录", fix: disk && disk.freeGB < 2 ? "剩余不足 2GB：模型下载会失败" : "" },
    { id: "models", level: models.length ? "ok" : "warn", title: "已有模型", detail: `${models.length} 个 .gguf`, fix: models.length ? "" : "本机还没有模型，推荐先下载 " + rec.model.label },
    (() => {
      const vis = String(process.env.GGML_VK_VISIBLE_DEVICES ?? "").trim();
      const names = gpuDeviceNames;
      if (!names.length) return { id: "vkdevices", level: "warn", title: "显卡选择", detail: "CPU 后端：没有可选的 Vulkan 设备", fix: "" };
      return { id: "vkdevices", level: "ok", title: "显卡选择", detail: vis ? `只用设备 ${vis}（${names.join(" / ")}）` : `自动：全部 ${names.length} 个设备（${names.join(" / ")}）`, fix: "" };
    })(),
  ];
  const onboarding = await readOnboarding().catch(() => ({ done: false }));
  const mdMeta = await readModelDirMeta().catch(() => null);
  return {
    app: { name: APP_NAME, sub: APP_SUB, version: APP_VERSION },
    cpu: (cpus[0]?.model ?? "unknown").trim(),
    cores: cpus.length,
    ramTotalGB: +totalGB.toFixed(1),
    ramFreeGB: +freeGB.toFixed(1),
    gpus,
    gpuVramGB,
    hasVulkan: state.gpu === "vulkan",
    backend: state.gpu ?? "未初始化",
    backendNote: backendNote.text,
    vcRuntime: vc,
    disk,
    modelDir: MODEL_DIR,
    modelDirInfo: mdMeta ? { ...mdMeta, modelCount: models.length } : null,
    modelCount: models.length,
    models: models.map((m) => m.file),
    checks,
    recommend: { ...rec, id: rec.model.id, reason: rec.reason },
    catalog: CATALOG_MODELS,
    firstRunDone: onboarding.done === true,
  };
}

async function applyFirstRunConfig(body = {}) {
  const info = await buildSysinfo();
  const rec = info.recommend;
  if (body && body.dryRun === true) {
    // 探针/演练用：只回建议，不写 config.ini、不加载模型
    const present = rec.model.existing || existsSync(path.join(MODEL_DIR, rec.model.file));
    return { ok: true, dryRun: true, recommended: rec, present, loaded: false, applied: null, needRestart: false, note: "dry-run：只给建议，未写 config.ini、未加载模型" };
  }
  const configPath = path.join(HERE, "..", "config.ini");
  const patch = {
    autoLoad: rec.model.file,
    contextSize: String(rec.contextSize),
    kvReuse: "1",
    kvQuant: rec.kvQuant,
    gpu: "auto",
  };
  let wrote = false;
  let writeNote = "";
  try {
    const r = await updateConfigFile(configPath, patch);
    wrote = r.wrote === true;
    writeNote = r.wrote ? "已写入 config.ini（下次启动生效）" : "开发目录没有 config.ini，跳过写配置";
  } catch (e) {
    writeNote = "写 config.ini 失败：" + String(e?.message ?? e).slice(0, 160);
  }
  try {
    await writeOnboardingState({ done: true, appliedAt: Date.now() });
  } catch {}
  // 模型已经在本地就立即按推荐上下文加载，省得用户再点一次
  let loaded = false;
  let loadError = "";
  const present = rec.model.existing || existsSync(path.join(MODEL_DIR, rec.model.file));
  if (present && !state.loading && activeChats === 0) {
    try {
      await loadModel(rec.model.file, rec.contextSize);
      loaded = true;
    } catch (e) {
      loadError = String(e?.message ?? e).slice(0, 200);
    }
  }
  return {
    ok: true,
    applied: { ...patch, configPath, wrote },
    recommended: rec,
    present,
    loaded,
    loadError,
    needRestart: true,
    note: writeNote + (present ? (loaded ? "；模型已按建议加载" : "；模型已存在，加载失败：" + loadError) : "；模型还没下载，请先下载 " + rec.model.label),
  };
}

/** 请求体上限：防止超大 POST 撑爆内存 */
const MAX_BODY_BYTES = 4 * 1024 * 1024;

// ---------------------------------------------------------------- 语音合成（TTS）
/**
 * 两套引擎，按顺序尝试：
 *  - piper：离线神经网络 TTS（TTS_DIR\piper\piper.exe + TTS_DIR\voices\*.onnx）
 *           中文实测约 4 倍实时，音质明显好于系统语音
 *  - sapi ：Windows 自带语音（Huihui），piper 缺失或失败时兜底，保证"至少能出声"
 *
 * 目录约定与模型一致：默认 <MODEL_DIR>\tts，可用 TTS_DIR 覆盖。
 */
const TTS_DIR = process.env.TTS_DIR ?? path.join(MODEL_DIR, "tts");
const TTS_PIPER = path.join(TTS_DIR, "piper", "piper.exe");
const TTS_VOICES_DIR = path.join(TTS_DIR, "voices");
const TTS_CACHE_DIR = path.join(TTS_DIR, "cache");
/** 单次朗读的文本上限：超了截断，避免一口气合成十几分钟音频 */
const TTS_MAX_CHARS = 2000;
/** 每段送进 piper 的字数（按句号切，控制单次推理时长） */
const TTS_CHUNK = 260;


/** 在线引擎：Edge 神经语音（免费、无需 key，音质远好于离线模型，但需要联网） */
let MsEdgeTTS = null;
let EDGE_OUTPUT = null;
try {
  const m = await import("msedge-tts");
  MsEdgeTTS = m.MsEdgeTTS;
  EDGE_OUTPUT = m.OUTPUT_FORMAT;
} catch (e) {
  log("未启用 Edge 神经语音（msedge-tts 未安装）:", e.message);
}

const EDGE_VOICES = [
  { id: "zh-CN-XiaoxiaoNeural", label: "晓晓 · 自然女声" },
  { id: "zh-CN-XiaoyiNeural", label: "晓伊 · 活泼女声" },
  { id: "zh-CN-YunxiNeural", label: "云希 · 年轻男声" },
  { id: "zh-CN-YunjianNeural", label: "云健 · 沉稳男声" },
  { id: "zh-CN-YunyangNeural", label: "云扬 · 播报男声" },
];

/** 只列 phoneme_type=espeak 的 piper 音色：pinyin 模式的（chaowen/xiao_ya）会让 2023 版二进制崩 */
async function piperVoices() {
  try {
    const files = (await readdir(TTS_VOICES_DIR)).filter((f) => f.toLowerCase().endsWith(".onnx")).sort();
    const out = [];
    for (const f of files) {
      const id = f.replace(/\.onnx$/i, "");
      let usable = true;
      try {
        const cfg = JSON.parse(await readFile(path.join(TTS_VOICES_DIR, `${f}.json`), "utf8"));
        if (cfg.phoneme_type && cfg.phoneme_type !== "espeak") usable = false;
      } catch {}
      if (!usable) continue;
      out.push({ id, label: `${id.replace(/^zh_CN-/i, "").replace(/-medium$/i, "")}（离线）` });
    }
    return out;
  } catch {
    return [];
  }
}

async function ttsVoices() {
  const out = [];
  if (MsEdgeTTS) {
    for (const v of EDGE_VOICES) out.push({ id: `edge:${v.id}`, label: `${v.label}（在线）`, engine: "edge", online: true });
  }
  for (const v of await piperVoices()) out.push({ id: `piper:${v.id}`, label: v.label, engine: "piper", online: false });
  out.push({ id: "sapi:huihui", label: "Windows 内置 Huihui（离线兜底）", engine: "sapi", online: false });
  return out;
}

async function ttsState() {
  const voices = await ttsVoices();
  const piperOk = await stat(TTS_PIPER).then((s) => s.isFile()).catch(() => false);
  return {
    engine: MsEdgeTTS ? "edge" : piperOk ? "piper" : "sapi",
    edge: Boolean(MsEdgeTTS),
    piper: piperOk,
    voices,
    fallbackVoices: [{ id: "sapi:huihui", label: "Windows 内置（Huihui）", engine: "sapi", online: false }],
  };
}

/** 把 "edge:zh-CN-XiaoxiaoNeural" 拆成 ["edge", "zh-CN-XiaoxiaoNeural"] */
function splitVoice(voice) {
  const s = String(voice ?? "");
  const i = s.indexOf(":");
  return i < 0 ? ["", s] : [s.slice(0, i), s.slice(i + 1)];
}

/** Edge 神经语音合成，返回 MP3 */
async function edgeToMp3(text, voiceId, speed) {
  if (!MsEdgeTTS) throw new Error("Edge 引擎未加载");
  const tts = new MsEdgeTTS();
  try {
    await tts.setMetadata(voiceId, EDGE_OUTPUT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
    const rate = `${speed >= 1 ? "+" : ""}${Math.round((speed - 1) * 100)}%`;
    const chunks = [];
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Edge 合成超时")), 30000);
      const { audioStream } = tts.toStream(text, { rate });
      audioStream.on("data", (c) => chunks.push(c));
      audioStream.on("end", () => {
        clearTimeout(timer);
        resolve();
      });
      audioStream.on("error", (e) => {
        clearTimeout(timer);
        reject(e);
      });
    });
    const buf = Buffer.concat(chunks);
    if (!buf.length) throw new Error("Edge 返回空音频");
    return buf;
  } finally {
    try {
      tts.close();
    } catch {}
  }
}

/** 按标点切成小段，保证每段不超过 limit 个字 */
function splitForTts(text, limit = TTS_CHUNK) {
  const s = String(text).replace(/```[\s\S]*?```/g, "（代码块略）").replace(/[`*_#>]/g, "").trim();
  const parts = s.split(/(?<=[。！？!?；;\n])/);
  const out = [];
  let buf = "";
  for (const p of parts) {
    if ((buf + p).length > limit && buf) {
      out.push(buf);
      buf = "";
    }
    if (p.length > limit) {
      // 超长无标点：硬切
      for (let i = 0; i < p.length; i += limit) out.push(p.slice(i, i + limit));
    } else {
      buf += p;
    }
  }
  if (buf) out.push(buf);
  return out.length ? out : [s.slice(0, limit)];
}

/** 解析 WAV：取出 fmt 块与 data 块 */
function parseWav(buf) {
  let i = 12;
  let fmt = null;
  while (i + 8 <= buf.length) {
    const id = buf.toString("ascii", i, i + 4);
    const size = buf.readUInt32LE(i + 4);
    if (id === "fmt ") fmt = buf.subarray(i + 8, i + 8 + size);
    if (id === "data") return { fmt, data: buf.subarray(i + 8, i + 8 + size) };
    i += 8 + size + (size % 2);
  }
  return { fmt, data: buf.subarray(44) };
}

/** 把多段同格式音频拼成一个 WAV */
function buildWav(fmt, data) {
  const head = Buffer.alloc(20 + fmt.length + 8);
  head.write("RIFF", 0, "ascii");
  head.writeUInt32LE(head.length - 8 + data.length, 4); // RIFF size = 文件长度 - 8
  head.write("WAVE", 8, "ascii");
  head.write("fmt ", 12, "ascii");
  head.writeUInt32LE(fmt.length, 16);
  fmt.copy(head, 20);
  head.write("data", 20 + fmt.length, "ascii");
  head.writeUInt32LE(data.length, 24 + fmt.length);
  return Buffer.concat([head, data]);
}

/** 调 piper 合成一段文字到一个 wav 文件 */
function piperToWav(text, modelPath, lengthScale, outFile) {
  return new Promise((resolve, reject) => {
    const args = [
      "--model", modelPath,
      "--output_file", outFile,
      "--length_scale", String(lengthScale),
      "--sentence_silence", "0.15",
      "-q",
    ];
    const p = spawn(TTS_PIPER, args, { windowsHide: true });
    let err = "";
    p.stderr.on("data", (d) => {
      err += d.toString();
    });
    p.on("error", reject);
    p.on("close", (code) => (code === 0 ? resolve() : reject(new Error(err.trim() || `piper 退出码 ${code}`))));
    // 文字统一以 UTF-8 走 stdin，绕开 Windows 控制台代码页
    p.stdin.end(Buffer.from(text, "utf8"));
  });
}

/** 用 Windows 自带语音合成（兜底） */
function sapiToWav(text, speed, outFile) {
  return new Promise((resolve, reject) => {
    const txt = path.join(TTS_CACHE_DIR, `sapi-${randomUUID()}.txt`);
    const rate = Math.max(-10, Math.min(10, Math.round((speed - 1) * 10)));
    const q = (s) => `'${String(s).replace(/'/g, "''")}'`;
    const ps = [
      "$ErrorActionPreference = 'Stop'",
      "Add-Type -AssemblyName System.Speech",
      "$s = New-Object System.Speech.Synthesis.SpeechSynthesizer",
      `$s.Rate = ${rate}`,
      `$t = [System.IO.File]::ReadAllText(${q(txt)}, [System.Text.Encoding]::UTF8)`,
      // 读不到文本时必须显式失败：否则 Speak 什么都不做，会产出"只有文件头"的空音频
      "if (-not $t) { Write-Error 'TTS 文本为空'; exit 3 }",
      `$s.SetOutputToWaveFile(${q(outFile)})`,
      "$s.Speak($t)",
      "$s.Dispose()",
    ].join("; ");
    writeFile(txt, text, "utf8")
      .then(() => {
        const p = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], { windowsHide: true });
        let err = "";
        p.stderr.on("data", (d) => {
          err += d.toString();
        });
        p.on("error", reject);
        p.on("close", async (code) => {
          await unlink(txt).catch(() => {});
          code === 0 ? resolve() : reject(new Error(err.trim() || `sapi 退出码 ${code}`));
        });
      })
      .catch(reject);
  });
}

// 合成串行化：piper 是 CPU 密集型，并发只会互相拖慢
let ttsChain = Promise.resolve();

/**
 * 合成整段文本，返回 WAV 的 Buffer。
 * 命中缓存直接返回；多段按句子切开分别合成再拼接（首段出声更快、单段不超时）。
 */
/**
 * 合成整段文本。返回 { buf, mime, engine }。
 * 引擎链：用户选的引擎优先，失败依次降级（Edge 在线 → Piper 离线 → 系统内置）。
 * 缓存按「实际用的引擎」分开存，降级结果不会污染正常结果。
 */
async function synthesize(text, voice, speed) {
  const src = String(text ?? "").slice(0, TTS_MAX_CHARS).trim();
  if (!src) throw new Error("文本为空");
  const [wantEngine, wantVoice] = splitVoice(voice);
  const pv = await piperVoices();

  const chain = [];
  if (wantEngine === "edge" && MsEdgeTTS) chain.push(["edge", wantVoice]);
  if (wantEngine === "piper") chain.push(["piper", wantVoice]);
  if (wantEngine === "sapi") chain.push(["sapi", "huihui"]);
  if (MsEdgeTTS && !chain.some((c) => c[0] === "edge")) chain.push(["edge", EDGE_VOICES[0].id]);
  if (pv.length && !chain.some((c) => c[0] === "piper")) chain.push(["piper", pv[0].id]);
  if (!chain.some((c) => c[0] === "sapi")) chain.push(["sapi", "huihui"]);

  await mkdir(TTS_CACHE_DIR, { recursive: true });
  let lastErr = null;

  for (const [engine, vid] of chain) {
    const key = createHash("sha1").update(`${engine}|${vid}|${speed}|${src}`).digest("hex");
    const ext = engine === "edge" ? "mp3" : "wav";
    const cached = path.join(TTS_CACHE_DIR, `${key}.${ext}`);
    const mime = engine === "edge" ? "audio/mpeg" : "audio/wav";

    const hit = await readFile(cached).catch(() => null);
    if (hit) return { buf: hit, mime, engine };

    try {
      const run = () => renderAudio(engine, vid, src, speed, key);
      const buf = await ttsChain.then(run, run).finally(() => {});
      await writeFile(cached, buf);
      return { buf, mime, engine };
    } catch (e) {
      lastErr = e;
      log(`TTS ${engine} 失败，降级到下一个引擎:`, e.message);
    }
  }
  throw lastErr ?? new Error("没有可用的 TTS 引擎");
}

/** 真正调用某个引擎产出音频（piper/sapi 按句切片后拼接，edge 一次成篇） */
async function renderAudio(engine, vid, src, speed, key) {
  if (engine === "edge") return edgeToMp3(src, vid, speed);

  const lengthScale = Math.max(0.6, Math.min(1.8, 1 / speed));
  const chunks = splitForTts(src);
  const tmp = [];
  try {
    for (let i = 0; i < chunks.length; i += 1) {
      const out = path.join(TTS_CACHE_DIR, `${key}-${i}.wav`);
      tmp.push(out);
      if (engine === "piper") await piperToWav(chunks[i], path.join(TTS_VOICES_DIR, `${vid}.onnx`), lengthScale, out);
      else await sapiToWav(chunks[i], speed, out);
    }
    const bufs = await Promise.all(tmp.map((f) => readFile(f)));
    const parts = bufs.map(parseWav);
    const fmt = parts[0].fmt ?? bufs[0].subarray(20, 36);
    return buildWav(fmt, Buffer.concat(parts.map((p) => p.data)));
  } finally {
    await Promise.all(tmp.map((f) => unlink(f).catch(() => {})));
  }
}

/** 缓存太大就清理（按修改时间留最近 200MB） */
async function pruneTtsCache() {
  try {
    const files = await readdir(TTS_CACHE_DIR);
    const list = [];
    for (const f of files) {
      const full = path.join(TTS_CACHE_DIR, f);
      const st = await stat(full).catch(() => null);
      if (st && st.isFile() && /\.(wav|mp3)$/i.test(f)) list.push({ full, size: st.size, mtime: st.mtimeMs });
    }
    let total = list.reduce((a, b) => a + b.size, 0);
    if (total < 200 * 1024 * 1024) return;
    list.sort((a, b) => a.mtime - b.mtime);
    for (const item of list) {
      if (total < 150 * 1024 * 1024) break;
      await unlink(item.full).catch(() => {});
      total -= item.size;
    }
  } catch {}
}

/**
 * 本地控制令牌：/api/shutdown 等破坏性接口需要它。
 * 只有同源页面能通过 /api/state 读到（浏览器同源策略会挡住跨站读取），
 * 因此外部网页无法伪造。每次启动重新生成。
 */
const LOCAL_TOKEN = randomUUID();

/** 进行中的对话数：为 0 才允许加载/卸载/退出，避免销毁正在使用的 context */
let activeChats = 0;

// ---------------------------------------------------------------- 投机解码
/**
 * 投机解码配置：草稿模型先猜若干个 token，主模型一次批量验证。
 * 带宽不变、产出翻倍——这正是本机 31% 带宽利用率下最划算的优化。
 */
const DRAFT_MODEL = process.env.DRAFT_MODEL ?? "";          // 指定文件名或子串；留空则自动挑
const DRAFT_TOKENS = Math.max(1, Math.min(32, Number(process.env.DRAFT_TOKENS ?? 8)));

// ---------------------------------------------------------------- KV 缓存复用
/**
 * 是否跨请求复用已评估的 KV 缓存。默认开启；设 KV_REUSE=0 可退回旧行为做对照。
 *
 * 原理：node-llama-cpp 的 evaluate() 会先把新窗口的 token 与序列里已评估的
 * token 逐位比对，只解码「从第一个不同点开始」的后缀
 *（LlamaContextSequence.adaptStateToTokens）。所以复用的唯一前提是
 * **同一个序列对象一直活着**——序列一 dispose，KV 缓存连同比对基准就没了。
 *
 * 旧代码每个请求 getSequence() 再 dispose()，等于每轮都把系统提示 + 全部历史
 * 重新预填充一遍；这就是多轮对话首字要等几秒的原因。
 */
const KV_REUSE = (process.env.KV_REUSE ?? "1") !== "0";

// ---------------------------------------------------------------- KV 缓存量化
/**
 * 默认开：KV 缓存用 q8_0（每个元素 ~1 字节，f16 是 2 字节），同样内存下上下文翻倍。
 *   - 7B 级模型：16K 约 0.9GB → 0.45GB；128K 约 7.3GB → 3.7GB
 *   - 需要 flash attention；后端不支持时会自动回退 f16（只记日志，不影响启动）
 * 关掉：KV_QUANT=f16（精度优先/排障）；设为 other 也可试 q4_0 等（llama.cpp 的 ggml type 名）。
 */
/** ggml 类型表：node-llama-cpp 只认枚举名（Q8_0）或数字（8），**小写字符串 "q8_0" 会被静默忽略**（实测退回 f16） */
const GGML_KV_TYPES = {
  f32: 0, f16: 1, q4_0: 2, q4_1: 3, q5_0: 6, q5_1: 7, q8_0: 8, q8_1: 9,
  q2_k: 10, q3_k: 11, q4_k: 12, q5_k: 13, q6_k: 14, q8_k: 15,
};
const GGML_KV_NAMES = Object.fromEntries(Object.entries(GGML_KV_TYPES).map(([name, num]) => [num, name]));
const kvTypeName = (num) => (typeof num === "number" ? GGML_KV_NAMES[num] || String(num) : null);

const KV_QUANT = String(process.env.KV_QUANT ?? "q8_0").toLowerCase().trim();
const KV_QUANT_NUM = GGML_KV_TYPES[KV_QUANT] ?? null;
const KV_QUANT_ON = KV_QUANT !== "" && KV_QUANT !== "0" && KV_QUANT !== "off" && KV_QUANT !== "f16" && KV_QUANT_NUM != null;

/**
 * 创建主上下文：KV 量化开就先按量化建（传数字，别传小写字符串），失败自动回退 f16。
 * 返回 { context, kvQuant }：kvQuant 用 LlamaContext 的实际类型，不拿「请求值」谎报。
 */
async function createMainContext(model, contextSize) {
  if (!KV_QUANT_ON) {
    const context = await model.createContext({ contextSize });
    return { context, kvQuant: "f16" };
  }
  try {
    const context = await model.createContext({
      contextSize,
      experimentalKvCacheKeyType: KV_QUANT_NUM,
      experimentalKvCacheValueType: KV_QUANT_NUM,
      flashAttention: "auto",
    });
    const actual = kvTypeName(context.kvCacheKeyType) || "f16";
    if (actual !== KV_QUANT) {
      // 库没按请求生效：按实际类型记录（宁可显示 f16，也不谎报 q8_0）
      log(`KV 缓存量化请求 ${KV_QUANT}（${KV_QUANT_NUM}）但实际是 ${actual}，按实际类型记录`);
      return { context, kvQuant: actual, kvQuantFallback: `库未按请求生效（请求 ${KV_QUANT} → 实际 ${actual}）` };
    }
    return { context, kvQuant: actual };
  } catch (e) {
    log(`KV 缓存量化（${KV_QUANT}）不可用，回退 f16：${String(e?.message ?? e).slice(0, 160)}`);
    const context = await model.createContext({ contextSize });
    return { context, kvQuant: "f16", kvQuantFallback: String(e?.message ?? e).slice(0, 160) };
  }
}
/** 实际生效的 KV 缓存类型：直接读 LlamaContext 的 getter，别只信我们请求的值 */
function kvCacheInfo() {
  const c = state.context;
  const k = c?.kvCacheKeyType;
  const v = c?.kvCacheValueType;
  return {
    key: typeof k === "number" ? GGML_KV_NAMES[k] || String(k) : null,
    value: typeof v === "number" ? GGML_KV_NAMES[v] || String(v) : null,
    flashAttention: c?.flashAttention ?? null,
  };
}

/** 粗略判断模型家族，用于避免跨家族草稿模型（tokenizer 不同会直接产出乱码） */
function modelFamily(name) {
  const n = String(name).toLowerCase();
  for (const k of ["qwen3.5", "qwen3", "qwen2.5", "qwen2", "phi-4", "phi-3", "llama-3", "llama", "gemma", "glm"]) {
    if (n.includes(k)) return k;
  }
  return n.replace(/[^a-z0-9.]/g, "").slice(0, 10);
}

/** 取 GGUF 里的词表数组，用来校验草稿模型能否与主模型配合 */
function tokenArrayOf(model) {
  try {
    const toks = model.fileInfo?.metadata?.tokenizer?.ggml?.tokens;
    return Array.isArray(toks) ? toks : null;
  } catch {
    return null;
  }
}
function vocabSizeOf(model) {
  return tokenArrayOf(model)?.length ?? null;
}

/**
 * 判断两个模型的 tokenizer 是否可共用（投机解码的硬要求）。
 *
 * 不能直接比长度是否相等：同族模型的 GGUF 常因「附加特殊 token」写法不同而长度不一，
 * 例如 Qwen2.5 基础词表 151936，7B 的 GGUF 里是 152064（多 128 个附加 token）。
 * 真正该校验的是共享前缀里的 token 字符串是否一致。
 */
function tokenizersCompatible(a, b) {
  const ta = tokenArrayOf(a);
  const tb = tokenArrayOf(b);
  if (!ta || !tb) return { ok: true, reason: "读不到词表，按家族名放行" };
  const diff = Math.abs(ta.length - tb.length);
  if (diff > 256) return { ok: false, reason: `词表长度差 ${diff}，过大` };
  const n = Math.min(ta.length, tb.length);
  const probes = [0, 1, 100, 1000, 5000, 20000, 50000, 100000, n - 1].filter((i) => i >= 0 && i < n);
  for (const i of probes) {
    if (String(ta[i]) !== String(tb[i])) {
      return { ok: false, reason: `词表第 ${i} 项不一致` };
    }
  }
  return { ok: true, reason: `共享前缀 ${n} 项抽样一致（长度 ${ta.length} vs ${tb.length}）` };
}

/**
 * 挑一个能与主模型配套的草稿模型；不匹配就返回 null（宁可不加速，也不出乱码）。
 *
 * 默认**不启用**：本机实测草稿模型是净亏损——
 * 7B 4.36GB + 0.5B 0.47GB 同时驻留共享内存核显，草稿每次预猜都要多读 0.47GB 权重，
 * 而带宽是固定的，等于往同一条窄路上再加车。实测：
 *   基线（无草稿）10.85 tok/s
 *   草稿预猜 8 个 → 5.65 tok/s（0.52x）
 *   草稿预猜 3 个 → 3.34 tok/s（0.31x）
 * 输出内容三题完全一致，即质量无损、只是更慢。故改为 opt-in：设 DRAFT_MODEL 才启用。
 */
function pickDraft(models, targetFile, targetModel) {
  if (!DRAFT_MODEL) return null;
  const others = models.filter((m) => m.file !== targetFile);
  if (!others.length) return null;
  const cand =
    others.find((m) => m.file === DRAFT_MODEL) ??
    others.find((m) => m.label.toLowerCase().includes(DRAFT_MODEL.toLowerCase())) ??
    null;
  if (!cand) return null;
  // 校验 1：家族名
  if (modelFamily(cand.file) !== modelFamily(targetFile)) {
    log(`草稿模型跳过：家族不匹配（${modelFamily(cand.file)} vs ${modelFamily(targetFile)}）`);
    return null;
  }
  return cand;
}

// ---------------------------------------------------------------- 模型状态
let llama = null;
const state = {
  model: null,
  context: null,
  file: null,
  contextSize: 0,
  layers: 0,
  gpu: null,
  loading: false,
  error: null,
  wrapperThink: null,
  wrapperNoThink: null,
  hasJinja: false,
  supportsThinking: false,
  draftModel: null,
  draftContext: null,
  draftFile: null,
  draftDisabledReason: null,
  restarting: false, // 已决定退出重启（避免重复触发）
  // ---- KV 缓存复用用到的常驻对象 ----
  sequence: null, // 常驻上下文序列：KV 缓存就活在这里
  meter: null, // 常驻令牌计量器（跨请求累计，用差值算单次请求）
  kvQuant: null, // 实际生效的 KV 缓存类型（q8_0 / f16）
  kvQuantFallback: "", // 量化不可用时的回退原因（用于调试页解释「为什么没省内存」）
  session: null, // 常驻会话：保留自己的历史与上次评估窗口
  sessionKey: null, // 会话对应的配置指纹（模型/上下文/思考/工具/系统提示）
  sessionSig: null, // 会话已知历史的指纹，与客户端回传一致才可直接续聊
  draftSeq: null, // 草稿模型的序列（投机解码，默认关闭）
  predictor: null, // 草稿预测器（挂在常驻序列上）
};

/** 会话配置指纹：任何一项变化都必须重建会话，否则聊天模板/系统提示会串味 */
function sessionKeyOf({ file, contextSize, thinking, tools, system }) {
  return JSON.stringify([file, contextSize, thinking, tools, system]);
}

/**
 * 历史指纹：只比对语义文本（忽略首尾空白）。
 * 客户端把上一轮回复原样带回来时命中，服务端就可以省掉 setChatHistory 与整段重算。
 */
function historySignature(history) {
  return JSON.stringify(
    history.map((h) =>
      h.type === "user"
        ? ["u", String(h.text ?? "").trim()]
        : ["m", (Array.isArray(h.response) ? h.response : []).filter((x) => typeof x === "string").join("").trim()],
    ),
  );
}

/**
 * 会话的初始历史（系统提示所在的那些条目）。
 *
 * 关键：`setChatHistory()` 是**整体替换**，不是追加。旧代码先给构造函数传 systemPrompt
 * 拿一份 [system]，再 setChatHistory(priorHistory) 顶掉它——于是从第二轮起系统提示
 * 就悄悄消失了。所以替换历史时必须把初始条目拼回去。
 */
function initialHistory(chatWrapper, system) {
  try {
    if (chatWrapper && typeof chatWrapper !== "string") {
      const h = chatWrapper.generateInitialChatHistory({ systemPrompt: system || undefined });
      if (Array.isArray(h)) return h;
    }
  } catch {}
  return system ? [{ type: "system", text: system }] : [];
}

/**
 * 估算「完整提示」的 token 数，用于区分「真正解码了多少」与「复用了多少」。
 *
 * 直接让聊天模板渲染一遍再分词——和库内部构造窗口的方式一致，
 * 因此 prefillTokens 与它的差值就是这次从 KV 缓存里省下的 token。
 * 模板不可用（没有 Jinja）时返回 null，退化为只报实际预填充量。
 */
function estimatePromptTokens(chatWrapper, chatHistory, model) {
  if (!chatWrapper || typeof chatWrapper === "string") return null;
  try {
    const rendered = chatWrapper.generateContextState({ chatHistory }).contextText;
    const n = rendered.tokenize(model.tokenizer).length;
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- 请求串行化
// 一个上下文序列同时只能承载一个对话：两个请求并行会互相踩 KV 缓存。
// 旧代码靠「序列用完就 dispose」自然互斥（第二个请求直接撞 No sequences left），
// 现在序列是常驻的，所以必须显式排队。
let chatChain = Promise.resolve();

/** 取排队号：等到前一个请求收尾。signal 已断则立刻放弃，不占位。 */
function acquireChatSlot(signal) {
  const prev = chatChain;
  let release;
  chatChain = new Promise((resolve) => {
    release = resolve;
  });
  return new Promise((resolve, reject) => {
    const fail = () => {
      signal.removeEventListener("abort", fail);
      // 没占到位置，但链条顺序要维持：等前一个请求收尾再放行后一个，
      // 绝不能在这里直接 release，否则下一个请求会和仍在跑的那个并行。
      prev.then(release, release);
      reject(signal.reason ?? new Error("请求已取消"));
    };
    if (signal.aborted) return fail();
    signal.addEventListener("abort", fail, { once: true });
    const go = () => {
      signal.removeEventListener("abort", fail);
      resolve(release);
    };
    prev.then(go, go);
  });
}

/**
 * 为模型解析两套 chat wrapper：开启 / 关闭思考。
 *
 * 思考型模型（Qwen3 / Qwen3.5 / Qwen3.8 等）默认会把全部 token 花在 thought 段上，
 * node-llama-cpp 又把 thought 段排除在 responseText 之外，结果就是"空回复"。
 * reasoning:false 让模板直接作答——实测既修好了空回复，也快了约 6 倍。
 */
function buildWrappers(model) {
  const make = (reasoning) => {
    try {
      return (
        resolveChatWrapper(model, {
          type: "jinjaTemplate",
          customWrapperSettings: { jinjaTemplate: { reasoning } },
          warningLogs: false,
        }) ?? null
      );
    } catch {
      return null;
    }
  };
  const think = make(true);
  const noThink = make(false);
  return { think, noThink, hasJinja: Boolean(think || noThink) };
}

const isShard = (name) => /-0000\d-of-0000\d\.gguf$/i.test(name);
const isFirstShard = (name) => /-00001-of-0000\d\.gguf$/i.test(name);

async function scanModels() {
  let entries = [];
  try {
    entries = await readdir(MODEL_DIR, { withFileTypes: true });
  } catch (err) {
    log("无法读取模型目录:", err.message);
    return [];
  }
  const out = [];
  for (const e of entries) {
    if (!e.isFile()) continue;
    const n = e.name;
    if (!/\.gguf$/i.test(n)) continue;
    if (/mmproj/i.test(n)) continue; // 视觉投影（mmproj）不是可加载的文本模型，别列进模型库
    if (isShard(n) && !isFirstShard(n)) continue; // 分片只列第一片
    const full = path.join(MODEL_DIR, n);
    let sizeGB = 0;
    try {
      sizeGB = +((await stat(full)).size / 1024 ** 3).toFixed(2);
    } catch {}
    out.push({
      file: n,
      path: full,
      sizeGB,
      label: n.replace(/\.gguf$/i, ""),
      sharded: isFirstShard(n),
    });
  }
  return out.sort((a, b) => a.label.localeCompare(b.label));
}

// ---------------------------------------------------------------- 模型删除（破坏性）
/**
 * 删除模型文件。设计要点：
 *  - 只允许删 MODEL_DIR 里、名字不带路径的 .gguf（防目录穿越；mmproj 不在模型库里，也删不到）；
 *  - 分片模型（xxx-00001-of-00002.gguf）删任意一片就把整组删掉，否则会留下「缺片」的残骸；
 *  - 正在加载的模型 / 视觉 sidecar 在用的模型 / 正在下载的文件，一律拒绝（让用户先卸载/停视觉/取消下载）；
 *  - 默认走 Windows 回收站（误删能还原），回收站不可用时才永久删除，并在响应里如实告诉前端。
 */
function shardGroupOf(name) {
  const m = /^(.*)-0000\d-of-0000(\d)\.gguf$/i.exec(String(name));
  if (!m) return [String(name)];
  const prefix = m[1].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp("^" + prefix + "-0000\\d-of-0000" + m[2] + "\\.gguf$", "i");
  return re;
}

/** 路径 → 回收站（Windows）。返回 true 表示全部成功；失败由调用方回退成永久删除。 */
function recycleToRecycleBin(paths) {
  if (process.platform !== "win32" || !paths.length) return false;
  try {
    const script = [
      "$ErrorActionPreference = 'Stop'",
      "Add-Type -AssemblyName Microsoft.VisualBasic",
      "$paths = ConvertFrom-Json $env:LOCALAI_RECYCLE_PATHS",
      "foreach ($p in $paths) { [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($p, 'OnlyErrorDialogs', 'SendToRecycleBin') }",
    ].join("; ");
    const r = spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script], {
      env: { ...process.env, LOCALAI_RECYCLE_PATHS: JSON.stringify(paths) },
      windowsHide: true,
      encoding: "utf8",
      timeout: 30000,
    });
    if (r.status === 0) return true;
    log("回收站删除失败，将回退永久删除：" + String(r.stderr || r.error || "").slice(0, 200));
  } catch (e) {
    log("回收站删除异常，将回退永久删除：" + String(e?.message ?? e));
  }
  return false;
}

const deleteFail = (status, message) => Object.assign(new Error(message), { status });

async function deleteModelFiles(rawFile, opts = {}) {
  const file = String(rawFile || "").trim();
  if (!file) throw deleteFail(400, "缺少 file 参数（要删除的模型文件名）");
  if (file.includes("/") || file.includes("\\") || file.includes("..")) {
    throw deleteFail(400, "只接受模型目录里的文件名，不能带路径：" + file);
  }
  if (!/\.gguf$/i.test(file)) throw deleteFail(400, "只支持删除 .gguf 模型文件：" + file);

  let names;
  const re = shardGroupOf(file);
  if (re instanceof RegExp) {
    const all = (await readdir(MODEL_DIR).catch(() => [])).filter((n) => re.test(n));
    names = all.length ? all.sort() : [file];
  } else {
    names = re;
  }

  const files = [];
  let totalBytes = 0;
  for (const name of names) {
    if (name.includes("/") || name.includes("\\") || name.includes("..")) throw deleteFail(400, "非法文件名：" + name);
    const full = path.join(MODEL_DIR, name);
    const rel = path.relative(MODEL_DIR, full);
    if (rel.startsWith("..") || path.isAbsolute(rel)) throw deleteFail(400, "路径越界：" + name);
    let st;
    try { st = await stat(full); } catch { throw deleteFail(404, "文件不存在（可能已经被删了）：" + name); }
    if (!st.isFile()) throw deleteFail(400, "不是普通文件，拒绝删除：" + name);
    files.push({ name, path: full, bytes: st.size });
    totalBytes += st.size;
  }

  // 正在用的不能删：文本模型 / 视觉 sidecar / 下载中
  const loaded = String(state.file || "");
  if (loaded && files.some((f) => f.name === loaded)) {
    throw deleteFail(409, "这个模型正在运行（已加载），先点「卸载」或换成别的模型再删");
  }
  if (visionRunning() && vision.model) {
    const visName = path.basename(vision.model);
    if (files.some((f) => f.name === visName)) {
      throw deleteFail(409, "视觉 sidecar 正在用这个模型，先去「设置 → 视觉」停掉看图模型再删");
    }
  }
  if (dl.active && dl.file && files.some((f) => f.name === dl.file)) {
    throw deleteFail(409, "这个文件正在下载中，先取消下载再删");
  }

  const payload = {
    file,
    files: files.map((f) => ({ name: f.name, bytes: f.bytes, mb: Number((f.bytes / 1048576).toFixed(1)) })),
    shardCount: files.length,
    totalBytes,
    totalMB: Number((totalBytes / 1048576).toFixed(1)),
    totalGB: Number((totalBytes / 1024 ** 3).toFixed(2)),
  };
  if (opts.dryRun) return { ok: true, dryRun: true, ...payload };

  let recycled = recycleToRecycleBin(files.map((f) => f.path));
  if (!recycled) {
    for (const f of files) {
      try { await unlink(f.path); } catch (e) { throw deleteFail(500, "删除失败：" + f.name + "（" + String(e?.message ?? e) + "）"); }
    }
  }
  log(`删除模型 ${files.map((f) => f.name).join(", ")}（${(totalBytes / 1024 ** 3).toFixed(2)} GB，${recycled ? "已移入回收站" : "永久删除"}）`);
  return { ok: true, dryRun: false, ...payload, recycled };
}



async function unloadModel() {
  // 常驻会话先放手：它持有序列的引用，顺序错了会碰到已销毁的序列
  if (state.session) {
    try {
      state.session.dispose(); // 不 dispose 序列，序列单独处理
    } catch (e) {
      log("dispose session:", e.message);
    }
    state.session = null;
  }
  state.sessionKey = null;
  state.sessionSig = null;
  // 序列一销毁，KV 缓存与 token 比对基准一起消失——下次请求只能整段重算
  if (state.sequence) {
    try {
      await state.sequence.dispose(); // 连挂在序列上的草稿预测器一起释放
    } catch (e) {
      log("dispose sequence:", e.message);
    }
    state.sequence = null;
  }
  state.meter = null;
  state.predictor = null;
  if (state.draftSeq) {
    try {
      await state.draftSeq.dispose();
    } catch (e) {
      log("dispose draft sequence:", e.message);
    }
    state.draftSeq = null;
  }
  // 草稿模型先释放：投机解码的 predictor 依赖它的 context
  if (state.draftContext) {
    try {
      await state.draftContext.dispose();
    } catch (e) {
      log("dispose draft context:", e.message);
    }
    state.draftContext = null;
  }
  if (state.draftModel) {
    try {
      await state.draftModel.dispose();
    } catch (e) {
      log("dispose draft model:", e.message);
    }
    state.draftModel = null;
  }
  state.draftFile = null;
  state.draftDisabledReason = null;
  if (state.context) {
    try {
      await state.context.dispose();
    } catch (e) {
      log("dispose context:", e.message);
    }
    state.context = null;
  }
  if (state.model) {
    try {
      await state.model.dispose();
    } catch (e) {
      log("dispose model:", e.message);
    }
    state.model = null;
  }
  state.file = state.layers = state.contextSize = 0;
  state.file = null;
  state.kvQuant = null;
  state.kvQuantFallback = "";
  state.wrapperThink = state.wrapperNoThink = null;
  state.hasJinja = false;
  state.supportsThinking = false;
}

async function loadModel(file, contextSize) {
  if (state.loading) throw new Error("已有模型正在加载，请稍候");
  state.loading = true;
  state.error = null;
  const t0 = Date.now();
  try {
    await unloadModel();
    // 同一个文件如果正被预加载常驻，先释放，避免同一份权重在内存里装两遍
    if (extras.has(file)) await disposeExtra(file);
    const full = path.join(MODEL_DIR, file);
    log(`加载 ${file} (context ${contextSize}) ...`);
    // useMmap:false 是性能/内存的关键：Windows 上 Vulkan 的 gpuSupportsMmap=false，
    // 走 mmap 时权重会同时留在文件映射里 + 再拷一份到核显共享内存（实测 12GB 模型吃 24GB、
    // 加载 48.6s、可用内存归零）；显式关 mmap 后只保留 GPU 一份（加载 8–11s、可用内存还剩 ~9GB）。
    state.model = await llama.loadModel({ modelPath: full, useMmap: false });
    const mainCtx = await createMainContext(state.model, contextSize);
    state.context = mainCtx.context;
    state.kvQuant = mainCtx.kvQuant;
    state.kvQuantFallback = mainCtx.kvQuantFallback || "";
    const w = buildWrappers(state.model);
    state.wrapperThink = w.think;
    state.wrapperNoThink = w.noThink;
    state.hasJinja = w.hasJinja;
    state.supportsThinking = detectThinkingSupport(state.model);

    // ---- 投机解码：加载配套草稿模型（失败不影响主流程）----
    state.draftModel = null;
    state.draftContext = null;
    state.draftFile = null;
    state.draftDisabledReason = null;
    state.predictor = null;
    state.draftSeq = null;
    try {
      const models = await scanModels();
      const cand = pickDraft(models, file, state.model);
      if (!cand) {
        state.draftDisabledReason = DRAFT_MODEL
          ? `指定的草稿模型不可用：${DRAFT_MODEL}`
          : "默认关闭（未设置 DRAFT_MODEL）：本机实测草稿模型更慢";
      } else {
        log(`加载草稿模型 ${cand.file} ...`);
        const dm = await llama.loadModel({ modelPath: cand.path, useMmap: false });
        const compat = tokenizersCompatible(state.model, dm);
        if (!compat.ok) {
          state.draftDisabledReason = `词表不兼容：${compat.reason}`;
          log(`草稿模型跳过：${state.draftDisabledReason}`);
          try {
            await dm.dispose();
          } catch {}
        } else {
          state.draftContext = await dm.createContext({ contextSize });
          state.draftModel = dm;
          state.draftFile = cand.file;
          log(`草稿模型就绪：${cand.file}（${compat.reason}，最多预猜 ${DRAFT_TOKENS} token）`);
        }
      }
    } catch (e) {
      state.draftDisabledReason = `草稿模型加载失败：${e.message}`;
      log("草稿模型加载失败（不影响主流程）:", e.message);
    }

    // ---- 常驻序列：KV 缓存的唯一载体 ----
    // 序列在整个模型生命周期里只创建一次，请求之间绝不 dispose，
    // 下一次请求才比得上「新窗口 vs 已评估 token」的前缀差异，只解码新增部分。
    state.meter = new TokenMeter();
    if (KV_REUSE) {
      if (state.draftContext) {
        try {
          state.draftSeq = state.draftContext.getSequence();
          state.predictor = new DraftSequenceTokenPredictor(state.draftSeq, {
            maxTokens: DRAFT_TOKENS,
            minConfidence: 0.6,
          });
        } catch (e) {
          log("草稿预测器创建失败，退回普通解码:", e.message);
          state.predictor = null;
        }
      }
      try {
        state.sequence = state.context.getSequence({
          _tokenMeter: state.meter,
          ...(state.predictor ? { tokenPredictor: state.predictor } : {}),
        });
      } catch (e) {
        log("带草稿预测器的序列创建失败，退回普通解码:", e.message);
        state.predictor = null;
        state.sequence = state.context.getSequence({ _tokenMeter: state.meter });
      }
    } else {
      // 对照模式：不占用常驻序列，每个请求自己 getSequence/dispose（旧行为）
      log("KV_REUSE=0：每请求独立序列，仅供对照测试；草稿预测器随之停用");
    }

    state.file = file;
    state.contextSize = state.context.contextSize ?? contextSize;
    state.layers = state.model.gpuLayers ?? 0;
    log(
      `就绪: ${file} | context ${state.contextSize} | layers ${state.layers} | KV ${state.kvQuant} | 思考能力${state.supportsThinking ? "支持" : "不支持"} | ${((Date.now() - t0) / 1000).toFixed(1)}s`,
    );
    return { ok: true, seconds: +((Date.now() - t0) / 1000).toFixed(1) };
  } catch (err) {
    state.error = String(err?.message ?? err);
    log("加载失败:", state.error);
    await unloadModel();
    throw err;
  } finally {
    state.loading = false;
  }
}

/**
 * 上下文损坏后的处理：**干净退出进程**，由启动器把它重新拉起来。
 *
 * 为什么不能原地恢复：Vulkan 一旦报 ErrorDeviceLost，整个设备失效，此时
 * 无论 dispose 旧模型还是重建 llama 实例，都会在原生层直接崩溃（实测进程被杀）。
 * 让进程正常退出、由守护它的启动器重启，是唯一稳的路子。
 */
function exitForRestart(reason) {
  if (state.restarting) return;
  state.restarting = true;
  state.error = "推理引擎损坏，服务正在自动重启…";
  // 记一笔崩溃时间，供下次启动判断是否要放弃 Vulkan
  writeFile(path.join(HERE, "vulkan-crash.log"), "\n" + Date.now(), { flag: "a" }).catch(() => {});
  log(`上下文已损坏（${String(reason).slice(0, 60)}），退出进程交由启动器重启`);
  setTimeout(() => process.exit(42), 300);
}
// ---------------------------------------------------------------- HTTP 工具
function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

async function readBody(req) {
  let raw = "";
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > MAX_BODY_BYTES) {
      const err = new Error(`请求体超过 ${MAX_BODY_BYTES / 1024 / 1024} MB 上限`);
      err.code = "BODY_TOO_LARGE";
      throw err;
    }
    raw += c;
  }
  return JSON.parse(raw || "{}");
}

/**
 * 把上传的原始字节流落到临时文件（视觉增强包上传用：101MB 的包不可能走 4MB 的 readBody）。
 * 超过 maxBytes 立刻 413，并删掉半截文件；客户端断流同样清理。
 */
async function receiveUploadToTemp(req, { maxBytes = 600 * 1024 * 1024, ext = ".bin" } = {}) {
  const tmp = path.join(os.tmpdir(), "qytp-upload-" + randomUUID() + ext);
  const out = createWriteStream(tmp);
  let size = 0;
  try {
    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw Object.assign(new Error("上传文件太大（" + Math.round(declared / 1024 / 1024) + "MB），上限 " + Math.round(maxBytes / 1024 / 1024) + "MB"), { status: 413 });
    }
    for await (const chunk of req) {
      size += chunk.length;
      if (size > maxBytes) {
        throw Object.assign(new Error("上传文件超过 " + Math.round(maxBytes / 1024 / 1024) + "MB"), { status: 413 });
      }
      if (!out.write(chunk)) await new Promise((r) => out.once("drain", r));
    }
    await new Promise((res, rej) => out.end((err) => (err ? rej(err) : res())));
    return { path: tmp, bytes: size };
  } catch (e) {
    out.destroy();
    await new Promise((r) => setTimeout(r, 30));
    await unlink(tmp).catch(() => {});
    if (!e.status) e.status = 400;
    throw e;
  }
}

// ---------------------------------------------------------------- 视觉（图片入口）实现
/**
 * sidecar 进程状态：一次只跑一个 llama-server.exe（端口 8101）。
 * lock 把 start/stop 串行化：两个请求同时点「启动」不会起出两个进程。
 */
const vision = {
  proc: null,
  pid: null,
  model: "", // 正在运行的视觉模型绝对路径
  mmproj: "", // 正在运行的 mmproj 绝对路径
  startedAt: 0,
  starting: false,
  error: "",
  active: 0, // 正在转发的视觉请求数（>0 时不允许加载文本模型）
  lastText: null, // 视觉启动前被卸载的文本模型 {file, context}：看完图自动装回来
  restoreTimer: null, // 自动装回文本模型的定时器
  contextUsed: 0, // 本次 sidecar 实际启动时用的上下文（0 = 还没起过）
  idleSec: 0, // 本次 sidecar 的闲置退出秒数（0 = 不自动退出）
  idleAt: 0, // 最近一次视觉活动时刻
  idleTimer: null, // 闲置退出定时器
  lock: Promise.resolve(),
};

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 带 HTTP 状态码的错误：路由层据此回 409/400/500/504 */
function visionFail(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

/** start/stop 串行：上一个动作（可能等 120s 启动）结束后才开始下一个 */
function runVisionLocked(fn) {
  const run = vision.lock.then(fn, fn);
  vision.lock = run.catch(() => {});
  return run;
}

function visionRunning() {
  return Boolean(vision.proc && vision.proc.exitCode === null && !vision.proc.killed);
}

function resetVisionState() {
  clearVisionIdle();
  vision.proc = null;
  vision.pid = null;
  vision.model = "";
  vision.mmproj = "";
  vision.startedAt = 0;
  vision.starting = false;
  vision.contextUsed = 0;
}

/**
 * 看完图自动装回文本模型：视觉 start 前记下当时的 {file, context}，
 * 最后一帧图结束后等 N 秒（默认 15s，期间再来图就不装），把文本模型装回去。
 * config.ini 的 visionAutoRestore（默认 1）/ visionAutoRestoreSec（默认 15）可改。
 */
async function visionAutoRestoreConfig() {
  let enabled = true;
  let sec = 15;
  try {
    const cfg = await readConfigIni();
    if (cfg.visionAutoRestore !== undefined) enabled = !/^(0|false|off|no)$/i.test(String(cfg.visionAutoRestore).trim());
    const n = Math.floor(Number(cfg.visionAutoRestoreSec));
    if (Number.isFinite(n) && n >= 0) sec = Math.min(600, n);
  } catch {}
  return { enabled, sec };
}

function clearVisionRestore() {
  if (vision.restoreTimer) {
    clearTimeout(vision.restoreTimer);
    vision.restoreTimer = null;
  }
}

/** 每次视觉请求结束后调用：空闲 N 秒把文本模型装回去 */
function scheduleVisionRestore() {
  clearVisionRestore();
  const last = vision.lastText;
  if (!last || !last.file) return;
  if (state.file) { vision.lastText = null; return; }
  (async () => {
    const { enabled, sec } = await visionAutoRestoreConfig();
    if (!enabled) return;
    if (sec <= 0) { await restoreTextNow(last, 0); return; }
    vision.restoreTimer = setTimeout(() => {
      vision.restoreTimer = null;
      restoreTextNow(last, sec).catch(() => {});
    }, sec * 1000);
    if (vision.restoreTimer.unref) vision.restoreTimer.unref();
  })();
}

async function restoreTextNow(last, sec) {
  if (vision.active > 0 || visionRequests.busy || state.loading || state.file) return;
  try {
    if (visionRunning()) {
      log("视觉：自动装回文本模型前先停 sidecar（内存互斥）");
      await stopVision();
    }
    log("视觉：闲置" + (sec ? " " + sec + "s" : "") + "，自动装回文本模型 " + last.file);
    await loadModel(last.file, last.context || 16384);
    log("视觉：文本模型已自动装回 " + last.file);
  } catch (err) {
    log("视觉：自动装回文本模型失败 " + String(err?.message ?? err));
  }
}

/** 取消闲置计时（停止 / 崩溃 / 重新启动时都要取消，否则会对着空进程发 stop） */
function clearVisionIdle() {
  if (vision.idleTimer) {
    clearTimeout(vision.idleTimer);
    vision.idleTimer = null;
  }
  vision.idleAt = 0;
}

/**
 * 重新开始闲置计时：启动成功、每次转发结束都调用。
 * 计时到期时若还有请求在跑（排队 / 转发中）就顺延，不打断正在识图的那一张。
 */
function touchVisionIdle() {
  clearVisionIdle();
  if (!visionRunning() || !vision.idleSec) return;
  vision.idleAt = Date.now();
  vision.idleTimer = setTimeout(() => {
    vision.idleTimer = null;
    if (!visionRunning()) return;
    if (vision.active > 0 || visionRequests.busy) {
      touchVisionIdle();
      return;
    }
    log("视觉：闲置 " + vision.idleSec + "s，自动停止 sidecar 释放内存（下一张图会自动再拉起）");
    stopVision().catch((e) => log("视觉：闲置自动停止失败 " + String(e?.message ?? e)));
  }, vision.idleSec * 1000);
  if (vision.idleTimer.unref) vision.idleTimer.unref();
}

/** 杀进程树：llama-server 可能拉子进程；Windows 用 taskkill /T /F */
function killPidTree(pid) {
  if (!pid) return;
  try {
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, encoding: "utf8", timeout: 5000 });
    } else {
      process.kill(pid, "SIGKILL");
    }
  } catch (err) {
    log("视觉：杀 sidecar 失败:", err?.message ?? err);
  }
}

/** 绝对路径 → 模型目录内的相对名（pairs 用相对名，方便写进 config.ini / localStorage） */
function relativeToModelDir(abs) {
  const root = path.resolve(MODEL_DIR);
  const rel = path.relative(root, path.resolve(abs));
  return rel && !rel.startsWith("..") && !path.isAbsolute(rel) ? rel : path.resolve(abs);
}

/** 量化/精度后缀：Q4_K_M、Q8_0、IQ4_XS、BF16、MXFP4……剥离后得到「模型家族名」 */
const VISION_QUANT_SUFFIX = /[-_.](?:iq[0-9]+[a-z0-9_]*(?:_[a-z0-9]+)*|q[0-9]+[a-z0-9_]*(?:_[a-z0-9]+)*|bf16|f16|f32|fp16|mxfp4)$/i;

/**
 * 模型家族名：Qwen3.5-9B-Q4_K_M → Qwen3.5-9B；Qwen3.5-9B-mmproj-F16 → Qwen3.5-9B。
 * mmproj 与模型的配对就靠它：名字族一致才可能是同一个视觉模型。
 */
function visionFamily(name) {
  let s = String(name).replace(/\.gguf$/i, "");
  s = s.replace(/[-_.]?mmproj.*$/i, "");
  for (let i = 0; i < 4; i++) {
    const next = s.replace(VISION_QUANT_SUFFIX, "");
    if (next === s) break;
    s = next;
  }
  return s.trim();
}

/** 给界面看的参数量提示：Qwen3.5-9B-... → 9B */
function visionExpect(name) {
  const m = String(name).match(/([0-9]+(?:\.[0-9]+)?B)/i);
  return m ? m[1] : "";
}

/**
 * 扫描「模型 + mmproj」组合。
 * 模型 = MODEL_DIR 顶层 *.gguf（跳过名字含 mmproj 的、分片只留第一片）；
 * mmproj = MODEL_DIR/mmproj/*.gguf 以及顶层名字含 mmproj 的 *.gguf。
 * 配对优先级：config.ini 的 visionModel/visionMmproj → 文件名族匹配 → 只给候选 + note。
 */
async function scanVisionPairs() {
  const models = [];
  const mmprojs = [];
  let entries = [];
  try {
    entries = await readdir(MODEL_DIR, { withFileTypes: true });
  } catch (err) {
    log("视觉：无法读取模型目录:", err?.message ?? err);
  }
  for (const e of entries) {
    if (!e.isFile() || !/\.gguf$/i.test(e.name)) continue;
    if (/mmproj/i.test(e.name)) {
      mmprojs.push({ name: e.name, rel: e.name }); // 顶层放 mmproj 也认（契约允许）
      continue;
    }
    if (isShard(e.name) && !isFirstShard(e.name)) continue;
    models.push({ name: e.name, rel: e.name });
  }
  try {
    const sub = await readdir(path.join(MODEL_DIR, "mmproj"), { withFileTypes: true });
    for (const e of sub) {
      if (e.isFile() && /\.gguf$/i.test(e.name)) mmprojs.push({ name: e.name, rel: path.join("mmproj", e.name) });
    }
  } catch {
    // 没有 mmproj 子目录是常态（只有纯文本模型时）
  }
  models.sort((a, b) => a.name.localeCompare(b.name));
  mmprojs.sort((a, b) => a.name.localeCompare(b.name));

  // 1) config.ini 指定的组合优先
  const cfg = await readConfigIni();
  const cfgModel = String(cfg.visionModel ?? "").trim();
  const cfgMmproj = String(cfg.visionMmproj ?? "").trim();
  let configPair = null;
  if (cfgModel && cfgMmproj) {
    const mAbs = path.isAbsolute(cfgModel) ? path.resolve(cfgModel) : path.resolve(MODEL_DIR, cfgModel);
    const pAbs = path.isAbsolute(cfgMmproj) ? path.resolve(cfgMmproj) : path.resolve(MODEL_DIR, cfgMmproj);
    if (existsSync(mAbs) && existsSync(pAbs)) {
      configPair = { model: relativeToModelDir(mAbs), mmproj: relativeToModelDir(pAbs) };
    }
  }

  const pairs = [];
  const seen = new Set();
  const addPair = (model, mmproj, expect) => {
    const key = model + "|" + mmproj;
    if (seen.has(key)) return;
    seen.add(key);
    pairs.push({ model, mmproj, expect });
  };
  if (configPair) addPair(configPair.model, configPair.mmproj, visionExpect(configPair.model));

  // 2) 文件名族匹配：mmproj 名字里含模型名主体才算一对（如 Qwen3.5-9B-mmproj-F16 ↔ Qwen3.5-9B-Q4_K_M）
  let matched = 0;
  for (const m of models) {
    const fam = visionFamily(m.name).toLowerCase();
    if (!fam) continue;
    let hit = mmprojs.find((p) => visionFamily(p.name).toLowerCase() === fam);
    if (!hit && fam.length >= 6) {
      hit = mmprojs.find((p) => {
        const pf = visionFamily(p.name).toLowerCase();
        return pf.length >= 6 && (pf.includes(fam) || fam.includes(pf));
      });
    }
    if (hit) {
      addPair(m.rel, hit.rel, visionExpect(m.name));
      matched++;
    }
  }

  let selected = configPair;
  let note = "";
  if (!selected && pairs.length) {
    selected = { model: pairs[0].model, mmproj: pairs[0].mmproj };
    note = "按文件名族自动配对：" + selected.model + " + " + selected.mmproj;
  } else if (selected) {
    note = "当前组合来自 config.ini（visionModel / visionMmproj）";
  }
  if (!selected) {
    // 3) 配不上：只给候选，让用户自己挑（或在 config.ini 定死）
    if (!models.length) {
      note = "模型目录里没有可用模型：请先把 .gguf 放到 " + MODEL_DIR;
    } else if (!mmprojs.length) {
      note = "没有可用的视觉模型：请把 mmproj 文件放到 " + path.join(MODEL_DIR, "mmproj") + " 下（或在 config.ini 指定 visionModel / visionMmproj）";
    } else {
      for (const m of models) {
        for (const p of mmprojs) {
          if (pairs.length >= 20) break;
          addPair(m.rel, p.rel, visionExpect(m.name));
        }
      }
      note = "没有按文件名匹配到「模型 + mmproj」组合：请从候选中选择，或在 config.ini 指定 visionModel / visionMmproj";
    }
  }
  return { pairs, selected, note };
}

/** /health：加载中返回 503，只有 status=ok 才算就绪 */
async function visionHealthOk() {
  try {
    const r = await fetch("http://" + VISION_HOST + ":" + VISION_PORT + "/health", { signal: AbortSignal.timeout(1500) });
    if (!r.ok) return false;
    const j = await r.json().catch(() => null);
    return Boolean(j && j.status === "ok");
  } catch {
    return false;
  }
}

/** 8101 上有没有进程在听（不管是不是我们起的）：启动前用来报告端口占用 */
async function visionPortInUse() {
  try {
    await fetch("http://" + VISION_HOST + ":" + VISION_PORT + "/health", { signal: AbortSignal.timeout(800) });
    return true;
  } catch {
    return false;
  }
}

/** 增强包摘要（塞进 /api/vision/state；完整清单看 /api/vision/pack） */
async function visionPackSummary() {
  const info = await visionPackInfo({ dir: llamaDir(), target: VISION_PACK_TARGET });
  return {
    installed: info.installed,
    dir: info.dir,
    source: info.source,
    version: info.version,
    files: info.files,
    bytes: info.bytes,
    uninstallable: info.uninstallable,
  };
}

/** 完整增强包状态（UI 用：谁在装、装哪儿、能不能卸、附近有哪些包） */
async function visionPackState() {
  const info = await visionPackInfo({ dir: llamaDir(), target: VISION_PACK_TARGET });
  const available = await listAvailablePacks(visionPackSearchDirs());
  return {
    ok: true,
    ...info,
    target: VISION_PACK_TARGET,
    running: visionRunning(),
    available,
    note: info.installed
      ? ""
      : "视觉增强包未安装（可选，约 40MB）：设置 → 视觉 → 安装视觉增强包",
  };
}

async function visionPublicState(scan, ctx = VISION_CONTEXT_DEFAULT, idleSec = VISION_IDLE_DEFAULT_SEC, autoRestore = { enabled: true, sec: 15 }) {
  const running = visionRunning();
  const pack = await visionPackSummary();
  let note = scan.note || "";
  if (!pack.installed) {
    note = (note ? note + "；" : "") + "视觉增强包未安装：设置 → 视觉 → 安装视觉增强包（可选能力，不看图可忽略）";
  }
  return {
    ok: true,
    running,
    port: VISION_PORT,
    pid: running ? vision.pid : null,
    model: running ? vision.model : "",
    mmproj: running ? vision.mmproj : "",
    startedAt: running ? vision.startedAt : 0,
    logPath: VISION_LOG,
    pairs: scan.pairs,
    selected: scan.selected,
    note,
    starting: vision.starting,
    error: vision.error,
    // 视觉模式的可观测参数（设置页直接显示，用户不用翻 config.ini）
    context: running ? (vision.contextUsed || ctx) : ctx,
    idleExitSec: running ? (vision.idleSec || 0) : (idleSec || 0),
    idleAt: running ? vision.idleAt : 0,
    mmprojDevice: VISION_MMPROJ_DEVICE,
    // 看完图自动装回文本模型：设置页/界面据此显示提示（0 = 关闭）
    autoRestoreSec: autoRestore.enabled ? autoRestore.sec : 0,
    lastTextModel: vision.lastText ? vision.lastText.file : "",
    // v1.6.0：视觉组件是可选的「增强包」，这里告诉界面装没装、能不能一键卸载
    pack,
  };
}

async function visionState() {
  return await visionPublicState(
    await scanVisionPairs(),
    await visionContextSize(),
    await visionIdleSec(),
    await visionAutoRestoreConfig(),
  );
}

// ---------------------------------------------------------------- 视觉增强包：安装 / 卸载
/** 安装包操作串行化：两个上传同时到不能各装各的（swap 目录会互相踩） */
let visionPackLock = Promise.resolve();
function runVisionPackLocked(fn) {
  const run = visionPackLock.then(fn, fn);
  visionPackLock = run.catch(() => {});
  return run;
}

async function runVisionPackInstall(zipPath, { dryRun = false, sourceName = "" } = {}) {
  return runVisionPackLocked(async () => {
    if (!dryRun) {
      if (vision.active > 0) throw Object.assign(new Error("有视觉请求正在进行，等它结束再安装"), { status: 409 });
      if (vision.starting) throw Object.assign(new Error("视觉模型正在启动，稍后再安装"), { status: 409 });
    }
    let stoppedSidecar = false;
    if (!dryRun && visionRunning()) {
      log("视觉增强包：安装前先停 sidecar（Windows 上换 exe 会被占用）");
      await stopVision();
      stoppedSidecar = true;
    }
    const install = await installVisionPack({ zipPath, destDir: VISION_PACK_TARGET, dryRun, sourceName });
    if (dryRun) {
      log("视觉增强包：干跑校验通过（" + install.files + " 个文件 / " + Math.round(install.bytes / 1024 / 1024) + "MB）");
    } else {
      log("视觉增强包：已安装 v" + install.version + "（" + install.files + " 个文件 / " +
        Math.round(install.bytes / 1024 / 1024) + "MB，sha256 " + install.sha256.slice(0, 12) + "…）→ " + VISION_PACK_TARGET);
    }
    return { ok: true, installed: !dryRun, dryRun, stoppedSidecar, install, zip: zipPath, pack: await visionPackState() };
  });
}

async function runVisionPackUninstall({ dryRun = false } = {}) {
  return runVisionPackLocked(async () => {
    const info = await visionPackInfo({ dir: llamaDir(), target: VISION_PACK_TARGET });
    if (!info.installed) throw Object.assign(new Error("视觉增强包未安装，没什么可卸的"), { status: 409 });
    if (!info.uninstallable) {
      throw Object.assign(new Error("当前视觉组件来自 " + info.dir + "（不是安装目录），不能在这里卸载"), { status: 409 });
    }
    if (vision.active > 0) throw Object.assign(new Error("有视觉请求正在进行，等它结束再卸载"), { status: 409 });
    if (dryRun) {
      return { ok: true, installed: true, dryRun: true, stoppedSidecar: false, removedBytes: info.bytes, pack: await visionPackState() };
    }
    let stoppedSidecar = false;
    if (visionRunning()) {
      log("视觉增强包：卸载前先停 sidecar");
      await stopVision();
      stoppedSidecar = true;
    }
    const rm = await removeVisionPack(VISION_PACK_TARGET);
    log("视觉增强包：已卸载（释放 " + Math.round(rm.bytes / 1024 / 1024) + "MB）");
    return { ok: true, installed: false, dryRun: false, stoppedSidecar, removedBytes: rm.bytes, pack: await visionPackState() };
  });
}

/**
 * 解析启动组合：显式 {model, mmproj} 优先（相对模型目录或绝对路径都行），
 * 否则用扫描出的 selected；文件不存在 → 400，没有可用组合 → 409。
 */
function resolveVisionTarget(reqModel, reqMmproj, scan) {
  let modelRel = reqModel;
  let mmRel = reqMmproj;
  if (!modelRel && !mmRel) {
    if (!scan.selected) {
      throw visionFail(409, "没有可用的视觉模型：请把 mmproj 放到模型目录 mmproj" + path.sep + " 下，或在 config.ini 指定 visionModel / visionMmproj");
    }
    modelRel = scan.selected.model;
    mmRel = scan.selected.mmproj;
  } else {
    // 只给了一半就用 selected 的另一半补齐（前端可能只传变化的那个）
    if (!modelRel && scan.selected) modelRel = scan.selected.model;
    if (!mmRel && scan.selected) mmRel = scan.selected.mmproj;
    if (!modelRel) throw visionFail(400, "缺少 model 参数（视觉模型文件名）");
    if (!mmRel) throw visionFail(400, "缺少 mmproj 参数（视觉投影文件名）");
  }
  const toAbs = (rel, label) => {
    const abs = path.isAbsolute(rel) ? path.resolve(rel) : path.resolve(MODEL_DIR, rel);
    if (!/\.gguf$/i.test(abs)) throw visionFail(400, label + "不是 .gguf 文件：" + rel);
    if (!existsSync(abs)) throw visionFail(400, label + "文件不存在：" + abs);
    return abs;
  };
  return { model: toAbs(modelRel, "视觉模型"), mmproj: toAbs(mmRel, "视觉投影（mmproj）") };
}

/**
 * 启动视觉 sidecar：同一组合幂等；换组合先 stop；启动前释放 nlc 文本模型（内存互斥）。
 * 等 /health 就绪（≤120s），超时杀进程回 504。
 */
async function startVision(opts) {
  const reqModel = String((opts && opts.model) || "").trim();
  const reqMmproj = String((opts && opts.mmproj) || "").trim();
  return runVisionLocked(async () => {
    clearVisionRestore(); // 又要用视觉了，取消待执行的「装回文本模型」
    // 先看组件在不在（v1.6.0：视觉是可选增强包，没装就别说「没有可用模型」，直接指到设置页）
    if (!existsSync(llamaServerPath())) {
      throw visionFail(409, "视觉增强包未安装：去 设置 → 视觉 → 安装视觉增强包（约 40MB），装好后再发图；不看图可以忽略");
    }
    const scan = await scanVisionPairs();
    const want = resolveVisionTarget(reqModel, reqMmproj, scan);

    if (visionRunning()) {
      if (want.model === vision.model && want.mmproj === vision.mmproj) return await visionPublicState(scan);
      log("视觉：切换组合，先停止旧 sidecar");
      await stopVisionLocked();
    }

    // 内存互斥：文本模型（含预加载常驻）先全部释放，再起 sidecar
    if (activeChats > 0) throw visionFail(409, "有文本对话正在进行，无法启动视觉模型，请等它结束（或点停止）");
    if (state.loading) throw visionFail(409, "文本模型正在加载，请稍后再试");
    if (state.model || state.context) {
      // 记下要装回的模型：最后一帧图结束后 visionAutoRestoreSec 秒自动装回来
      if (state.file) {
        vision.lastText = { file: state.file, context: state.contextSize || 16384 };
        clearVisionRestore();
        const ar = await visionAutoRestoreConfig();
        log("视觉：先卸载文本模型（内存互斥；看完图" + (ar.enabled && ar.sec ? " " + ar.sec + "s 后" : "") + "自动装回 " + state.file + "）");
      } else {
        log("视觉：先卸载文本模型（内存互斥）");
      }
      await unloadModel();
    }
    const freed = await clearExtras();
    if (freed.length) log("视觉：释放预加载模型 " + freed.length + " 个（内存互斥）");
    if (await visionPortInUse()) {
      throw visionFail(500, "端口 " + VISION_PORT + " 已被其他程序占用，请先关闭它");
    }

    await mkdir(VISION_LOG_DIR, { recursive: true }).catch(() => {});
    // 参数要点：
    //  -c      上下文（默认 32K，可配）
    //  -ngl    文本层 offload 数（默认 0 = CPU）
    //  -mmdev  mmproj 图像编码设备（默认 none = CPU；不写就跟着 Vulkan 走，大图会 device lost）
    //  -t      编码线程数（默认核数-2，封顶 20）
    const ctx = await visionContextSize();
    const threads = await visionThreads();
    const args = ["-m", want.model, "--mmproj", want.mmproj, "-c", String(ctx), "-ngl", String(VISION_NGL), "-mmdev", VISION_MMPROJ_DEVICE, "--host", VISION_HOST, "--port", String(VISION_PORT), "--jinja", "--no-webui", "-np", "1"];
    if (threads > 0) args.push("-t", String(threads));
    let out = null;
    try {
      out = createWriteStream(VISION_LOG, { flags: "a" });
      out.on("error", () => {});
      out.write("\n===== " + new Date().toISOString() + " 启动视觉 sidecar =====\n" + llamaServerPath() + " " + args.join(" ") + "\n");
    } catch {
      out = null;
    }

    vision.starting = true;
    vision.error = "";
    let child;
    try {
      child = spawn(llamaServerPath(), args, { cwd: llamaDir(), windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    } catch (err) {
      vision.starting = false;
      if (out) out.end();
      throw visionFail(500, "启动视觉 sidecar 失败：" + String(err?.message ?? err) + "（检查 llama-server.exe 是否完整、是否被杀毒软件拦截）；详见 " + VISION_LOG);
    }
    let exited = null;
    vision.proc = child;
    vision.pid = child.pid || null;
    if (child.stdout) child.stdout.on("data", (buf) => { try { if (out) out.write(buf); } catch {} });
    if (child.stderr) child.stderr.on("data", (buf) => { try { if (out) out.write(buf); } catch {} });
    child.on("error", (err) => {
      exited = exited || { code: null, signal: null, error: err };
      if (vision.proc === child) {
        vision.proc = null;
        vision.pid = null;
        vision.starting = false;
        vision.error = String(err?.message ?? err);
      }
      if (out) {
        try { out.end(); } catch {}
      }
      log("视觉：spawn 失败 " + String(err?.message ?? err));
    });
    child.on("exit", (code, signal) => {
      exited = exited || { code, signal };
      if (out) {
        try { out.end(); } catch {}
      }
      // vision.proc 还指着它 = 不是我们主动 stop 的：那就是崩溃，明确记下来（下次转发会自动重启）
      if (vision.proc === child) {
        resetVisionState();
        log("视觉：sidecar 崩溃（code=" + code + (signal ? " signal=" + signal : "") + "），下次转发会崩溃重启；详见 " + VISION_LOG);
      } else {
        log("视觉 sidecar 退出（code=" + code + (signal ? " signal=" + signal : "") + "）");
      }
    });

    log("视觉：启动 " + path.basename(want.model) + " + " + path.basename(want.mmproj) + "（-ngl " + VISION_NGL + (VISION_NGL ? " GPU" : " CPU") + "，pid " + vision.pid + "），等待 /health ...");
    const t0 = Date.now();
    let ready = false;
    while (Date.now() - t0 < VISION_START_TIMEOUT_MS) {
      if (exited) break;
      if (await visionHealthOk()) {
        ready = true;
        break;
      }
      await sleep(500);
    }
    if (!ready) {
      let status = 504;
      let why = "等待 /health 超时（" + Math.round(VISION_START_TIMEOUT_MS / 1000) + "s）";
      if (exited) {
        status = 500;
        why = exited.error ? String(exited.error.message || exited.error) : "进程已退出（code=" + exited.code + "）";
      }
      const pid = vision.pid;
      killPidTree(pid);
      resetVisionState();
      vision.error = why;
      throw visionFail(status, "视觉 sidecar 启动失败：" + why + "；详见 " + VISION_LOG);
    }
    vision.starting = false;
    vision.model = want.model;
    vision.mmproj = want.mmproj;
    vision.startedAt = Date.now();
    vision.contextUsed = ctx;
    vision.idleSec = await visionIdleSec();
    touchVisionIdle();
    log("视觉 sidecar 就绪（" + path.basename(want.model) + " + " + path.basename(want.mmproj) + "，ctx " + ctx + " / " + (threads > 0 ? threads + " 线程" : "线程自动") + " / mmproj " + VISION_MMPROJ_DEVICE + "，" + ((Date.now() - t0) / 1000).toFixed(1) + "s，pid " + vision.pid + "）");
    return await visionPublicState(await scanVisionPairs(), ctx, vision.idleSec);
  });
}

/** 停止视觉 sidecar：杀进程树 + 等端口释放（供 /api/vision/stop 与 /api/load 使用） */
async function stopVision() {
  return runVisionLocked(stopVisionLocked);
}

async function stopVisionLocked() {
  const child = vision.proc;
  const pid = vision.pid || (child && child.pid) || null;
  if (!child && !pid) {
    resetVisionState();
    return { ok: true, running: false };
  }
  clearVisionIdle();
  log("视觉：停止 sidecar（pid " + pid + "）");
  killPidTree(pid);
  try {
    if (child && child.exitCode === null) child.kill();
  } catch {}
  resetVisionState();
  // 等端口真正释放：否则紧接着 start 会撞上「端口占用」
  const t0 = Date.now();
  while (Date.now() - t0 < 10000) {
    if (!(await visionPortInUse())) break;
    await sleep(200);
  }
  return { ok: true, running: false };
}

/** 收集请求里的图片：应用级 images 数组 + messages 里已有的 image_url */
function collectVisionImages(payload) {
  const images = [];
  if (Array.isArray(payload?.images)) {
    for (const im of payload.images) {
      if (typeof im === "string" && im.trim()) images.push(im.trim());
      else if (im && typeof im.url === "string" && im.url.trim()) images.push(im.url.trim());
    }
  }
  const messages = Array.isArray(payload?.messages) ? payload.messages : [];
  let hasContentImage = false;
  for (const m of messages) {
    if (Array.isArray(m?.content) && m.content.some((p) => p && p.type === "image_url")) hasContentImage = true;
  }
  return { images, hasContentImage };
}

/** 视觉转发串行队列：同一时刻只允许一个请求进 sidecar（Vulkan 并发会 device lost） */
const visionRequests = { busy: false, waiters: [] };

/** 排队等一个视觉转发槽位：FIFO，等太久（180s）就失败 */
function acquireVisionSlot() {
  return new Promise((resolve, reject) => {
    const waiter = { resolve, reject, timer: null, settled: false };
    waiter.timer = setTimeout(() => {
      if (waiter.settled) return;
      const i = visionRequests.waiters.indexOf(waiter);
      if (i >= 0) visionRequests.waiters.splice(i, 1);
      waiter.settled = true;
      reject(visionFail(503, "视觉请求排队超时（" + Math.round(VISION_QUEUE_TIMEOUT_MS / 1000) + "s）：上一个视觉请求还没结束，请稍后再试"));
    }, VISION_QUEUE_TIMEOUT_MS);
    visionRequests.waiters.push(waiter);
    dispatchVisionSlot();
  });
}

/** 叫号：空闲时取队首，resolve 一个只生效一次的 release */
function dispatchVisionSlot() {
  if (visionRequests.busy) return;
  const waiter = visionRequests.waiters.shift();
  if (!waiter) return;
  visionRequests.busy = true;
  clearTimeout(waiter.timer);
  if (waiter.settled) {
    // 已经超时/放弃的排队者，直接跳过
    visionRequests.busy = false;
    return dispatchVisionSlot();
  }
  waiter.settled = true;
  let released = false;
  waiter.resolve(() => {
    if (released) return;
    released = true;
    visionRequests.busy = false;
    dispatchVisionSlot();
  });
}

/** 写一块 SSE；客户端断开时别卡在 drain 上 */
function writeVisionChunk(res, chunk) {
  return new Promise((resolve) => {
    if (res.write(chunk)) return resolve();
    const done = () => {
      res.removeListener("drain", done);
      res.removeListener("close", done);
      resolve();
    };
    res.once("drain", done);
    res.once("close", done);
  });
}

/**
 * 转发前确认 sidecar 真的活着（进程存在 + /health ok）；崩了就自动重新拉起。
 * 转发瞬间仍可能再崩，由调用方重试一次兜底。
 */
async function ensureVisionReadyForChat(afterFailure) {
  if (visionRunning() && (await visionHealthOk())) return;
  if (visionRunning()) {
    log("视觉：sidecar 进程在但 /health 异常" + (afterFailure ? "（上次请求失败）" : "") + "，崩溃重启");
    await stopVision();
  } else if (afterFailure) {
    log("视觉：sidecar 崩溃重启（上次请求失败，进程已退出）");
  } else {
    log("视觉：sidecar 未运行（可能已崩溃），启动");
  }
  await startVision({});
}

/**
 * 带图聊天：确保 sidecar 就绪 → 把 images 拼进最后一条 user 的 content（text 在前、图在后）
 * → 补 enable_thinking=false → 转发 8101；stream 原样透传（SSE 逐块写回），非流式直接回 JSON。
 */
async function handleVisionChat(payload, res) {
  const messages = (Array.isArray(payload.messages) ? payload.messages : [])
    .filter((m) => m && typeof m === "object")
    .map((m) => Object.assign({}, m));
  if (!messages.length) return sendJson(res, 400, { error: { message: "缺少 messages" } });
  const { images } = collectVisionImages(payload);

  const userIdx = messages.map((m, i) => (m.role === "user" ? i : -1)).filter((i) => i >= 0).pop();
  if (userIdx === undefined) return sendJson(res, 400, { error: { message: "缺少 user 消息" } });
  const last = messages[userIdx];
  const parts = [];
  const addText = (t) => {
    const s = t == null ? "" : String(t);
    if (s.trim()) parts.push({ type: "text", text: s });
  };
  const addImage = (url) => {
    if (typeof url === "string" && url) parts.push({ type: "image_url", image_url: { url } });
  };
  if (typeof last.content === "string") {
    addText(last.content);
  } else if (Array.isArray(last.content)) {
    const texts = [];
    for (const p of last.content) {
      if (typeof p === "string") texts.push(p);
      else if (p && p.type === "text" && p.text != null) texts.push(String(p.text));
      else if (p && (p.type === "image_url" || p.type === "image")) addImage(typeof p.image_url === "string" ? p.image_url : p.image_url && p.image_url.url);
    }
    if (texts.length) addText(texts.join("\n"));
  }
  for (const url of images) addImage(url);
  last.content = parts;
  const imageCount = parts.filter((p) => p.type === "image_url").length;

  const fwd = Object.assign({}, payload, { messages });
  delete fwd.images;
  delete fwd.web;
  delete fwd.thinking;
  if (fwd.tools === true) delete fwd.tools; // 应用级开关（boolean），llama-server 只认工具数组
  if (!fwd.chat_template_kwargs || typeof fwd.chat_template_kwargs !== "object") fwd.chat_template_kwargs = {};
  // Qwen3.5 不带这个会把 token 全烧在思考上、content 为空（Lead 实测）
  if (fwd.chat_template_kwargs.enable_thinking === undefined) fwd.chat_template_kwargs.enable_thinking = false;
  if (fwd.max_tokens == null) fwd.max_tokens = 1024;
  const stream = Boolean(fwd.stream);

  const t0 = Date.now();
  // 串行锁：sidecar 的图像编码后端并发跑两个 mtmd 请求会崩（实测 Vulkan device lost / 0xC0000005），
  // 所以同一时刻只放一个请求进 sidecar；后来的排队（上限 180s）。
  vision.active++; // 排队中也算「有视觉请求」：这期间不允许加载文本模型
  const controller = new AbortController();
  let clientGone = false;
  res.on("close", () => {
    if (!res.writableEnded) {
      clientGone = true;
      controller.abort();
    }
  });
  let release = null;
  try {
    const queuedAt = Date.now();
    try {
      release = await acquireVisionSlot();
    } catch (err) {
      if (clientGone) return;
      return sendJson(res, err?.status || 503, { error: { message: String(err?.message ?? err) } });
    }
    const waited = Date.now() - queuedAt;
    if (waited >= 500) log("视觉：排队 " + waited + "ms 后开始转发（同一时刻只允许一个视觉请求）");
    if (clientGone) {
      log("视觉：客户端在排队时断开，放弃本次请求");
      return;
    }

    // 转发失败（多半是 sidecar 崩了）自动重启一次再重试；只允许在响应头/首块发出前重试
    for (let attempt = 1; ; attempt++) {
      try {
        await ensureVisionReadyForChat(attempt > 1);
      } catch (err) {
        if (clientGone) return;
        return sendJson(res, err?.status || 500, { error: { message: String(err?.message ?? err) } });
      }
      if (clientGone) return;

      let upstream = null;
      try {
        upstream = await fetch("http://" + VISION_HOST + ":" + VISION_PORT + "/v1/chat/completions", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(fwd),
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(VISION_REQUEST_TIMEOUT_MS)]),
        });
      } catch (err) {
        if (clientGone) return;
        if (attempt === 1) {
          log("视觉：转发失败（" + String(err?.message ?? err) + "），sidecar 崩溃重启后重试一次");
          continue;
        }
        log("视觉请求失败：" + String(err?.message ?? err));
        return sendJson(res, 502, { error: { message: "视觉 sidecar 请求失败：" + String(err?.message ?? err) + "（详见 " + VISION_LOG + "）" } });
      }

      if (!upstream.ok) {
        // sidecar 自己的 4xx/5xx（参数错、上下文不足……）：不管 stream 与否都按 JSON 原样回，别硬套 SSE
        let text = "";
        try {
          text = await upstream.text();
        } catch (err) {
          if (clientGone) return;
          if (attempt === 1) {
            log("视觉：读取错误响应失败（" + String(err?.message ?? err) + "），sidecar 崩溃重启后重试一次");
            continue;
          }
          return sendJson(res, 502, { error: { message: "视觉 sidecar 响应读取失败：" + String(err?.message ?? err) + "（详见 " + VISION_LOG + "）" } });
        }
        res.writeHead(upstream.status, {
          "content-type": upstream.headers.get("content-type") || "application/json; charset=utf-8",
          "x-local-vision": "1",
        });
        res.end(text);
        log("视觉请求失败 " + upstream.status + "（" + imageCount + " 张图）" + (Date.now() - t0) + "ms");
        return;
      }

      if (!stream) {
        let text;
        try {
          text = await upstream.text();
        } catch (err) {
          if (clientGone) return;
          if (attempt === 1) {
            log("视觉：非流式响应中断（" + String(err?.message ?? err) + "），sidecar 崩溃重启后重试一次");
            continue;
          }
          log("视觉请求失败：" + String(err?.message ?? err));
          return sendJson(res, 502, { error: { message: "视觉 sidecar 响应中断：" + String(err?.message ?? err) + "（详见 " + VISION_LOG + "）" } });
        }
        res.writeHead(upstream.status, {
          "content-type": upstream.headers.get("content-type") || "application/json; charset=utf-8",
          "x-local-vision": "1",
        });
        res.end(text);
        log("视觉请求 " + imageCount + " 张图 json " + upstream.status + " " + (Date.now() - t0) + "ms");
        return;
      }

      // 流式：先读到第一块再发响应头，这样「开头还没发出去」时崩了仍可重试一次
      const reader = upstream.body.getReader();
      let first;
      try {
        first = await reader.read();
      } catch (err) {
        if (clientGone) return;
        if (attempt === 1) {
          log("视觉：流式响应开头中断（" + String(err?.message ?? err) + "），sidecar 崩溃重启后重试一次");
          continue;
        }
        log("视觉请求失败：" + String(err?.message ?? err));
        return sendJson(res, 502, { error: { message: "视觉 sidecar 流式响应中断：" + String(err?.message ?? err) + "（详见 " + VISION_LOG + "）" } });
      }
      const sseHeaders = {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        "x-accel-buffering": "no",
        "x-local-vision": "1",
      };
      if (first.done) {
        res.writeHead(200, sseHeaders);
        res.end();
        log("视觉请求 " + imageCount + " 张图 stream " + upstream.status + " " + (Date.now() - t0) + "ms（空流）");
        return;
      }
      res.writeHead(200, sseHeaders);
      try {
        await writeVisionChunk(res, first.value);
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          await writeVisionChunk(res, value);
        }
      } catch (err) {
        if (!clientGone) log("视觉流中断：" + String(err?.message ?? err));
      }
      try { res.end(); } catch {}
      log("视觉请求 " + imageCount + " 张图 stream " + upstream.status + " " + (Date.now() - t0) + "ms");
      return;
    }
  } catch (err) {
    log("视觉请求异常：" + String(err?.message ?? err));
    if (!res.headersSent && !clientGone) sendJson(res, 500, { error: { message: "视觉请求异常：" + String(err?.message ?? err) } });
    else {
      try { res.end(); } catch {}
    }
  } finally {
    if (release) release();
    vision.active = Math.max(0, vision.active - 1);
    touchVisionIdle(); // 每次请求结束重新计时：还在用就不停
    scheduleVisionRestore(); // 看完图把文本模型装回来（默认 15s 后，期间再来图就顺延）
  }
}

/** 估算一段文本的 token 数，带兜底 */
function tokenCount(model, text) {
  const s = String(text ?? "");
  try {
    return model.tokenize(s).length;
  } catch {
    return Math.ceil(s.length / 2);
  }
}

/**
 * 按 token 预算裁掉最老的历史。
 *
 * 估算上乘了 1.15 安全系数并计入每条的模板开销——低估的代价是把上下文撑爆，
 * 实测会触发 `vk::Device::getFenceStatus: ErrorDeviceLost` 并直接让进程退出。
 */
function trimHistory(history, model, budgetTokens) {
  if (!history.length) return { kept: history, dropped: 0, remaining: 0 };
  const PER_ITEM_OVERHEAD = 12;
  const costs = history.map((h) => {
    const text = h.type === "user" ? h.text : Array.isArray(h.response) ? h.response.join(" ") : "";
    return Math.ceil(tokenCount(model, text) * 1.15) + PER_ITEM_OVERHEAD;
  });
  let total = costs.reduce((a, b) => a + b, 0);
  let start = 0;
  // 至少保留最后一条
  while (total > budgetTokens && start < history.length - 1) {
    total -= costs[start];
    start += 1;
  }
  return { kept: history.slice(start), dropped: start, remaining: total };
}

function toHistory(messages) {
  return messages
    .filter((m) => m.role === "user" || m.role === "assistant")
    .map((m) => {
      const text = typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? "");
      return m.role === "user" ? { type: "user", text } : { type: "model", response: [text] };
    });
}

/** 从会话历史里取出思考段文本（node-llama-cpp 不把 thought 段放进 responseText）。 */
function extractThoughts(session) {
  try {
    return session
      .getChatHistory()
      .filter((h) => h.type === "model")
      .flatMap((h) => h.response ?? [])
      .filter((s) => s && typeof s === "object" && s.segmentType === "thought")
      .map((s) => s.text)
      .join("\n")
      .trim();
  } catch {
    return "";
  }
}

// ---------------------------------------------------------------- 思考段拆分
/**
 * 把 ` thinking…<｜end▁of▁thinking｜>` 从正文里拆出来（流式安全）。
 *
 * 有些推理模型（DeepSeek-R1 蒸馏、gpt-oss）的聊天模板并不声明思考机制，
 * 于是这些标签会作为普通文本出现在回复里。这里按「先猜测、后确认」的方式做增量切分：
 * 每次只把可能是标签前缀的尾巴留住，其余立刻发出去，所以流式不会卡顿。
 */
const THINK_OPEN_TAG = String.fromCharCode(60) + "think" + String.fromCharCode(62); // 开标签，逐字符拼出来，避免源码里出现会被改写的字面量
const THINK_CLOSE_TAGS = [String.fromCharCode(60) + "/think" + String.fromCharCode(62), "<｜end▁of▁thinking｜>", "<|end▁of▁thinking|>"];

/** buf 末尾是最长「标签前缀」的长度（用于避免把半个标签当正文发出去） */
function partialSuffixLen(buf, tag) {
  const max = Math.min(buf.length, tag.length - 1);
  for (let n = max; n > 0; n -= 1) {
    if (buf.endsWith(tag.slice(0, n))) return n;
  }
  return 0;
}

/**
 * 创建一个流式拆分器：onThought 收思考段，onText 收正文。
 * 返回 { feed(chunk), finish() }，finish 时把残留按当前状态吐出去。
 */
function createThoughtSplitter(onThought, onText) {
  let mode = "text";
  let buf = "";

  const emitOut = (text) => {
    if (!text) return;
    if (mode === "think") onThought(text);
    else onText(text);
  };

  return {
    feed(chunk) {
      buf += chunk;
      for (;;) {
        if (mode === "text") {
          const i = buf.indexOf(THINK_OPEN_TAG);
          if (i >= 0) {
            if (i > 0) onText(buf.slice(0, i));
            buf = buf.slice(i + THINK_OPEN_TAG.length);
            mode = "think";
            continue;
          }
          const holdN = partialSuffixLen(buf, THINK_OPEN_TAG);
          const emit = buf.slice(0, buf.length - holdN);
          if (emit) onText(emit);
          buf = buf.slice(buf.length - holdN);
          return;
        }
        // 思考段：找最近的闭合标签
        let hit = -1;
        let hitLen = 0;
        for (const tag of THINK_CLOSE_TAGS) {
          const idx = buf.indexOf(tag);
          if (idx >= 0 && (hit < 0 || idx < hit)) {
            hit = idx;
            hitLen = tag.length;
          }
        }
        if (hit >= 0) {
          onThought(buf.slice(0, hit));
          buf = buf.slice(hit + hitLen);
          mode = "text";
          continue;
        }
        let holdN = 0;
        for (const tag of THINK_CLOSE_TAGS) holdN = Math.max(holdN, partialSuffixLen(buf, tag));
        const emit = buf.slice(0, buf.length - holdN);
        if (emit) onThought(emit);
        buf = buf.slice(buf.length - holdN);
        return;
      }
    },
    finish() {
      if (!buf) return;
      emitOut(buf);
      buf = "";
    },
  };
}

/** 一次性拆分（非流式用）：返回 { content, thought } */
function splitThinking(text) {
  let content = "";
  let thought = "";
  const sp = createThoughtSplitter(
    (t) => {
      thought += t;
    },
    (t) => {
      content += t;
    },
  );
  sp.feed(String(text ?? ""));
  sp.finish();
  return { content, thought: thought.trim() };
}

const EMPTY_HINT = "（模型没有产出任何内容——可以试试调大 max_tokens，或关闭深度思考）";

/**
 * 判断该模型是否**真的**支持思考。
 *
 * 只看聊天模板里有没有思考机制，而不是看有没有 Jinja 模板——
 * Qwen2.5、Phi-4-mini 都有 Jinja 模板，但模板里连 think 字样都没有。
 * Qwen3 系列用 `enable_thinking` 变量 + `<think>` 标签。
 */
function detectThinkingSupport(model) {
  try {
    const tpl = model.fileInfo?.metadata?.tokenizer?.chat_template;
    const s = typeof tpl === "string" ? tpl : Array.isArray(tpl) ? tpl.join("\n") : "";
    return /enable_thinking|<think>/i.test(s);
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------- 内置工具（演示 Agent）
const WORKSPACE = path.join(MODEL_DIR, "workspace");

// ---------------------------------------------------------------- 工作区（文件管理）
/**
 * 页面里的「文件」面板和模型工具共用这套读写。
 * 所有路径都限制在 <MODEL_DIR>\workspace 内，越界一律拒绝。
 */
const WS_MAX_READ = 512 * 1024;
const WS_MAX_WRITE = 512 * 1024;
const WS_MAX_UPLOAD = 10 * 1024 * 1024;

function wsResolve(rel) {
  const clean = String(rel ?? "").replace(/\\/g, "/").replace(/^\/+/, "");
  const root = path.resolve(WORKSPACE);
  const full = path.resolve(root, clean);
  if (full !== root && !full.startsWith(root + path.sep)) throw new Error("路径越界");
  return full;
}

function wsRel(full) {
  return path.relative(WORKSPACE, full).replace(/\\/g, "/");
}

async function wsList(rel) {
  const dir = wsResolve(rel);
  await mkdir(dir, { recursive: true });
  const items = await readdir(dir, { withFileTypes: true });
  const out = [];
  for (const it of items) {
    if (it.name === "sessions") continue; // 会话存档不对用户展示
    const full = path.join(dir, it.name);
    let size = 0;
    let mtime = 0;
    try {
      const st = await stat(full);
      size = st.size;
      mtime = st.mtimeMs;
    } catch {}
    out.push({ name: it.name, path: wsRel(full), dir: it.isDirectory(), size, mtime });
  }
  out.sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name) : a.dir ? -1 : 1));
  const parent = path.dirname(dir) === dir ? null : (wsRel(path.dirname(dir)) || "");
  return { dir: wsRel(dir), parent, entries: out };
}

async function wsRead(rel) {
  const full = wsResolve(rel);
  const st = await stat(full);
  if (!st.isFile()) throw new Error("不是文件");
  if (st.size > WS_MAX_READ) throw new Error("文件超过 " + Math.round(WS_MAX_READ / 1024) + "KB，拒绝打开");
  const buf = await readFile(full);
  if (buf.includes(0)) throw new Error("这是二进制文件，不支持在面板里编辑");
  return { path: wsRel(full), size: st.size, content: buf.toString("utf8") };
}

async function wsSave(rel, content) {
  const full = wsResolve(rel);
  if (!wsRel(full)) throw new Error("不能写工作区根目录");
  const text = String(content ?? "");
  if (Buffer.byteLength(text) > WS_MAX_WRITE) throw new Error("内容超过 " + Math.round(WS_MAX_WRITE / 1024) + "KB");
  await mkdir(path.dirname(full), { recursive: true });
  await writeFile(full, text, "utf8");
  const st = await stat(full);
  return { path: wsRel(full), size: st.size };
}

// ---------------------------------------------------------------- 代码工作区（Agent 模式代码收录 / 模型审查）
/**
 * Agent 模式下助手回复里的围栏代码块由前端提取后 POST 到 /api/code/capture，
 * 统一落到工作区 code/ 子目录；这里只做清洗、限量与落盘，路径复用上面的 ws* 函数。
 */
const CODE_CAPTURE_MAX_FILES = 20;
const CODE_FILE_MAX_CHARS = 200000;
const CODE_TOTAL_MAX_CHARS = 400000;
const CODE_REVIEW_MAX_CHARS = 20000;
/** 审查用小上下文的档位：首选 8192，模型训练上下文小就逐档回退（4096 → 2048） */
const CODE_REVIEW_CONTEXT_SIZES = [8192, 4096, 2048];
/**
 * 审查/修正的生成上限：到点用 AbortSignal 掐掉（node-llama-cpp 的 promptWithMeta 支持 signal）。
 * 为什么要这个：某些模型（实测 Phi-4-mini，日志有 "Phi SWA is currently disabled"）在 Vulkan 上
 * 偶尔会卡在生成里不返回，界面就永远「审查中…」；有超时至少能给出明确错误。
 * 注意：如果原生层彻底卡住（事件循环都不转），JS 定时器本身也发不出去，那种情况只能重启进程。
 */
const CODE_JOB_TIMEOUT_MS = Math.max(60000, Math.min(900000, Number(process.env.CODE_JOB_TIMEOUT_MS) || 600000));
/** 生成「停滞」看门狗：超过这么久没有任何 delta 就掐掉（原生层卡死的兜底）；探针会把阈值降到 1s */
const CODE_JOB_IDLE_TIMEOUT_MS = Math.max(1000, Math.min(300000, Number(process.env.CODE_JOB_IDLE_TIMEOUT_MS) || 120000));
/** 代码审查的 system prompt（契约第三节 3.2 逐字）：四节固定标题，先结论后问题 */
const CODE_REVIEW_SYSTEM =
  "你是严格的代码审查员。结合用户给出的意图，判断这段代码的实现是否合理：先给结论，再列主要问题（按严重度排序，指出具体位置或片段），再给可执行的改进建议，最后说明风险与边界。用中文、Markdown，四节标题固定为：## 结论 / ## 主要问题 / ## 改进建议 / ## 风险与边界。不要复述整段代码，不要客套。";

/**
 * 把前端/模型给的文件名洗成安全的 basename：
 * 剥掉路径（/ 与 \）、折叠 ..、只留 [A-Za-z0-9._-] 与中文；
 * 空名 → snippet，无扩展名 → 补 .txt。
 */
function codeSafeName(raw) {
  let name = String(raw ?? "").split(/[\\/]/).pop() ?? "";
  name = name.replace(/[^\w.\-\u4e00-\u9fa5]/g, "");
  name = name.replace(/\.{2,}/g, ".");
  name = name.replace(/^\.+/, "").replace(/\.+$/, "");
  if (!name) return "snippet.txt";
  // 超长文件名在 Windows 上会直接 ENAMETOOLONG，扩展名之前最多留 60 个字符
  const ext = path.extname(name).slice(0, 12);
  if (!ext) return name.slice(0, 60) + ".txt";
  const stem = name.slice(0, -ext.length).slice(0, 60) || "snippet";
  return stem + ext;
}

/**
 * 以「不覆盖」的方式写文件：同名时依次退到 name-2.ext、name-3.ext…
 * 用 open(…, "wx") 判断是否已存在，避免先 exists 再写之间的竞态。
 */
async function codeWriteUnique(dirRel, baseName, content) {
  const ext = path.extname(baseName);
  const stem = baseName.slice(0, baseName.length - ext.length) || "snippet";
  for (let n = 1; n <= 999; n++) {
    const name = n === 1 ? baseName : stem + "-" + n + ext;
    const full = wsResolve(dirRel + "/" + name);
    let fh = null;
    try {
      fh = await open(full, "wx");
    } catch (e) {
      if (e?.code === "EEXIST") continue;
      throw e;
    }
    try {
      await fh.writeFile(content, "utf8");
    } finally {
      await fh.close().catch(() => {});
    }
    const st = await stat(full);
    return { name, path: wsRel(full), bytes: st.size };
  }
  throw new Error("同名文件过多");
}

/** POST /api/code/capture：收录 1–20 段代码到 code/，返回落盘清单 */
async function handleCodeCapture(req, res) {
  let body;
  try {
    body = await readBody(req);
  } catch (e) {
    const status = e?.code === "BODY_TOO_LARGE" ? 413 : 400;
    return sendJson(res, status, { error: { message: e?.message ?? "JSON 解析失败" } });
  }
  const files = Array.isArray(body?.files) ? body.files : [];
  if (!files.length) return sendJson(res, 400, { error: { message: "缺少 files" } });
  if (files.length > CODE_CAPTURE_MAX_FILES) {
    return sendJson(res, 400, { error: { message: "一次最多收录 " + CODE_CAPTURE_MAX_FILES + " 个文件" } });
  }
  let total = 0;
  const prepared = [];
  for (const f of files) {
    const content = typeof f?.content === "string" ? f.content : "";
    if (!content) return sendJson(res, 400, { error: { message: "文件的 content 必须是非空字符串" } });
    if (content.length > CODE_FILE_MAX_CHARS) {
      return sendJson(res, 413, { error: { message: "单个文件超过 " + CODE_FILE_MAX_CHARS + " 字符" } });
    }
    total += content.length;
    prepared.push({ name: codeSafeName(f?.name), content });
  }
  if (total > CODE_TOTAL_MAX_CHARS) {
    return sendJson(res, 413, { error: { message: "合计超过 " + CODE_TOTAL_MAX_CHARS + " 字符" } });
  }
  try {
    await mkdir(wsResolve("code"), { recursive: true });
    const saved = [];
    for (const p of prepared) saved.push(await codeWriteUnique("code", p.name, p.content));
    log("代码收录 " + saved.length + " 个 → code/：" + saved.map((s) => s.name).join("、"));
    return sendJson(res, 200, { ok: true, dir: "code", saved });
  } catch (err) {
    return sendJson(res, 500, { error: { message: String(err?.message ?? err) } });
  }
}

/**
 * POST /api/code/review：结合用户意图审查一段代码。
 * 照 generateTitleWithModel() 的写法单开一个 8192 的小 context，
 * 不往主会话的 sequence 里塞 token，因此不会破坏下一轮复用的 KV 缓存；用完即 dispose。
 */
async function handleCodeReview(req, res) {
  let body;
  try {
    body = await readBody(req);
  } catch (e) {
    const status = e?.code === "BODY_TOO_LARGE" ? 413 : 400;
    return sendJson(res, status, { error: { message: e?.message ?? "JSON 解析失败" } });
  }
  const code = typeof body?.code === "string" ? body.code : "";
  if (!code.trim()) return sendJson(res, 400, { error: { message: "缺少 code" } });
  if (code.length > CODE_REVIEW_MAX_CHARS) {
    return sendJson(res, 413, { error: { message: "代码太长（上限 " + CODE_REVIEW_MAX_CHARS + " 字符）" } });
  }
  if (!state.model) return sendJson(res, 409, { error: { message: "先加载一个模型" } });
  if (activeChats > 0) return sendJson(res, 409, { error: { message: "模型正忙，稍后再试" } });

  const file = String(body.file ?? "").trim().slice(0, 120) || "未命名";
  const lang = String(body.lang ?? "").trim().slice(0, 40) || "未知";
  const intent = String(body.intent ?? "").trim().slice(0, 500) || "（未提供，按代码本身判断）";
  const rawMax = Number(body.max_tokens);
  const maxTokens = Math.max(128, Math.min(1600, Number.isFinite(rawMax) && rawMax > 0 ? Math.round(rawMax) : 900));
  const prompt =
    "【用户意图】" + intent + "\n" +
    "【文件】" + file + "\n" +
    "【语言】" + lang + "\n\n" +
    "```" + (lang === "未知" ? "" : lang) + "\n" + code + "\n```";

  const t0 = Date.now();
  let ctx = null;
  let ctxSize = 0;
  let ctxErr = null;
  try {
    // 档位回退：8192 在 2048/4096 训练上下文的模型上建不起来（createContext 抛错），
    // 依次降档；实际用到的档位写进日志和响应，探针/排错能一眼看出。
    for (const size of CODE_REVIEW_CONTEXT_SIZES) {
      try {
        ctx = await state.model.createContext({ contextSize: size });
        ctxSize = size;
        break;
      } catch (e) {
        ctxErr = e;
        log("代码审查上下文 " + size + " 建不起来，降到下一档：" + String(e?.message ?? e).slice(0, 80));
      }
    }
    if (!ctx) throw ctxErr ?? new Error("无法创建代码审查用的上下文");
    const session = new LlamaChatSession({
      contextSequence: ctx.getSequence(),
      // 必须和主聊天路径用同一个「不思考」模板，否则思考模型会先写满思维链
      chatWrapper: state.wrapperNoThink ?? "auto",
      systemPrompt: CODE_REVIEW_SYSTEM,
    });
    const review = String(await session.prompt(prompt, { maxTokens, temperature: 0.2 })).trim();
    const seconds = +((Date.now() - t0) / 1000).toFixed(1);
    log("代码审查 " + file + " " + (review ? "ok" : "空输出") + " 上下文 " + ctxSize + " " + seconds + "s");
    return sendJson(res, 200, { ok: true, review, seconds, model: state.file, maxTokens, contextSize: ctxSize });
  } catch (e) {
    const seconds = +((Date.now() - t0) / 1000).toFixed(1);
    log("代码审查 " + file + " 失败 " + (ctxSize ? "上下文 " + ctxSize + " " : "") + seconds + "s: " + String(e?.message ?? e));
    return sendJson(res, 500, { error: { message: String(e?.message ?? e) } });
  } finally {
    if (ctx) await ctx.dispose().catch(() => {});
  }
}

// ---------------------------------------------------------------- 代码审查（流式）+ 修正（v1.7.0）
/**
 * 为什么要单开一条流式通道：非流式的 /api/code/review 要等模型整段写完（小模型 20–60s），
 * 界面上只能看「审查中…」。这里把「审查思路」逐段推给界面（像深度思考），最后再给结构化的
 * findings 让界面把问题行高亮出来；修正（/api/code/fix）则流式给出改好的完整代码 + 改动行区间。
 *
 * 仍然用独立小 context（不碰主会话 sequence，所以不会毁下一轮的 KV 缓存）；
 * 模型可选：默认 = 本对话已加载的模型，显式指定另一个就先切过去（会卸载当前模型）。
 */
const FENCE = "\u0060\u0060\u0060";
const CODE_REVIEW_THINK_SYSTEM = [
  "你是严格的代码审查员。用户会给出【用户意图】【文件】【语言】【代码行数】和代码本身的围栏块。",
  "这一轮只输出「审查思路」：逐条分析可疑点，每行以 - 开头，写清「行号 + 判断依据 + 可能后果」；",
  "先按行顺序通读：每读完约 10 行，单独输出一行「- 读至第 N 行」（N 是当前读到的行号，只写这一句，不要解释）；",
  "行号必须逐行数准，只能指向真正包含代码的行（有语句/表达式），不要指向空行、注释行或文件末尾的空行。",
  "不要复述整段代码，不要客套，不要输出 JSON，不要输出代码块。",
].join("\n");
const CODE_REVIEW_JSON_SYSTEM = [
  "你只输出一个 JSON 对象，不要解释、不要客套、不要代码块以外的内容。",
  "对象的格式固定为：",
  '{"summary":"一句话结论","issues":[{"line":12,"endLine":12,"severity":"error","title":"短标题","detail":"为什么是问题","fix":"具体怎么改"}]}',
  "line/endLine 是 1 起始行号，必须落在给定代码的行数范围内，且必须指向包含代码的行（有语句/表达式）；不要指向空行或纯注释行（#、//）；severity 只能是 error / warn / info；没有问题就是 issues: []。",
].join("\n");
const CODE_FIX_SYSTEM = [
  "你是代码修复器。用户会给出代码、问题清单（可能为空）和意图。",
  "请输出修正后的完整代码，放在一个带语言标记的围栏里；围栏之前最多 1–3 行说明改了什么。",
  "只做必要修改，保持原有风格、缩进与结构；不要输出多个代码块，不要复述原代码，不要省略内容。",
].join("\n");

/** 代码审查/修正串行化：同一时刻只跑一个（抢同一份模型权重与内存） */
const codeJob = { chain: Promise.resolve(), busy: false, pending: 0 };
function codeJobLocked(fn) {
  codeJob.pending += 1;
  codeJob.busy = true;
  const done = () => { codeJob.pending -= 1; if (codeJob.pending <= 0) { codeJob.pending = 0; codeJob.busy = false; } };
  const run = codeJob.chain.then(fn, fn);
  codeJob.chain = run.then(done, done).catch(() => {});
  return run;
}

function sseOpen(res, extra = {}) {
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
    connection: "keep-alive",
    "x-code-stream": "1",
    ...extra,
  });
  return (obj) => {
    try { res.write("data: " + JSON.stringify(obj) + "\n\n"); } catch {}
  };
}

function codeJobError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

/**
 * 选审查/修正用的模型：
 *  - 没指定 → 本对话已加载的（没有就 409）
 *  - 指定了 → 必须是模型目录里真实存在的（404）；与当前不同就先切过去（卸载当前模型）
 */
async function pickCodeJobModel(raw) {
  const want = String(raw ?? "").trim();
  if (!want) {
    if (!state.model) throw codeJobError(409, "还没有加载模型：先在顶栏选一个，或在「审查模型」里选一个");
    return { file: state.file || "", switched: false };
  }
  if (want.includes("/") || want.includes("\\") || want.includes("..")) throw codeJobError(400, "非法的模型文件名");
  const models = await scanModels();
  const hit = models.find((m) => m.file === want) || models.find((m) => String(m.file).toLowerCase() === want.toLowerCase());
  if (!hit) throw codeJobError(404, "找不到模型：" + want);
  if (state.model && state.file === hit.file) return { file: hit.file, switched: false };
  if (state.loading) throw codeJobError(409, "已有模型正在加载，稍后再试");
  if (activeChats > 0) throw codeJobError(409, "有对话正在进行，先等它结束（或点停止）再换审查模型");
  if (vision.active > 0) throw codeJobError(409, "有视觉请求正在进行，先等它结束再换审查模型");
  if (vision.starting) throw codeJobError(409, "视觉模型正在启动，稍后再换审查模型");
  if (visionRunning()) {
    log("代码审查换模型：先停视觉 sidecar（内存互斥）");
    await stopVision();
  }
  log("代码审查：切换到模型 " + hit.file);
  await loadModel(hit.file, DEFAULT_CONTEXT);
  return { file: hit.file, switched: true };
}

/** 建审查用小上下文：8192 → 4096 → 2048 逐档回退 */
async function openReviewContext() {
  let ctx = null;
  let size = 0;
  let lastErr = null;
  for (const s of CODE_REVIEW_CONTEXT_SIZES) {
    try {
      ctx = await state.model.createContext({ contextSize: s });
      size = s;
      break;
    } catch (e) {
      lastErr = e;
      log("代码审查上下文 " + s + " 建不起来，降到下一档：" + String(e?.message ?? e).slice(0, 80));
    }
  }
  if (!ctx) throw lastErr ?? new Error("无法创建代码审查用的上下文");
  return { ctx, size };
}

/** 审查用的提示词（代码放最后一个围栏，模型最容易照着走） */
function codeJobPrompt({ code, lang, file, intent, lineCount }) {
  return [
    "【用户意图】" + (String(intent ?? "").trim() || "（未提供，按代码本身判断）"),
    "【文件】" + (String(file ?? "").trim() || "未命名"),
    "【语言】" + (String(lang ?? "").trim() || "未知"),
    "【代码行数】" + lineCount,
    "【进度标记】通读时每约 10 行输出一行「- 读至第 N 行」；问题条目写成「- 第 N 行：判断依据 + 可能后果」。",
    "",
    "代码：",
    FENCE + String(lang ?? "").trim(),
    code,
    FENCE,
  ].join("\n");
}

/** 分段审查提示词：告诉模型本段在全文中的行号范围；回答里的行号用「本段相对行号」 */
function codeChunkPrompt({ code, lang, file, intent, from, to, lineCount }) {
  return [
    "【用户意图】" + (String(intent ?? "").trim() || "（未提供，按代码本身判断）"),
    "【文件】" + (String(file ?? "").trim() || "未命名"),
    "【语言】" + (String(lang ?? "").trim() || "未知"),
    "【全文行数】" + lineCount + "；本次只审查第 " + (from + 1) + "–" + to + " 行（本段共 " + (to - from) + " 行）",
    "【行号规则】下面片段从第 1 行开始编号；回答里的行号请用本段相对行号（1 起），不要用全文行号。",
    "",
    "代码（第 " + (from + 1) + "–" + to + " 行）：",
    FENCE + String(lang ?? "").trim(),
    code,
    FENCE,
  ].join("\n");
}

/** 从自由文本里抠出最后一个 JSON 对象（按括号配对，忽略字符串里的括号）；抠不到返回 null */
function extractJsonObject(text) {
  const src = String(text ?? "");
  for (let start = src.lastIndexOf("{"); start >= 0; start = src.lastIndexOf("{", start - 1)) {
    let depth = 0;
    let inStr = false;
    let esc = false;
    let end = -1;
    for (let i = start; i < src.length; i += 1) {
      const ch = src[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === "\\") esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') { inStr = true; continue; }
      if (ch === "{") depth += 1;
      else if (ch === "}") {
        depth -= 1;
        if (depth === 0) { end = i; break; }
      }
    }
    if (end > start) {
      try {
        const o = JSON.parse(src.slice(start, end + 1));
        if (o && (Array.isArray(o.issues) || typeof o.summary === "string")) return o;
      } catch {}
    }
  }
  return null;
}

/** 从模型输出里取最后一个 json 围栏块解析成 findings；行号 clamp，字段一律转字符串 */
function parseFindingsFromText(text, lineCount) {
  const src = String(text ?? "");
  const lower = src.toLowerCase();
  const marker = FENCE + "json";
  let obj = null;
  let start = lower.lastIndexOf(marker);
  while (start >= 0 && !obj) {
    const bodyStart = src.indexOf("\n", start);
    const end = bodyStart < 0 ? -1 : src.indexOf(FENCE, bodyStart);
    if (bodyStart >= 0 && end > bodyStart) {
      try { obj = JSON.parse(src.slice(bodyStart, end).trim()); } catch { obj = null; }
    }
    if (!obj) start = lower.lastIndexOf(marker, start - 1);
  }
  if (!obj) obj = extractJsonObject(src);
  const maxLine = Math.max(1, Number(lineCount) || 1);
  const issues = [];
  if (obj && Array.isArray(obj.issues)) {
    for (const it of obj.issues.slice(0, 60)) {
      if (!it || typeof it !== "object") continue;
      const line = Math.min(Math.max(1, Math.round(Number(it.line) || 1)), maxLine);
      const endLine = Math.min(Math.max(line, Math.round(Number(it.endLine) || line)), maxLine);
      const sev = String(it.severity ?? "").toLowerCase();
      issues.push({
        line,
        endLine,
        severity: sev === "error" || sev === "warn" || sev === "info" ? sev : "warn",
        title: String(it.title ?? "").slice(0, 120) || "问题",
        detail: String(it.detail ?? "").slice(0, 800),
        fix: String(it.fix ?? "").slice(0, 800),
      });
    }
  }
  return {
    summary: obj && typeof obj.summary === "string" ? obj.summary.slice(0, 300) : "",
    issues,
    parsed: Boolean(obj),
  };
}

/** 这一行算不算「含代码的行」：空行、纯注释行（# / // / 块注释）不算（v1.7.1 行号校正用） */
function isCodeLine(text) {
  const t = String(text ?? "").trim();
  if (!t) return false;
  if (t.startsWith("#")) return false;
  if (t.startsWith("//")) return false;
  if (t.startsWith("/*")) return false;
  if (/^\*[\s*\/]/.test(t)) return false; // 块注释续行 / **/ / */
  return true;
}

/**
 * 把问题行号吸到最近的非空代码行（v1.7.1，契约外补充）。
 * 小模型常把问题标到空行 / 注释行上，界面高亮落在空行非常误导；
 * 这里只在 ±2 行内找最近的含代码行并平移 line/endLine，找不到就保持原样（原有 clamp 保留）。
 */
function snapIssuesToCodeLines(issues, code) {
  const lines = String(code ?? "").replace(/\r\n/g, "\n").split("\n");
  const n = lines.length;
  if (!n) return issues;
  const isCode = lines.map(isCodeLine);
  // 同距离时先向下找：注释行通常注释的是下一行，空行也多半是模型数偏了一行
  const nearestCode = (ln) => {
    for (let d = 0; d <= 2; d += 1) {
      const down = ln + d;
      const up = ln - d;
      if (down >= 1 && down <= n && isCode[down - 1]) return down;
      if (up !== down && up >= 1 && up <= n && isCode[up - 1]) return up;
    }
    return 0;
  };
  for (const it of issues) {
    const line = Math.max(1, Math.min(n, Math.round(Number(it.line) || 1)));
    if (isCode[line - 1]) continue;
    const hit = nearestCode(line);
    if (!hit) continue;
    const delta = hit - line;
    const end = Math.max(line, Math.min(n, Math.round(Number(it.endLine) || line)));
    it.line = hit;
    it.endLine = Math.max(hit, Math.min(n, end + delta));
  }
  return issues;
}

/** 从模型输出里取最长的那个围栏代码块（修正接口用）；没有围栏就返回空串（调用方退化成全文） */
function extractFencedCode(text) {
  const src = String(text ?? "");
  let best = "";
  let i = 0;
  while (i < src.length) {
    const s = src.indexOf(FENCE, i);
    if (s < 0) break;
    const lineEnd = src.indexOf("\n", s);
    if (lineEnd < 0) break;
    const e = src.indexOf(FENCE, lineEnd);
    if (e < 0) break;
    const body = src.slice(lineEnd + 1, e);
    if (body.length > best.length) best = body;
    i = e + FENCE.length;
  }
  return best.replace(/\s+$/, "");
}

/**
 * 行级 diff：返回新代码里被改动（改了/新增）的行区间，给界面高亮「改动行」用。
 * 用 LCS；代码 ≤20000 字符（几百行）时表很小；太大就退化成整篇变更。
 */
function diffLineRanges(oldText, newText) {
  const a = String(oldText ?? "").replace(/\r\n/g, "\n").split("\n");
  const b = String(newText ?? "").replace(/\r\n/g, "\n").split("\n");
  const n = a.length;
  const m = b.length;
  if (!m) return { changes: [], added: 0, removed: n, lineCount: 0 };
  if (n * m > 4000000) return { changes: [{ start: 1, end: m }], added: m, removed: n, lineCount: m, coarse: true };
  const w = m + 1;
  const dp = new Uint16Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i * w + j] = a[i] === b[j] ? dp[(i + 1) * w + j + 1] + 1 : Math.max(dp[(i + 1) * w + j], dp[i * w + j + 1]);
    }
  }
  const changed = new Uint8Array(m);
  let i = 0;
  let j = 0;
  let added = 0;
  let removed = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { i += 1; j += 1; continue; }
    if (dp[(i + 1) * w + j] >= dp[i * w + j + 1]) { i += 1; removed += 1; }
    else { changed[j] = 1; added += 1; j += 1; }
  }
  for (; i < n; i += 1) removed += 1;
  for (; j < m; j += 1) { changed[j] = 1; added += 1; }
  const changes = [];
  let rs = -1;
  for (let k = 0; k < m; k += 1) {
    if (changed[k] && rs < 0) rs = k;
    if (!changed[k] && rs >= 0) { changes.push({ start: rs + 1, end: k }); rs = -1; }
  }
  if (rs >= 0) changes.push({ start: rs + 1, end: m });
  return { changes, added, removed, lineCount: m };
}

/** POST /api/code/review/stream —— 流式审查（SSE） */
async function handleCodeReviewStream(req, res) {
  if (req.headers["x-local-token"] !== LOCAL_TOKEN) {
    return sendJson(res, 403, { error: { message: "缺少或错误的本地令牌（x-local-token）" } });
  }
  let body;
  try {
    body = await readBody(req);
  } catch (e) {
    return sendJson(res, e?.code === "BODY_TOO_LARGE" ? 413 : 400, { error: { message: e?.message ?? "JSON 解析失败" } });
  }
  const code = typeof body?.code === "string" ? body.code : "";
  if (!code.trim()) return sendJson(res, 400, { error: { message: "缺少 code" } });
  if (code.length > CODE_REVIEW_MAX_CHARS) {
    return sendJson(res, 413, { error: { message: "代码太长（上限 " + CODE_REVIEW_MAX_CHARS + " 字符）" } });
  }
  const lineCount = code.split("\n").length;
  const rawMax = Number(body?.max_tokens);
  const maxTokens = Math.max(128, Math.min(2000, Number.isFinite(rawMax) && rawMax > 0 ? Math.round(rawMax) : 1200));
  const rawJsonMax = Number(body?.json_max_tokens);
  const jsonMaxTokens = Math.max(200, Math.min(1200, Number.isFinite(rawJsonMax) && rawJsonMax > 0 ? Math.round(rawJsonMax) : 700));
  const lang = String(body?.lang ?? "").trim().slice(0, 40);
  const file = String(body?.file ?? "").trim().slice(0, 120);
  const intent = String(body?.intent ?? "").trim().slice(0, 500);

  // v1.7.1：客户端断开（点「停止」/关面板）就把生成掐掉，别再把整段跑完白烧 CPU
  let clientGone = false;
  let ac = null;
  const onClientClose = () => {
    if (clientGone) return;
    clientGone = true;
    try { if (ac) ac.abort(codeJobError(499, "客户端已断开（已停止）")); } catch {}
  };
  res.on("close", onClientClose);

  return codeJobLocked(async () => {
    const t0 = Date.now();
    let send = null;
    try {
      const pick = await pickCodeJobModel(body?.model);
      let { ctx, size } = await openReviewContext();
      try {
        if (clientGone) {
          log("代码审查(流式) " + (file || "未命名") + " 客户端已断开，跳过生成");
          return;
        }
        send = sseOpen(res);
        send({ type: "meta", model: path.basename(pick.file), modelFile: pick.file, contextSize: size, switchedModel: pick.switched, startedAt: t0 });
        const session = new LlamaChatSession({
          contextSequence: ctx.getSequence(),
          // 和主聊天一致用「不思考」模板：审查思路靠 prompt 里要求的结构化输出来，别让思考链把 token 吃光
          chatWrapper: state.wrapperNoThink ?? "auto",
          systemPrompt: CODE_REVIEW_THINK_SYSTEM,
        });
        // 第一阶段：只流式输出「审查思路」（小模型一次要两样经常给不出合法 JSON，所以拆成两轮）
        let thinkText = "";
        const idleSec = Math.round(CODE_JOB_IDLE_TIMEOUT_MS / 1000);
        ac = new AbortController();
        const watchdog = setTimeout(() => ac.abort(codeJobError(504, "审查超时（" + Math.round(CODE_JOB_TIMEOUT_MS / 1000) + "s 没有跑完）：换个模型或分段审查")), CODE_JOB_TIMEOUT_MS);
        // F2 生成停滞看门狗：进入生成即开始计时，每个 chunk 重置；原生层卡死（长时间零输出）时掐掉，释放 codeJob 锁
        const onIdle = () => {
          log("代码审查(流式) " + (file || "未命名") + " 停滞 " + idleSec + "s 无输出，已中止");
          try { ac.abort(codeJobError(504, "审查生成 " + idleSec + " 秒没有任何输出（本地模型可能卡死）：请重启启动器后重试，或改用云端复审")); } catch {}
        };
        let idleWatchdog = setTimeout(onIdle, CODE_JOB_IDLE_TIMEOUT_MS);
        const armIdle = () => { clearTimeout(idleWatchdog); idleWatchdog = setTimeout(onIdle, CODE_JOB_IDLE_TIMEOUT_MS); };
        // 2026-11-29（v1.11.3 起，v1.13.3 抽成模块）：把第一阶段「读至第 N 行」/「第 N 行：说明」
        // 解析成结构化 progress 事件推给界面（浮条 + 追踪框随阅读进度下移）。只发新坐标。
        const track = createProgressParser({
          lineCount,
          emit: (p) => send({ type: "progress", phase: "read", line: p.line, endLine: p.endLine, note: p.note, lineCount }),
        });
        let meta;
        try {
          meta = await session.promptWithMeta(codeJobPrompt({ code, lang, file, intent, lineCount }), {
            maxTokens,
            temperature: 0.2,
            signal: ac.signal,
            onResponseChunk: (c) => {
              armIdle();
              if (c && c.text) {
                thinkText += c.text;
                send({ type: "delta", text: c.text });
                track.feed(c.text);
              }
            },
          });
          track.finish();
        } finally {
          clearTimeout(watchdog);
          clearTimeout(idleWatchdog);
        }
        const thinking = String(meta?.responseText ?? "") || thinkText;
        if (clientGone) throw codeJobError(499, "客户端已断开（已停止）");
        // 第二阶段：把这一轮审查整理成 JSON（同一个 context 里问，很便宜）
        send({ type: "phase", phase: "findings" });
        // 阶段2 不再转发 delta：每 20s 发一次 progress 心跳，界面能显示「正在整理结论」，
        // 也顺带解决「后端允许 240s、前端 120s 空闲闸先误判」的老问题（2026-11-22 实测 512s 静默）。
        const findingsHeartbeat = setInterval(() => {
          try { send({ type: "progress", phase: "findings", line: 0, endLine: 0, note: "", lineCount }); } catch {}
        }, 20000);
        try { send({ type: "progress", phase: "findings", line: 0, endLine: 0, note: "", lineCount }); } catch {}
        const jsonPrompt = [
          "【代码行数】" + lineCount,
          "把上面这次审查整理成一个 JSON 对象，只输出 JSON，不要解释：",
          CODE_REVIEW_JSON_SYSTEM.split("\n").slice(2).join("\n"),
          "",
          "审查思路原文（供你归纳，不要复述）：",
          String(thinking).slice(-2000),
        ].join("\n");
        ac = new AbortController();
        // 2026-11-22：9B 在长代码上「整理 JSON」经常超过 120s，放宽到 240s（仍受总超时约束）
        const watchdog2 = setTimeout(() => ac.abort(codeJobError(504, "审查结论整理超时")), Math.min(240000, CODE_JOB_TIMEOUT_MS));
        // F2 整理阶段停滞看门狗：onResponseChunk 只重置不转发；与第一阶段同阈值
        const onJsonIdle = () => {
          log("代码审查(流式) " + (file || "未命名") + " 停滞 " + idleSec + "s 无输出，已中止（整理结论阶段）");
          try { ac.abort(codeJobError(504, "审查结论整理 " + idleSec + " 秒没有任何输出（本地模型可能卡死）")); } catch {}
        };
        let jsonIdleWatchdog = setTimeout(onJsonIdle, CODE_JOB_IDLE_TIMEOUT_MS);
        const armJsonIdle = () => { clearTimeout(jsonIdleWatchdog); jsonIdleWatchdog = setTimeout(onJsonIdle, CODE_JOB_IDLE_TIMEOUT_MS); };
        let jm;
        try {
          jm = await session.promptWithMeta(jsonPrompt, {
            maxTokens: jsonMaxTokens,
            temperature: 0.1,
            signal: ac.signal,
            onResponseChunk: () => { armJsonIdle(); },
          });
        } finally {
          clearTimeout(watchdog2);
          clearTimeout(jsonIdleWatchdog);
          clearInterval(findingsHeartbeat);
        }
        const findings = parseFindingsFromText(String(jm?.responseText ?? ""), lineCount);
        // v1.7.1：模型常把问题标到空行/注释行，落高亮前先吸到最近的真代码行
        snapIssuesToCodeLines(findings.issues, code);
        // v1.13.1：按审查记忆过滤「已标误报/已修」的问题（指纹 = 文件+标题+该行代码）
        const memHit = applyReviewMemory(loadMemory(REVIEW_MEMORY_FILE), findings.issues, { file, code });
        findings.issues = memHit.issues;
        const seconds = +((Date.now() - t0) / 1000).toFixed(1);
        send({ type: "findings", summary: findings.summary, issues: findings.issues, parsed: findings.parsed, lineCount, memorySkipped: memHit.skipped.length, memorySkippedActions: memHit.skipped.slice(0, 20).map((x) => x.action) });
        send({ type: "done", seconds, model: path.basename(pick.file) });
        // v1.7.1：done 之后立刻结束 SSE（浏览器读到流结束就恢复按钮），
        // 别让 ctx.dispose() 的耗时把界面卡在「审查中」，否则这时点「一键纠正」会被当成「停止」。
        try { if (!res.writableEnded) res.end(); } catch {}
        log("代码审查(流式) " + (file || "未命名") + " 上下文 " + size + " 问题 " + findings.issues.length + " " + seconds + "s" + (pick.switched ? "（切换模型）" : ""));
      } finally {
        if (ctx) await ctx.dispose().catch(() => {});
        ctx = null;
      }
    } catch (e) {
      if (clientGone) {
        log("代码审查(流式) " + (file || "未命名") + " 已停止（客户端断开）");
        return;
      }
      const status = e?.status || 500;
      if (!send) {
        return sendJson(res, status, { error: { message: String(e?.message ?? e) } });
      }
      send({ type: "error", message: String(e?.message ?? e) });
      log("代码审查(流式) 失败 " + (file || "未命名") + ": " + String(e?.message ?? e));
    } finally {
      res.off("close", onClientClose);
      try { if (!res.writableEnded) res.end(); } catch {}
    }
  });
}

// ---------------------------------------------------------------- 多文件 / 整工作区一起审查（v1.10.0）
/**
 * 契约：server/docs/feature-review-multi-2026-11-19/contract.md §2.2 / §2.3
 *  - plan：读文件 + 算计划（不需要模型），前端先预览「审哪些 / 跳过哪些 / 为什么」
 *  - multi：SSE，逐文件两阶段（思路流式 → 同一个 session 要 JSON）→ 可选跨文件总览 → done
 *  - 与其余五项共用 codeJobLocked 同一把锁：/api/load 的 409 依赖 codeJob.busy，禁止另开锁变量
 */
/** 单文件审查超时（契约 §2.3）：Math.max(60000, Math.min(CODE_JOB_TIMEOUT_MS, 240000)) */
const MULTI_FILE_TIMEOUT_MS = Math.max(60000, Math.min(CODE_JOB_TIMEOUT_MS, 240000));
/** 每个文件的「审查思路」生成上限（与单文件默认 1200 一致；第二阶段 JSON 固定 700） */
const MULTI_THINK_MAX_TOKENS = 1200;

/** 读一批 code/ 下的文件：失败不抛，转成 { content:"", error } 交给 buildMultiPlan 判 unreadable（契约 §2.2） */
async function readMultiEntries(paths) {
  const out = [];
  for (const p of paths) {
    try {
      const r = await wsRead(p);
      out.push({ path: p, content: String(r?.content ?? "") });
    } catch (e) {
      out.push({ path: p, content: "", error: String(e?.message ?? e) });
    }
  }
  return out;
}

/** 两条接口共用的 files 校验：归一 → 空 400 → 超过 40 个 400 → 不在 code/ 400（全部在开 SSE 之前） */
function checkMultiFiles(body) {
  const norm = normalizeMultiPaths(body?.files);
  if (!norm.paths.length) return { error: { status: 400, message: "缺少 files（只能审查 code/ 下的文件）" } };
  if (norm.paths.length > MULTI_MAX_INPUT_FILES) {
    return { error: { status: 400, message: "一次最多提交 " + MULTI_MAX_INPUT_FILES + " 个文件" } };
  }
  for (const p of norm.paths) {
    if (!isUnderCodeDir(p)) return { error: { status: 400, message: "只能审查 code/ 下的文件：" + p } };
  }
  return { error: null, norm };
}

/** 计划 + 归一阶段丢弃的非法/重复路径（plan.dropped 供前端提示） */
function multiPlanOut(entries, dropped) {
  const plan = buildMultiPlan(entries);
  plan.dropped = Array.isArray(dropped) ? dropped : [];
  return plan;
}

/** POST /api/code/review/multi/plan —— 只算计划，不需要模型（令牌必需） */
async function handleCodeReviewMultiPlan(req, res) {
  if (req.headers["x-local-token"] !== LOCAL_TOKEN) {
    return sendJson(res, 403, { error: { message: "缺少或错误的本地令牌（x-local-token）" } });
  }
  let body;
  try {
    body = await readBody(req);
  } catch (e) {
    return sendJson(res, e?.code === "BODY_TOO_LARGE" ? 413 : 400, { error: { message: e?.message ?? "JSON 解析失败" } });
  }
  const checked = checkMultiFiles(body);
  if (checked.error) return sendJson(res, checked.error.status, { error: { message: checked.error.message } });
  try {
    const entries = await readMultiEntries(checked.norm.paths);
    const plan = multiPlanOut(entries, checked.norm.dropped);
    log("代码审查(多文件) 计划 " + plan.totals.input + " 个 → 可审 " + plan.totals.reviewable + " 跳过 " + plan.totals.skipped);
    return sendJson(res, 200, { ok: true, plan });
  } catch (err) {
    return sendJson(res, 500, { error: { message: String(err?.message ?? err) } });
  }
}

/** POST /api/code/review/multi —— 多文件 SSE（令牌必需）：逐文件两阶段 + 可选跨文件总览 */
async function handleCodeReviewMultiStream(req, res) {
  if (req.headers["x-local-token"] !== LOCAL_TOKEN) {
    return sendJson(res, 403, { error: { message: "缺少或错误的本地令牌（x-local-token）" } });
  }
  let body;
  try {
    body = await readBody(req);
  } catch (e) {
    return sendJson(res, e?.code === "BODY_TOO_LARGE" ? 413 : 400, { error: { message: e?.message ?? "JSON 解析失败" } });
  }
  // 契约 §2.3：令牌 → body → files（空 / >40 / 不在 code/）→ 读文件 + 计划，全部在开 SSE 之前返回 JSON
  const checked = checkMultiFiles(body);
  if (checked.error) return sendJson(res, checked.error.status, { error: { message: checked.error.message } });
  let entries = [];
  let plan = null;
  try {
    entries = await readMultiEntries(checked.norm.paths);
    plan = multiPlanOut(entries, checked.norm.dropped);
  } catch (e) {
    return sendJson(res, 500, { error: { message: String(e?.message ?? e) } });
  }
  if (!plan.reviewable.length) {
    return sendJson(res, 400, { error: { message: "没有可审查的文件（空 / 过大 / 超限）：见 plan" }, plan });
  }
  const byPath = new Map(plan.files.filter((f) => f.ok).map((f) => [f.path, f]));
  const contentByPath = new Map(entries.map((x) => [x.path, String(x.content ?? "")]));
  const intent = String(body?.intent ?? "").trim().slice(0, 500);
  const includeCross = body?.includeCross !== false;
  const total = plan.reviewable.length;

  // 客户端断开（点「停止」/关面板）→ 掐掉当前生成，后续不再跑（同 v1.7.1 单文件审查）
  let clientGone = false;
  let ac = null;
  const onClientClose = () => {
    if (clientGone) return;
    clientGone = true;
    try { if (ac) ac.abort(codeJobError(499, "客户端已断开（已停止）")); } catch {}
  };
  res.on("close", onClientClose);

  return codeJobLocked(async () => {
    const t0 = Date.now();
    let send = null;
    try {
      const pick = await pickCodeJobModel(body?.model);
      const { ctx, size } = await openReviewContext();
      try {
        if (clientGone) {
          log("代码审查(多文件) 客户端已断开，跳过生成");
          return;
        }
        send = sseOpen(res);
        send({ type: "meta", model: path.basename(pick.file), modelFile: pick.file, contextSize: size, switchedModel: pick.switched, startedAt: t0, total });
        send({ type: "plan", ...plan });

        // done.stats 按「每个可审文件一条」记：失败的文件以 issues: [] 占位，保证 stats.files === done.files
        const statsFiles = plan.reviewable.map((p) => ({ path: p, issues: [] }));
        const goodFiles = [];
        for (let i = 0; i < plan.reviewable.length; i += 1) {
          if (clientGone) throw codeJobError(499, "客户端已断开（已停止）");
          const index = i + 1;
          const filePath = plan.reviewable[i];
          const info = byPath.get(filePath) || { path: filePath, name: path.basename(filePath), lang: "text", chars: 0, lines: 1 };
          const content = contentByPath.get(filePath) ?? "";
          const lineCount = Math.max(1, Number(info.lines) || 1);
          const fileT0 = Date.now();
          send({ type: "file-start", index, total, path: filePath, name: info.name, lang: info.lang, chars: info.chars, lines: lineCount });
          let seq = null;
          try {
            // 每个文件一个独立 sequence，用完必须 dispose（8 个文件的 KV 不能叠着占 8K 小上下文）
            seq = ctx.getSequence();
            const session = new LlamaChatSession({
              contextSequence: seq,
              chatWrapper: state.wrapperNoThink ?? "auto",
              systemPrompt: CODE_REVIEW_THINK_SYSTEM,
            });
            // 第一阶段：只流式输出「审查思路」（小模型一次要两样经常给不出合法 JSON）
            let thinkText = "";
            ac = new AbortController();
            const watchdog = setTimeout(
              () => ac.abort(codeJobError(504, "第 " + index + " 个文件审查超时（" + Math.round(MULTI_FILE_TIMEOUT_MS / 1000) + "s 没有跑完）：换个模型或先单独审查它")),
              MULTI_FILE_TIMEOUT_MS,
            );
            // v1.13.3：多文件也用同一套进度解析（带 path/index），让整工作区审查能驱动追踪框/文件卡进度
            const track = createProgressParser({
              lineCount,
              path: filePath,
              emit: (q) => send({ type: "progress", phase: "read", path: filePath, index, total, line: q.line, endLine: q.endLine, note: q.note, lineCount }),
            });
            let meta;
            try {
              meta = await session.promptWithMeta(
                multiReviewPrompt({ index, total, file: filePath, lang: info.lang, intent, lineCount, code: content }),
                {
                  maxTokens: MULTI_THINK_MAX_TOKENS,
                  temperature: 0.2,
                  signal: ac.signal,
                  onResponseChunk: (c) => {
                    if (c && c.text) {
                      thinkText += c.text;
                      send({ type: "delta", index, path: filePath, text: c.text });
                      track.feed(c.text);
                    }
                  },
                },
              );
              track.finish();
            } finally {
              clearTimeout(watchdog);
            }
            const thinking = String(meta?.responseText ?? "") || thinkText;
            if (clientGone) throw codeJobError(499, "客户端已断开（已停止）");
            // 第二阶段：同一个 session 里只要 JSON（沿用单文件审查那段写法）
            const jsonPrompt = [
              "【代码行数】" + lineCount,
              "把上面这次审查整理成一个 JSON 对象，只输出 JSON，不要解释：",
              CODE_REVIEW_JSON_SYSTEM.split("\n").slice(2).join("\n"),
              "",
              "审查思路原文（供你归纳，不要复述）：",
              String(thinking).slice(-2000),
            ].join("\n");
            ac = new AbortController();
            const watchdog2 = setTimeout(
              () => ac.abort(codeJobError(504, "第 " + index + " 个文件审查结论整理超时")),
              Math.min(120000, CODE_JOB_TIMEOUT_MS),
            );
            let jm;
            try {
              jm = await session.promptWithMeta(jsonPrompt, { maxTokens: 700, temperature: 0.1, signal: ac.signal });
            } finally {
              clearTimeout(watchdog2);
            }
            const findings = parseFindingsFromText(String(jm?.responseText ?? ""), lineCount);
            // 行号吸到真代码行 + 带上该行原文（多文件时前端没有代码，靠服务端带回来）
            const issues0 = issueLineTexts(snapIssuesToCodeLines(findings.issues, content), content);
            // v1.13.1：多文件也用同一条审查记忆（文件 = 该文件的 basename）
            const memHitMulti = applyReviewMemory(loadMemory(REVIEW_MEMORY_FILE), issues0, { file: info.name, code: content });
            const issues = memHitMulti.issues;
            const seconds = +((Date.now() - fileT0) / 1000).toFixed(1);
            send({ type: "file-findings", index, total, path: filePath, name: info.name, summary: findings.summary, issues, parsed: findings.parsed, lineCount, seconds });
            const result = { path: filePath, name: info.name, lang: info.lang, lines: lineCount, summary: findings.summary, issues, parsed: findings.parsed, seconds };
            goodFiles.push(result);
            statsFiles[i].issues = issues;
          } catch (e) {
            if (clientGone) throw e;
            // 单个文件失败不杀全局：发 file-error 后继续下一个文件（跨文件阶段跳过它）
            send({ type: "file-error", index, path: filePath, message: String(e?.message ?? e) });
            log("代码审查(多文件) 第 " + index + " 个文件失败 " + filePath + "：" + String(e?.message ?? e).slice(0, 160));
          } finally {
            // 必须释放：多文件共用一个 context，不 dispose 会把 KV 吃光
            if (seq) await seq.dispose().catch(() => {});
          }
        }
        if (clientGone) throw codeJobError(499, "客户端已断开（已停止）");

        // 跨文件总览：>=2 个文件且没关掉时跑；否则明确 skipped
        if (plan.reviewable.length < 2 || !includeCross || goodFiles.length < 2) {
          send({ type: "cross", summary: "", findings: [], parsed: false, skipped: true });
        } else {
          send({ type: "cross-start" });
          let crossSeq = null;
          try {
            // 跨文件阶段只发摘要与问题标题、不发代码正文（multiCrossPrompt 负责）
            crossSeq = ctx.getSequence();
            const session = new LlamaChatSession({
              contextSequence: crossSeq,
              chatWrapper: state.wrapperNoThink ?? "auto",
              systemPrompt: MULTI_CROSS_SYSTEM,
            });
            const crossPrompt = multiCrossPrompt({
              intent,
              files: goodFiles.map((f) => ({
                path: f.path,
                name: f.name,
                lines: f.lines,
                issues: (f.issues || []).map((it) => ({ line: it.line, severity: it.severity, title: it.title })),
              })),
            });
            ac = new AbortController();
            const watchdog = setTimeout(() => ac.abort(codeJobError(504, "跨文件总览超时")), Math.min(120000, CODE_JOB_TIMEOUT_MS));
            let meta;
            try {
              meta = await session.promptWithMeta(crossPrompt, { maxTokens: 700, temperature: 0.1, signal: ac.signal });
            } finally {
              clearTimeout(watchdog);
            }
            const obj = extractJsonObject(String(meta?.responseText ?? ""));
            // 路径只认本次送审的；再按各文件真实行数 clamp 一遍（契约 §2.3）
            const norm = normalizeCrossFindings(obj?.findings, plan.reviewable);
            const lineOf = new Map(goodFiles.map((f) => [f.path, f.lines]));
            const findings = norm.findings.map((f) => {
              const maxLine = Math.max(1, Number(lineOf.get(f.file)) || 1);
              const line = Math.min(Math.max(1, f.line), maxLine);
              return { ...f, line, endLine: Math.min(Math.max(line, f.endLine), maxLine) };
            });
            const summary = obj && typeof obj.summary === "string" ? obj.summary.slice(0, 500) : "";
            send({ type: "cross", summary, findings, parsed: Boolean(obj) });
            log("代码审查(多文件) 跨文件总览 问题 " + findings.length + " 个（丢弃 " + norm.dropped + "）");
          } catch (e) {
            if (clientGone) throw e;
            // 跨文件总览失败不影响前面的逐文件结果（契约 §2.3）
            send({ type: "cross", summary: "", findings: [], parsed: false, error: String(e?.message ?? e) });
            log("代码审查(多文件) 跨文件总览失败：" + String(e?.message ?? e).slice(0, 160));
          } finally {
            if (crossSeq) await crossSeq.dispose().catch(() => {});
          }
        }

        const stats = aggregateMultiReview(statsFiles);
        const seconds = +((Date.now() - t0) / 1000).toFixed(1);
        send({ type: "done", seconds, model: path.basename(pick.file), files: plan.reviewable.length, issues: stats.issues, skipped: plan.skipped.length, stats });
        // done 之后立刻结束 SSE（同 v1.7.1：别让 ctx.dispose() 把界面卡在「审查中」）
        try { if (!res.writableEnded) res.end(); } catch {}
        log("代码审查(多文件) " + plan.reviewable.length + " 个文件 问题 " + stats.issues + " 跳过 " + plan.skipped.length + " 上下文 " + size + " " + seconds + "s" + (pick.switched ? "（切换模型）" : ""));
      } finally {
        await ctx.dispose().catch(() => {});
      }
    } catch (e) {
      if (clientGone) {
        log("代码审查(多文件) 已停止（客户端断开）");
        return;
      }
      const status = e?.status || 500;
      if (!send) return sendJson(res, status, { error: { message: String(e?.message ?? e) } });
      send({ type: "error", message: String(e?.message ?? e) });
      log("代码审查(多文件) 失败：" + String(e?.message ?? e));
    } finally {
      res.off("close", onClientClose);
      try { if (!res.writableEnded) res.end(); } catch {}
    }
  });
}

/** POST /api/code/fix —— 流式修正（SSE），返回修正后的完整代码 + 改动行区间 */
async function handleCodeFix(req, res) {
  if (req.headers["x-local-token"] !== LOCAL_TOKEN) {
    return sendJson(res, 403, { error: { message: "缺少或错误的本地令牌（x-local-token）" } });
  }
  let body;
  try {
    body = await readBody(req);
  } catch (e) {
    return sendJson(res, e?.code === "BODY_TOO_LARGE" ? 413 : 400, { error: { message: e?.message ?? "JSON 解析失败" } });
  }
  const code = typeof body?.code === "string" ? body.code : "";
  if (!code.trim()) return sendJson(res, 400, { error: { message: "缺少 code" } });
  if (code.length > CODE_REVIEW_MAX_CHARS) {
    return sendJson(res, 413, { error: { message: "代码太长（上限 " + CODE_REVIEW_MAX_CHARS + " 字符）" } });
  }
  const lang = String(body?.lang ?? "").trim().slice(0, 40);
  const file = String(body?.file ?? "").trim().slice(0, 120);
  const intent = String(body?.intent ?? "").trim().slice(0, 500);
  const scope = String(body?.scope ?? "all") === "single" ? "single" : "all";
  const issues = Array.isArray(body?.issues) ? body.issues.slice(0, 40).map((it) => ({
    line: Math.max(1, Math.round(Number(it?.line) || 1)),
    endLine: Math.max(1, Math.round(Number(it?.endLine) || Number(it?.line) || 1)),
    severity: String(it?.severity ?? "warn").slice(0, 12),
    title: String(it?.title ?? "").slice(0, 200),
    detail: String(it?.detail ?? "").slice(0, 600),
    fix: String(it?.fix ?? "").slice(0, 600),
  })) : [];
  const rawMax = Number(body?.max_tokens);
  const maxTokens = Math.max(256, Math.min(3000, Number.isFinite(rawMax) && rawMax > 0 ? Math.round(rawMax) : 1800));

  // v1.7.1：客户端断开（点「停止」/关面板）就把生成掐掉，别再把整段跑完白烧 CPU
  let clientGone = false;
  let ac = null;
  const onClientClose = () => {
    if (clientGone) return;
    clientGone = true;
    try { if (ac) ac.abort(codeJobError(499, "客户端已断开（已停止）")); } catch {}
  };
  res.on("close", onClientClose);

  return codeJobLocked(async () => {
    const t0 = Date.now();
    let send = null;
    try {
      const pick = await pickCodeJobModel(body?.model);
      const { ctx, size } = await openReviewContext();
      try {
        if (clientGone) {
          log("代码修正 " + (file || "未命名") + " 客户端已断开，跳过生成");
          return;
        }
        send = sseOpen(res);
        send({ type: "meta", model: path.basename(pick.file), modelFile: pick.file, contextSize: size, switchedModel: pick.switched, startedAt: t0, scope, issues: issues.length });
        const session = new LlamaChatSession({
          contextSequence: ctx.getSequence(),
          chatWrapper: state.wrapperNoThink ?? "auto",
          systemPrompt: CODE_FIX_SYSTEM,
        });
        const issueText = issues.length
          ? issues.map((it, idx) => (idx + 1) + ". 行 " + it.line + (it.endLine > it.line ? "-" + it.endLine : "") + " [" + it.severity + "] " + it.title + "：" + it.detail + (it.fix ? " → 建议：" + it.fix : "")).join("\n")
          : "（无，请自行检查并修正明显问题）";
        const prompt = [
          "【用户意图】" + (intent || "（未提供，按代码本身判断）"),
          "【文件】" + (file || "未命名") + "　【语言】" + (lang || "未知"),
          "【修正范围】" + (scope === "single" ? "只修下面这一条" : "修下面全部问题"),
          "【问题清单】",
          issueText,
          "",
          "原始代码：",
          FENCE + lang,
          code,
          FENCE,
        ].join("\n");
        let streamed = "";
        ac = new AbortController();
        const watchdog = setTimeout(() => ac.abort(codeJobError(504, "修正超时（" + Math.round(CODE_JOB_TIMEOUT_MS / 1000) + "s 没有跑完）")), CODE_JOB_TIMEOUT_MS);
        let meta;
        try {
          meta = await session.promptWithMeta(prompt, {
            maxTokens,
            temperature: 0.15,
            signal: ac.signal,
            onResponseChunk: (c) => {
              if (c && c.text) {
                streamed += c.text;
                send({ type: "delta", text: c.text });
              }
            },
          });
        } finally {
          clearTimeout(watchdog);
        }
        const full = String(meta?.responseText ?? "") || streamed;
        const fixedRaw = extractFencedCode(full);
        const fixed = (fixedRaw || full).replace(/\r\n/g, "\n").replace(/\s+$/, "");
        const diff = diffLineRanges(code, fixed);
        const seconds = +((Date.now() - t0) / 1000).toFixed(1);
        send({ type: "result", code: fixed, changes: diff.changes, added: diff.added, removed: diff.removed, lineCount: diff.lineCount, coarse: Boolean(diff.coarse) });
        send({ type: "done", seconds, model: path.basename(pick.file) });
        // v1.7.1：done 之后立刻结束 SSE，别等 ctx.dispose()（原因同 review/stream）
        try { if (!res.writableEnded) res.end(); } catch {}
        log("代码修正 " + (file || "未命名") + " 范围 " + scope + " 改 " + diff.added + " 行/删 " + diff.removed + " 行 " + seconds + "s" + (pick.switched ? "（切换模型）" : ""));
      } finally {
        await ctx.dispose().catch(() => {});
      }
    } catch (e) {
      if (clientGone) {
        log("代码修正 " + (file || "未命名") + " 已停止（客户端断开）");
        return;
      }
      const status = e?.status || 500;
      if (!send) return sendJson(res, status, { error: { message: String(e?.message ?? e) } });
      send({ type: "error", message: String(e?.message ?? e) });
      log("代码修正 失败 " + (file || "未命名") + ": " + String(e?.message ?? e));
    } finally {
      res.off("close", onClientClose);
      try { if (!res.writableEnded) res.end(); } catch {}
    }
  });
}



// ---------------------------------------------------------------- 二次验证三件套（v1.8.0：质询 / 他人复审 / 云端复审）
/**
 * 为什么要有这三条（CONTRACT.md §1，用户拍板）：
 * 单模型自审有盲区（Web 版 DeepSeek 的说法：「AI 发现不了自己的问题」；实测 9B 会把问题标到空行、也说「没问题」）。
 * 本轮补「二次验证」三件套：
 *  1) 质询     —— 把「代码 + 原审查结论 + 用户的质疑」喂回模型，让它反驳或自证；多轮靠前端回传 history（后端 stateless）。
 *  2) 他人复审 —— 换一个模型从零再审一遍，两栏并列 + 机器判定「一致 / 仅一方提出 / 互相矛盾」。
 *  3) 云端复审 —— 把**脱敏后**的代码发到 OpenAI 兼容的外部服务，每次都必须确认目标域名。
 *
 * 三条全部走 codeJobLocked（同一把串行锁）：审查/纠正/质询/复审/云端任一进行中，
 * POST /api/load 必须仍然 409（/api/load 里 codeJob.busy 的既有守卫，语义一行都不用改）——
 * 否则切模型会把正在用的权重卸掉，原生层直接卡死（v1.7.0 实测）。
 */

/** 质询的 system 提示词（契约 §1.1）：结论三选一 + 依据 + 最小验证步骤；承认错误不狡辩 */
const CODE_CHALLENGE_SYSTEM = [
  "你是代码审查的复核者。用户会给出【原审查结论】【前几轮质询】和代码，最后提出一条新的质疑。",
  "请针对质疑给出结论：先写「成立 / 不成立 / 需验证」，再写依据（引用具体代码行或片段），最后写最小验证步骤。",
  "如果你上一轮的说法被指出是错的，直接承认并改正，不要狡辩、不要绕圈子。",
  "用中文，只输出质询回答本身：不要输出 JSON，不要输出代码块，全文不超过 400 字。",
].join("\n");

/** 他人复审（独立复核员）的 system 提示词（契约 §1.2）：不给原审查意见，从零审，避免被带偏 */
const CODE_CROSS_SYSTEM = [
  "你是独立复核员。原审查意见不会给你（避免被带偏），你要从零审查用户给出的这段代码。",
  "这一轮只输出「审查思路」：每行以 - 开头，写清「行号 + 判断依据 + 可能后果」；",
  "行号必须逐行数准，只能指向真正包含代码的行（有语句/表达式），不要指向空行、注释行或文件末尾的空行。",
  "别客气、别写「整体看起来不错」这类客套结论；不要复述整段代码，不要输出 JSON，不要输出代码块。",
].join("\n");

/** 同一个模型做「他人复审」时的对抗式提示（契约 §1.2：只有一个模型时 temperature 0.45 + sameModel=true） */
const CODE_CROSS_SAME_MODEL_NOTE =
  "注意：这一轮复核由同一个模型完成。请刻意去找你上一轮可能漏掉的问题，换个角度怀疑同一段代码，不要重复上一轮的结论。";

/** 云端复审的 system 提示词：先给审查思路，最后给一个 json 围栏块（这样 parseFindingsFromText 能解析出 issues） */
const CODE_CLOUD_SYSTEM = [
  "你是严格的代码审查员。用户会给出【用户意图】【文件】【语言】【代码行数】和一段代码。",
  "这段代码在发出前已经脱敏：<API_KEY>/<REDACTED>/<EMAIL>/<PATH>/<IP>/<HEX> 都是占位符，按占位符理解，不要当成真实值。",
  "先输出「审查思路」纯文本：每条以 - 开头，写清「行号 + 判断依据 + 可能后果」；行号必须落在给定代码的行数范围内。",
  "最后再单独输出一个以三个反引号开头、语言标记为 json 的围栏块，块里只放一个 JSON 对象（不要再夹解释）。",
  "JSON 对象格式固定为：",
  '{"summary":"一句话结论","issues":[{"line":12,"endLine":12,"severity":"error","title":"短标题","detail":"为什么是问题","fix":"具体怎么改"}]}',
  "severity 只能是 error / warn / info；没有问题就是 issues: []。不要复述整段代码，不要输出多个代码块。",
].join("\n");

// ---------- 云端复审配置（契约 §1.3.1）：落 <程序目录>\data\cloud-review.json ----------
/**
 * 为什么不写 config.ini：dev 目录没有 config.ini（updateConfigFile 会跳过），
 * 而 dist\data\ 被 make-zip.ps1 整体排除（robocopy /XD data），云端配置不可能进交付包。
 * 注意 HERE = server\，上一级就是程序目录（开发态 = 仓库根）。
 */
const CLOUD_CONFIG_FILE = path.join(HERE, "..", "data", "cloud-review.json");
const CLOUD_CONFIG_REL = "data\\cloud-review.json";
const CLOUD_CONFIG_DEFAULT = { enabled: false, baseURL: "", model: "", apiKey: "" };
/** 云端请求超时：CLOUD_JOB_TIMEOUT_MS 默认 60000，夹在 5000..180000（契约 §1.3.4） */
const CLOUD_JOB_TIMEOUT_MS = Math.max(5000, Math.min(180000, Number(process.env.CLOUD_JOB_TIMEOUT_MS) || 60000));

/** baseURL → host（空 / 非法 → ""）；只用于弹窗确认与日志，不含任何鉴权信息 */
function cloudHost(baseURL) {
  try {
    const u = new URL(String(baseURL ?? "").trim());
    return u.host;
  } catch {
    return "";
  }
}

/** 只回遮罩：前 3 + *** + 后 4；≤8 字符全遮（契约 §1.3.2）。明文 apiKey 一个字符都不出接口 */
function maskApiKey(key) {
  const s = String(key ?? "");
  if (!s) return "";
  if (s.length <= 8) return "***";
  return s.slice(0, 3) + "***" + s.slice(-4);
}

/** ready = 启用 && baseURL && model && apiKey（契约 §1.3.2） */
function cloudReady(cfg) {
  return Boolean(cfg && cfg.enabled && cfg.baseURL && cfg.model && cfg.apiKey);
}

/** 读云端配置：文件不存在 / 坏 JSON → 全默认，**不抛错**（契约 §1.3.1） */
async function cloudConfigRead() {
  const cfg = { ...CLOUD_CONFIG_DEFAULT, updatedAt: 0 };
  try {
    const j = JSON.parse(await readFile(CLOUD_CONFIG_FILE, "utf8"));
    if (j && typeof j === "object") {
      cfg.enabled = Boolean(j.enabled);
      cfg.baseURL = typeof j.baseURL === "string" ? j.baseURL : "";
      cfg.model = typeof j.model === "string" ? j.model : "";
      cfg.apiKey = typeof j.apiKey === "string" ? j.apiKey : "";
      cfg.updatedAt = Number(j.updatedAt) || 0;
    }
  } catch (e) {
    if (e?.code !== "ENOENT") log("云端复审配置读取失败（按未配置处理）：" + String(e?.message ?? e).slice(0, 120));
  }
  return cfg;
}

/** 写云端配置：data\ 不存在就 mkdir -p；写失败由调用方转 500 */
async function cloudConfigWrite(cfg) {
  await mkdir(path.dirname(CLOUD_CONFIG_FILE), { recursive: true });
  const body = {
    enabled: Boolean(cfg.enabled),
    baseURL: String(cfg.baseURL ?? ""),
    model: String(cfg.model ?? ""),
    apiKey: String(cfg.apiKey ?? ""),
    updatedAt: Date.now(),
  };
  await writeFile(CLOUD_CONFIG_FILE, JSON.stringify(body, null, 2), "utf8");
  return body;
}

/** GET /api/cloud/config 的响应形状（契约 §1.3.2）：永远不含明文 key */
function cloudView(cfg) {
  const host = cloudHost(cfg.baseURL);
  return {
    ok: true,
    enabled: Boolean(cfg.enabled),
    baseURL: String(cfg.baseURL ?? ""),
    model: String(cfg.model ?? ""),
    hasKey: Boolean(cfg.apiKey),
    keyMasked: maskApiKey(cfg.apiKey),
    host,
    ready: cloudReady(cfg),
    file: CLOUD_CONFIG_REL,
  };
}

/** 云端接口的错误体：顶层 code/message（契约 §1.3.3/§1.3.4 的形状）+ 老风格 error.message */
function cloudFail(res, status, code, message) {
  return sendJson(res, status, { ok: false, code, message, error: { code, message } });
}

/**
 * 校验并归一 baseURL（契约 §1.3.3）：
 * 能被 new URL 解析 + 协议 http/https；http 只允许本机回环（127.0.0.1 / localhost / ::1）；
 * 末尾的 / 去掉；长度 ≤ 500。
 */
function normalizeCloudBaseURL(raw) {
  const s = String(raw ?? "").trim();
  if (!s) return { ok: true, value: "" };
  if (s.length > 500) return { ok: false, code: "BAD_URL", message: "baseURL 太长（上限 500 字符）" };
  let u;
  try {
    u = new URL(s);
  } catch {
    return { ok: false, code: "BAD_URL", message: "baseURL 不是合法 URL（例：https://api.openai.com/v1）" };
  }
  const proto = u.protocol.toLowerCase();
  if (proto !== "http:" && proto !== "https:") {
    return { ok: false, code: "BAD_URL", message: "baseURL 只支持 http / https" };
  }
  if (proto === "http:") {
    const h = u.hostname.toLowerCase();
    if (h !== "127.0.0.1" && h !== "localhost" && h !== "::1" && h !== "[::1]") {
      return { ok: false, code: "INSECURE_URL", message: "云端复审只允许 https（本机回环可用 http）" };
    }
  }
  return { ok: true, value: s.replace(/\/+$/, "") };
}

/**
 * 云端脱敏（契约 §1.3.5，纯函数）：按固定顺序替换，返回替换后的文本与各类计数。
 * 顺序：apiKey（sk-… 整体 → key=value 形式）→ email → Windows 绝对路径 → IPv4 → 长 hex。
 * total = 各类计数之和（同一处被前面的规则命中后，后面的规则自然不再计数）。
 */
function sanitizeCodeForCloud(text) {
  const counts = { apiKey: 0, email: 0, ip: 0, path: 0, hex: 0 };
  let out = String(text ?? "");
  const rep = (re, repl, key) => {
    out = out.replace(re, (...args) => {
      counts[key] += 1;
      return typeof repl === "function" ? repl(...args) : repl;
    });
  };
  // 1) apiKey：先替换「长的」（整段 sk- 开头），再替换 key=value 形式
  rep(/(sk-[A-Za-z0-9_\-]{8,})/g, "<API_KEY>", "apiKey");
  rep(/((?:api[_-]?key|token|secret|password|passwd|pwd)\s*[:=]\s*)(["']?)([^\s"',;]{6,})/gi, (_m, p1, p2) => p1 + p2 + "<REDACTED>", "apiKey");
  // 2) email
  rep(/[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}/g, "<EMAIL>", "email");
  // 3) Windows 绝对路径（含 C:\Users\某人）
  rep(/[A-Za-z]:\\[^\s'"<>|]*/g, "<PATH>", "path");
  // 4) IPv4
  rep(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, "<IP>", "ip");
  // 5) 长 hex（32 位以上：hash / token / guid 无横线形态）
  rep(/\b[A-Fa-f0-9]{32,}\b/g, "<HEX>", "hex");
  const total = counts.apiKey + counts.email + counts.ip + counts.path + counts.hex;
  return { text: out, counts, total };
}

/**
 * 把前端传来的问题列表洗成统一形状（质询对照 / 复审比对共用）：
 * 行号 clamp 到 1..maxLine、severity 归一、字符串截断。
 */
function normalizeReviewIssues(list, maxLine) {
  const max = Math.max(1, Math.round(Number(maxLine) || 1));
  const out = [];
  for (const it of Array.isArray(list) ? list.slice(0, 60) : []) {
    if (!it || typeof it !== "object") continue;
    const line = Math.min(Math.max(1, Math.round(Number(it.line) || 1)), max);
    const endRaw = Math.round(Number(it.endLine) || line);
    const sev = String(it.severity ?? "").toLowerCase();
    out.push({
      line,
      endLine: Math.min(Math.max(line, endRaw), max),
      severity: sev === "error" || sev === "warn" || sev === "info" ? sev : "warn",
      title: String(it.title ?? "").slice(0, 120) || "问题",
      detail: String(it.detail ?? "").slice(0, 800),
      fix: String(it.fix ?? "").slice(0, 800),
    });
  }
  return out;
}

/** 严重度排序权重（契约 §1.2 算法 1）：error=2 / warn=1 / info=0 */
const SEVERITY_RANK = { error: 2, warn: 1, info: 0 };

/** 两个问题区间的「行距」：区间有交集 → 0，否则为中间隔了几行 */
function findingDistance(a, b) {
  return Math.max(0, Math.max(a.line, b.line) - Math.min(a.endLine, b.endLine));
}

/**
 * 比对两次审查的结论（契约 §1.2 算法 1-7）：纯函数、可确定性复算。
 * 返回 { verdict, stats, agree, onlyPrimary, onlySecond, conflicts }。
 * 匹配口径：对每条 second 问题，在「未被占用、行距 ≤2 或区间有交集」的 primary 里取行距最小的，
 * 并列取 primary 行号小的；每条 primary 只用一次。
 * stats 自洽：matched = agree + conflicts；matched + onlySecond === second；matched + onlyPrimary === primary。
 */
function compareReviewFindings(primaryIssues, secondIssues, lineCount) {
  // 没给 lineCount 时用两侧最大行号兜底，保证 clamp 不会把行号压成 1
  let cap = Math.round(Number(lineCount) || 0);
  if (!(cap >= 1)) {
    cap = 1;
    const scan = (list) => {
      for (const it of Array.isArray(list) ? list : []) {
        cap = Math.max(cap, Math.round(Number(it?.line) || 1), Math.round(Number(it?.endLine) || 1));
      }
    };
    scan(primaryIssues);
    scan(secondIssues);
  }
  const P = normalizeReviewIssues(primaryIssues, cap);
  const S = normalizeReviewIssues(secondIssues, cap);
  const used = new Array(P.length).fill(false);
  const agree = [];
  const conflicts = [];
  const onlySecond = [];
  for (const s of S) {
    let best = -1;
    let bestDist = Infinity;
    for (let i = 0; i < P.length; i += 1) {
      if (used[i]) continue;
      const d = findingDistance(P[i], s);
      if (d > 2) continue;
      if (d < bestDist || (d === bestDist && best >= 0 && P[i].line < P[best].line)) {
        best = i;
        bestDist = d;
      }
    }
    if (best < 0) {
      onlySecond.push(s);
      continue;
    }
    used[best] = true;
    const p = P[best];
    // agree / conflicts 都是「一对」：除契约要求的 primary / second（conflicts 另有 reason）外顺手带上行号，
    // 前端和探针都能直接当列表项渲染（不改契约字段，只加冗余字段）
    if (SEVERITY_RANK[p.severity] === SEVERITY_RANK[s.severity]) agree.push({ line: p.line, primary: p, second: s });
    else conflicts.push({ line: p.line, primary: p, second: s, reason: "严重度不一致：" + p.severity + " vs " + s.severity });
  }
  const onlyPrimary = P.filter((_it, i) => !used[i]);
  const stats = {
    primary: P.length,
    second: S.length,
    matched: agree.length + conflicts.length,
    agree: agree.length,
    onlyPrimary: onlyPrimary.length,
    onlySecond: onlySecond.length,
    conflicts: conflicts.length,
  };
  const oneSideEmpty = (P.length === 0 && S.length > 0) || (P.length > 0 && S.length === 0);
  let verdict = "consistent";
  if (conflicts.length > 0 || oneSideEmpty) verdict = "contradicts";
  else if (onlyPrimary.length + onlySecond.length > 0) verdict = "differs";
  return { verdict, stats, agree, onlyPrimary, onlySecond, conflicts };
}

/**
 * 三方对照（v1.9.0，纯函数）：把「本地审查 / 他人复审 / 云端复审」三份问题列表聚成一张表。
 * 聚合口径与 compareReviewFindings 一致：行距 ≤2 或区间相交视为同一处问题（传递闭包，链式也归一行）。
 * 注意：**同一来源的多条问题不会因行距被合并**（否则一份审查自己报的两条会被吃掉）。
 * 返回 { verdict, stats, rows }：
 *  - judgment：all3（三方都有且严重度一致）/ pair2（两方一致）/ single（只有一方提出）/
 *              conflict3（三方都有但严重度不一致）/ conflict2（两方都有但严重度不一致）
 *  - stats 自洽：rows = all3 + two + one；two 含 pair2 + conflict2；bySource 各 ≤ 该来源条数。
 *  - verdict：contradicts（有矛盾）> differs（有一方独有的问题）> majority（两方一致、三方不全同）> consistent
 */
function compareThreeWayFindings(localIssues, crossIssues, cloudIssues, lineCount) {
  let cap = Math.round(Number(lineCount) || 0);
  if (!(cap >= 1)) {
    cap = 1;
    for (const list of [localIssues, crossIssues, cloudIssues]) {
      for (const it of Array.isArray(list) ? list : []) {
        cap = Math.max(cap, Math.round(Number(it?.line) || 1), Math.round(Number(it?.endLine) || 1));
      }
    }
  }
  const SRC = ["local", "cross", "cloud"];
  const per = {
    local: normalizeReviewIssues(localIssues, cap),
    cross: normalizeReviewIssues(crossIssues, cap),
    cloud: normalizeReviewIssues(cloudIssues, cap),
  };
  const nodes = [];
  for (const src of SRC) for (const it of per[src]) nodes.push({ src, it });
  const parent = nodes.map((_n, i) => i);
  const find = (x) => (parent[x] === x ? x : (parent[x] = find(parent[x])));
  const union = (a, b) => { const ra = find(a); const rb = find(b); if (ra !== rb) parent[rb] = ra; };
  for (let i = 0; i < nodes.length; i += 1) {
    for (let j = i + 1; j < nodes.length; j += 1) {
      if (nodes[i].src === nodes[j].src) continue;
      if (findingDistance(nodes[i].it, nodes[j].it) <= 2) union(i, j);
    }
  }
  const groups = new Map();
  nodes.forEach((n, i) => {
    const r = find(i);
    if (!groups.has(r)) groups.set(r, []);
    groups.get(r).push(n);
  });
  const rows = [];
  for (const arr of groups.values()) {
    const bySrc = {};
    for (const n of arr) if (!bySrc[n.src]) bySrc[n.src] = n.it;
    const present = SRC.filter((s) => bySrc[s]);
    const line = Math.min(...arr.map((n) => n.it.line));
    const endLine = Math.max(...arr.map((n) => n.it.endLine));
    const maxRank = Math.max(...arr.map((n) => SEVERITY_RANK[n.it.severity]));
    const severity = maxRank === 2 ? "error" : maxRank === 1 ? "warn" : "info";
    const ranks = present.map((s) => SEVERITY_RANK[bySrc[s].severity]);
    const sameSeverity = new Set(ranks).size === 1;
    let judgment;
    if (present.length === 3) judgment = sameSeverity ? "all3" : "conflict3";
    else if (present.length === 2) judgment = sameSeverity ? "pair2" : "conflict2";
    else judgment = "single";
    rows.push({ line, endLine, severity, present, local: bySrc.local || null, cross: bySrc.cross || null, cloud: bySrc.cloud || null, judgment });
  }
  rows.sort((a, b) => a.line - b.line || a.endLine - b.endLine);
  const count = (fn) => rows.filter(fn).length;
  const conflictCount = count((r) => r.judgment === "conflict2" || r.judgment === "conflict3");
  const one = count((r) => r.judgment === "single");
  const two = count((r) => r.judgment === "pair2" || r.judgment === "conflict2");
  const all3 = count((r) => r.judgment === "all3" || r.judgment === "conflict3");
  const stats = {
    rows: rows.length,
    all3,
    two,
    one,
    conflict: conflictCount,
    bySource: {
      local: count((r) => Boolean(r.local)),
      cross: count((r) => Boolean(r.cross)),
      cloud: count((r) => Boolean(r.cloud)),
    },
    pair: {
      lc: count((r) => Boolean(r.local) && Boolean(r.cross)),
      lu: count((r) => Boolean(r.local) && Boolean(r.cloud)),
      cu: count((r) => Boolean(r.cross) && Boolean(r.cloud)),
    },
    // judgments 是「按判定分桶」：all3（三方一致）与 conflict3（三方但严重度不一致）分开记，
    // 探针用 stats.all3 === judgments.all3 + judgments.conflict3 等恒等式复算。
    judgments: {
      all3: count((r) => r.judgment === "all3"),
      pair2: count((r) => r.judgment === "pair2"),
      single: one,
      conflict2: count((r) => r.judgment === "conflict2"),
      conflict3: count((r) => r.judgment === "conflict3"),
    },
  };
  let verdict = "consistent";
  if (!rows.length) verdict = "consistent";
  else if (conflictCount > 0) verdict = "contradicts";
  else if (one > 0) verdict = "differs";
  else if (two > 0) verdict = "majority";
  return { verdict, stats, rows };
}

/** 导出文件名里的文件名片段：只留安全字符，空则 unnamed */
function exportSlug(name) {
  const base = String(name ?? "").split(/[\\/]/).pop() || "";
  const s = base.replace(/\.[A-Za-z0-9]{1,8}$/, "").replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return (s || "unnamed").slice(0, 60);
}

/** 本地时间戳 YYYYMMDD-HHmm（导出文件名用；不依赖 UTC，跟用户看到的时间一致） */
function exportStamp(ms) {
  const d = new Date(Number.isFinite(Number(ms)) && Number(ms) > 0 ? Number(ms) : Date.now());
  const p = (n) => String(n).padStart(2, "0");
  return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + "-" + p(d.getHours()) + p(d.getMinutes());
}

/** 导出文本只做密钥级脱敏（导出的是结论，不是代码；别把 sk- 之类带进可分享文件） */
function redactExportText(text) {
  return String(text ?? "").replace(/(sk-[A-Za-z0-9_\-]{8,})/g, "<API_KEY>");
}

const EXPORT_VERDICT_LABEL = { consistent: "一致", differs: "仅一方提出", contradicts: "互相矛盾", majority: "两方一致" };
const EXPORT_JUDGMENT_LABEL = { all3: "三方一致", pair2: "两方一致", single: "仅一方提出", conflict3: "三方矛盾", conflict2: "两方矛盾" };

function mdIssueList(issues, note) {
  const list = Array.isArray(issues) ? issues : [];
  if (!list.length) return ["", note || "（没有发现问题）", ""];
  const out = [""];
  for (const it of list.slice(0, 60)) {
    const line = it.endLine > it.line ? it.line + "-" + it.endLine : String(it.line);
    out.push("- **行 " + line + "** \`" + it.severity + "\` " + String(it.title || "") + (it.detail ? " —— " + String(it.detail).replace(/\s*\n\s*/g, " ") : "") + (it.fix ? "（建议：" + String(it.fix).replace(/\s*\n\s*/g, " ") + "）" : ""));
  }
  out.push("");
  return out;
}

function mdMetaLines(meta, extra) {
  const m = meta && typeof meta === "object" ? meta : {};
  const when = new Date(Number(m.at) > 0 ? Number(m.at) : Date.now());
  const pad = (n) => String(n).padStart(2, "0");
  const stamp = when.getFullYear() + "-" + pad(when.getMonth() + 1) + "-" + pad(when.getDate()) + " " + pad(when.getHours()) + ":" + pad(when.getMinutes());
  const file = String(m.file || "未命名").slice(0, 120);
  const rows = [
    "> **产品**：QingYaoTP AILauncher v" + APP_VERSION + " · **导出时间**： " + stamp + "（本地）",
    "> **文件**：" + file + (Number(m.lineCount) > 0 ? "（" + Math.round(Number(m.lineCount)) + " 行）" : "") +
      (m.lang ? " · **语言**：" + String(m.lang).slice(0, 40) : "") +
      (m.intent ? " · **用户意图**：" + String(m.intent).slice(0, 200) : ""),
  ];
  const modelBits = [];
  if (m.model) modelBits.push("本地审查模型 " + String(m.model).slice(0, 120));
  if (m.crossModel) modelBits.push("第二审查员 " + String(m.crossModel).slice(0, 120));
  if (m.cloudHost) modelBits.push("云端上游 " + String(m.cloudHost).slice(0, 160) + (m.cloudModel ? " / " + String(m.cloudModel).slice(0, 120) : ""));
  if (modelBits.length) rows.push("> " + extra + modelBits.join(" · "));
  return rows;
}

/** 质询记录 .challenge.md（纯函数，导出/存会话共用） */
function buildChallengeMarkdown(payload) {
  const p = payload && typeof payload === "object" ? payload : {};
  const meta = p.meta && typeof p.meta === "object" ? p.meta : {};
  const primary = p.primary && typeof p.primary === "object" ? p.primary : { summary: "", issues: [] };
  const history = (Array.isArray(p.challenge?.history) ? p.challenge.history : []).slice(-20)
    .map((h) => ({ question: String(h?.question ?? "").slice(0, 2000), answer: String(h?.answer ?? "").slice(0, 8000) }))
    .filter((h) => h.question || h.answer);
  const lines = [];
  lines.push("# 质询记录 · " + String(meta.file || "未命名").split(/[\\/]/).pop());
  lines.push("");
  lines.push(...mdMetaLines(meta, "模型："));
  lines.push("");
  lines.push("## 原审查结论");
  lines.push("");
  const psum = String(primary.summary || "").trim();
  lines.push(psum || "（原审查没有给出摘要）");
  lines.push(...mdIssueList(primary.issues, "（原审查没有报告结构化问题）"));
  lines.push("## 质询记录（" + history.length + " 轮）");
  lines.push("");
  if (!history.length) {
    lines.push("（本轮还没有质询记录）");
    lines.push("");
  } else {
    history.forEach((h, i) => {
      lines.push("### 第 " + (i + 1) + " 轮");
      lines.push("");
      lines.push("**质疑**：" + h.question);
      lines.push("");
      lines.push("**回答**：" + h.answer);
      lines.push("");
    });
  }
  lines.push("## 说明");
  lines.push("");
  lines.push("- 质询是 stateless：每轮只回传最近 4 轮历史，服务端不保存质询会话。");
  lines.push("- 回答的「成立 / 不成立 / 需验证」是模型判断，最终以你的代码与运行结果为准。");
  lines.push("- 本文件由「审查面板 → 导出质询记录」生成，只含结论与问答，不含代码正文。");
  return redactExportText(lines.join("\n"));
}

/** 审查结论 .review.md（纯函数）：本地审查 / 他人复审两栏+判定 / 云端复审 / 三方对照 / 质询记录 */
function buildReviewMarkdown(payload) {
  const p = payload && typeof payload === "object" ? payload : {};
  const meta = p.meta && typeof p.meta === "object" ? p.meta : {};
  const primary = p.primary && typeof p.primary === "object" ? p.primary : { summary: "", issues: [] };
  const cross = p.cross && typeof p.cross === "object" ? p.cross : null;
  const cloud = p.cloud && typeof p.cloud === "object" ? p.cloud : null;
  const challenge = (Array.isArray(p.challenge?.history) ? p.challenge.history : []).slice(-20)
    .map((h) => ({ question: String(h?.question ?? "").slice(0, 2000), answer: String(h?.answer ?? "").slice(0, 8000) }))
    .filter((h) => h.question || h.answer);
  const cmp = p.compare3 && typeof p.compare3 === "object" ? p.compare3 : null;
  const lines = [];
  lines.push("# 审查结论 · " + String(meta.file || "未命名").split(/[\\/]/).pop());
  lines.push("");
  lines.push(...mdMetaLines(meta, "模型："));
  lines.push("");
  lines.push("## 一、本地审查");
  lines.push("");
  lines.push(String(primary.summary || "").trim() || "（本地审查没有给出摘要）");
  lines.push(...mdIssueList(primary.issues, "（本地审查没有发现问题）"));
  lines.push("## 二、他人复审");
  lines.push("");
  if (!cross) {
    lines.push("（没有运行他人复审）");
    lines.push("");
  } else {
    const st = cross.stats && typeof cross.stats === "object" ? cross.stats : null;
    lines.push("**第二审查员**：" + String(cross.model || "未知") + (cross.sameModel ? "（与当前相同，对抗式）" : ""));
    if (cross.verdict) {
      lines.push("");
      lines.push("**判定**：" + (EXPORT_VERDICT_LABEL[cross.verdict] || String(cross.verdict)));
      if (st) {
        lines.push("");
        lines.push("**计数**：原审查 " + num0(st.primary) + " · 他人 " + num0(st.second) + " · 一致 " + num0(st.agree) + " · 仅原审查 " + num0(st.onlyPrimary) + " · 仅他人 " + num0(st.onlySecond) + " · 矛盾 " + num0(st.conflicts));
      }
    }
    lines.push("");
    lines.push("**结论**：" + String(cross.summary || "").trim() || "（没有摘要）");
    lines.push(...mdIssueList(cross.issues, "（他人复审没有发现问题）"));
    const groups = [
      ["agree", "一致", cross.agree],
      ["onlyPrimary", "仅原审查提出", cross.onlyPrimary],
      ["onlySecond", "仅他人复审提出", cross.onlySecond],
      ["conflicts", "互相矛盾", cross.conflicts],
    ];
    lines.push("### 两栏对照");
    lines.push("");
    let anyGroup = false;
    for (const [kind, label, arr] of groups) {
      const list = Array.isArray(arr) ? arr : [];
      if (!list.length) continue;
      anyGroup = true;
      lines.push("**" + label + "（" + list.length + " 处）**");
      lines.push("");
      for (const x of list.slice(0, 40)) {
        const a = x && x.primary ? x.primary : (kind === "onlySecond" ? null : x);
        const b = x && x.second ? x.second : (kind === "onlyPrimary" ? null : x);
        const parts = [];
        if (a) parts.push("原审查「" + String(a.title || "") + "」行 " + a.line);
        if (b) parts.push("他人「" + String(b.title || "") + "」行 " + b.line);
        if (kind === "conflicts" && x && x.reason) parts.push(String(x.reason));
        lines.push("- " + parts.join(" ／ "));
      }
      lines.push("");
    }
    if (!anyGroup) {
      lines.push("（两侧都没有可对照的条目）");
      lines.push("");
    }
  }
  lines.push("## 三、云端复审");
  lines.push("");
  if (!cloud) {
    lines.push("（没有运行云端复审）");
    lines.push("");
  } else {
    lines.push("**上游**：" + String(cloud.host || "未知") + (cloud.model ? " · **模型**：" + String(cloud.model) : ""));
    lines.push("");
    lines.push("**结论**：" + (String(cloud.summary || "").trim() || "（没有摘要）"));
    lines.push(...mdIssueList(cloud.issues, "（云端复审没有发现问题）"));
    lines.push("> 云端只收到脱敏后的代码（每次调用都会先确认目标域名）。");
    lines.push("");
  }
  lines.push("## 四、三方对照（本地 / 他人 / 云端）");
  lines.push("");
  if (!cmp) {
    lines.push("（还没有生成三方对照；点「三方对照」按钮后会自动带上）");
    lines.push("");
  } else {
    lines.push("**判定**：" + (EXPORT_VERDICT_LABEL[cmp.verdict] || String(cmp.verdict || "未知")));
    if (cmp.stats) {
      lines.push("");
      lines.push("**计数**：共 " + num0(cmp.stats.rows) + " 行 · 三方一致 " + num0(cmp.stats.all3) + " · 两方 " + num0(cmp.stats.two) + " · 仅一方 " + num0(cmp.stats.one) + " · 矛盾 " + num0(cmp.stats.conflict));
      if (cmp.stats.bySource) lines.push("");
      if (cmp.stats.bySource) lines.push("**各来源**：本地 " + num0(cmp.stats.bySource.local) + " · 他人 " + num0(cmp.stats.bySource.cross) + " · 云端 " + num0(cmp.stats.bySource.cloud));
    }
    lines.push("");
    lines.push("| 行 | 原审查 | 他人复审 | 云端复审 | 判定 |");
    lines.push("|---|---|---|---|---|");
    for (const r of (Array.isArray(cmp.rows) ? cmp.rows : []).slice(0, 80)) {
      const cell = (it) => (it ? String(it.title || "") + "（" + String(it.severity || "") + "）" : "—");
      lines.push("| " + (r.endLine > r.line ? r.line + "-" + r.endLine : r.line) + " | " + cell(r.local) + " | " + cell(r.cross) + " | " + cell(r.cloud) + " | " + (EXPORT_JUDGMENT_LABEL[r.judgment] || String(r.judgment || "")) + " |");
    }
    lines.push("");
  }
  lines.push("## 五、质询记录");
  lines.push("");
  if (!challenge.length) {
    lines.push("（本轮没有质询记录）");
    lines.push("");
  } else {
    challenge.forEach((h, i) => {
      lines.push("### 第 " + (i + 1) + " 轮");
      lines.push("");
      lines.push("**质疑**：" + h.question);
      lines.push("");
      lines.push("**回答**：" + h.answer);
      lines.push("");
    });
  }
  // v1.13.0：审查轨迹（可选字段；旧客户端不传就没有这一段，行为与 v1.12.0 一致）
  const trail = (Array.isArray(p.trail) ? p.trail : [])
    .map((x) => ({
      i: Math.max(0, Number(x && x.i) || 0),
      line: Math.max(0, Number(x && x.line) || 0),
      endLine: Math.max(0, Number(x && x.endLine) || 0),
      note: String((x && x.note) ?? "").slice(0, 300),
      t: Math.max(0, Number(x && x.t) || 0),
    }))
    .filter((x) => x.line > 0)
    .slice(0, 200);
  if (trail.length) {
    lines.push("## 六、审查轨迹");
    lines.push("");
    lines.push("| # | 行 | 判断 | 用时 |");
    lines.push("|---|---|---|---|");
    for (const en of trail) {
      const range = en.endLine > en.line ? en.line + "-" + en.endLine : String(en.line);
      const note = (en.note || "（读至此处，无判断）").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
      lines.push("| " + (en.i || "") + " | " + range + " | " + note + " | " + (en.t ? (en.t / 1000).toFixed(1) + "s" : "—") + " |");
    }
    lines.push("");
    lines.push("> 轨迹是审查时模型报出的「读到 / 判断在哪一行」序列，用于回看过程，不是逐行精确进度。");
    lines.push("");
  }
  lines.push("## 说明");
  lines.push("");
  lines.push("- 本文件由「审查面板 → 导出复审结论 / 存进会话」生成，只含结论与问题描述，**不含代码正文**。");
  lines.push("- 他人复审的「一致 / 仅一方 / 互相矛盾」是启发式判定（行距 ≤2 + 严重度 rank 相同才算一致）。");
  lines.push("- 云端复审只接受 https，每次调用都要确认目标域名；本文件不含 API Key / 代码正文。");
  return redactExportText(lines.join("\n"));
}

function num0(v) {
  const n = Number(v);
  return Number.isFinite(n) ? String(Math.round(n)) : "0";
}

/** POST /api/code/review/export —— 把质询 / 复审结论整理成可带走的 Markdown（令牌必需；纯计算不落盘） */
async function handleCodeReviewExport(req, res) {
  if (req.headers["x-local-token"] !== LOCAL_TOKEN) {
    return sendJson(res, 403, { error: { message: "缺少或错误的本地令牌（x-local-token）" } });
  }
  let body;
  try {
    body = await readBody(req);
  } catch (e) {
    return sendJson(res, e?.code === "BODY_TOO_LARGE" ? 413 : 400, { error: { message: e?.message ?? "JSON 解析失败" } });
  }
  const kind = String(body?.kind ?? "").trim();
  if (kind !== "challenge" && kind !== "review" && kind !== "multi") {
    return sendJson(res, 400, { error: { message: "kind 必须是 challenge、review 或 multi" } });
  }
  try {
    // v1.10.0：multi = 多文件 / 整工作区复审（.multi.review.md），导出前同样做密钥级脱敏
    const markdown =
      kind === "challenge" ? buildChallengeMarkdown(body)
        : kind === "review" ? buildReviewMarkdown(body)
          : redactExportText(buildMultiReviewMarkdown(body));
    const meta = body?.meta && typeof body.meta === "object" ? body.meta : {};
    const at = Number(meta.at) > 0 ? Number(meta.at) : Date.now();
    const filename = kind === "multi"
      ? exportSlug(meta.file || "workspace") + "-" + exportStamp(at) + ".multi.review.md"
      : exportSlug(meta.file) + "-" + exportStamp(at) + "." + kind + ".md";
    return sendJson(res, 200, { ok: true, kind, filename, bytes: Buffer.byteLength(markdown, "utf8"), markdown, at });
  } catch (e) {
    return sendJson(res, 500, { error: { message: "生成导出失败：" + String(e?.message ?? e).slice(0, 200) } });
  }
}



// ---------------------------------------------------------------- 保存即审（v1.13.2）
/** 列 workspace\code 下的文件（只顶层，跳过目录 / 超大 / 二进制） */
async function reviewWatchList() {
  const out = [];
  try {
    const dir = wsResolve("code");
    await mkdir(dir, { recursive: true });
    const items = await readdir(dir, { withFileTypes: true });
    for (const it of items) {
      if (!it.isFile()) continue;
      const full = path.join(dir, it.name);
      try {
        const st = await stat(full);
        if (st.size > REVIEW_WATCH_MAX_CHARS) continue;
        out.push({ rel: "code/" + it.name, name: it.name, mtime: st.mtimeMs });
      } catch {}
    }
  } catch (e) {
    reviewWatch.lastError = String(e?.message ?? e).slice(0, 160);
  }
  return out;
}

/** 把一次保存检测到的变更塞进收件箱（不立刻跑模型，由 worker 串行处理） */
function reviewWatchEnqueue({ rel, name, oldText, newText, hunks }) {
  const item = {
    id: "inc-" + (++reviewWatch.seq),
    path: rel,
    name,
    at: Date.now(),
    status: "pending",
    hunks,
    summary: summarizeHunks(hunks),
    oldChars: String(oldText).length,
    newChars: String(newText).length,
    issues: [],
    memorySkipped: 0,
    seconds: 0,
    model: "",
    error: "",
  };
  reviewWatch.inbox.unshift(item);
  while (reviewWatch.inbox.length > REVIEW_INBOX_MAX) reviewWatch.inbox.pop();
  return item;
}

/** watch 的一次 tick：比对快照，发现变更就入队；随后 worker 若空闲就开跑 */
async function reviewWatchTick() {
  if (!reviewWatch.enabled) return;
  reviewWatch.lastTickAt = Date.now();
  const files = await reviewWatchList();
  const seen = new Set();
  for (const f of files) {
    seen.add(f.rel);
    let text = "";
    try { text = await readFile(wsResolve(f.rel), "utf8"); } catch { continue; }
    if (text.includes("\u0000")) continue;
    const h = hashText(text);
    const prev = reviewWatch.snaps.get(f.rel);
    reviewWatch.snaps.set(f.rel, { hash: h, text, at: Date.now() });
    // 第一次见到只做基线，不审（否则一开开关就把所有历史文件审一遍）
    if (!prev || prev.hash === h) continue;
    const hunks = computeHunks(prev.text, text);
    if (!hunks.length) continue;
    reviewWatchEnqueue({ rel: f.rel, name: f.name, oldText: prev.text, newText: text, hunks });
    log("保存即审：检测到 " + f.rel + " " + summarizeHunks(hunks));
  }
  // 文件被删掉：清快照即可
  for (const key of [...reviewWatch.snaps.keys()]) if (!seen.has(key)) reviewWatch.snaps.delete(key);
  reviewWatchKick();
}

/** 串行跑收件箱里的 pending 项（与审查共用 codeJobLocked，不另开锁） */
function reviewWatchKick() {
  if (!reviewWatch.enabled || reviewWatch.busy) return;
  const item = reviewWatch.inbox.find((x) => x.status === "pending");
  if (!item) return;
  if (codeJob.busy) return; // 有别的审查在跑：下一 tick 再试
  reviewWatch.busy = true;
  item.status = "running";
  codeJobLocked(async () => {
    let ctx = null;
    const t0 = Date.now();
    try {
      const pick = await pickCodeJobModel("");
      let ctxSize = 0, ctxErr = null;
      for (const size of CODE_REVIEW_CONTEXT_SIZES) {
        try { ctx = await state.model.createContext({ contextSize: size }); ctxSize = size; break; }
        catch (e) { ctxErr = e; }
      }
      if (!ctx) throw ctxErr ?? new Error("无法创建增量审查用的上下文");
      const session = new LlamaChatSession({
        contextSequence: ctx.getSequence(),
        chatWrapper: state.wrapperNoThink ?? "auto",
        systemPrompt: INCREMENTAL_SYSTEM,
      });
      let text = "";
      try { text = await readFile(wsResolve(item.path), "utf8"); } catch {}
      const rows = splitLines(text || "");
      const prompt = buildIncrementalPrompt({ file: item.name, lang: (item.name.split(".").pop() || ""), intent: "保存即审：只审这次改动", codeLines: rows, hunks: item.hunks });
      const meta = await session.promptWithMeta(prompt, { maxTokens: 700, temperature: 0.2, signal: undefined });
      const findings = parseFindingsFromText(String(meta?.responseText ?? ""), rows.length);
      snapIssuesToCodeLines(findings.issues, text || "");
      const memHit = applyReviewMemory(loadMemory(REVIEW_MEMORY_FILE), findings.issues, { file: item.name, code: text || "" });
      item.issues = clampIncrementalIssues(memHit.issues, rows.length);
      item.memorySkipped = memHit.skipped.length;
      item.summary = summarizeHunks(item.hunks) + " · " + (findings.summary || "").slice(0, 200);
      item.status = "done";
      item.seconds = +((Date.now() - t0) / 1000).toFixed(1);
      item.model = path.basename(pick.file || "");
      log("保存即审：" + item.path + " 完成 " + item.issues.length + " 个问题 " + item.seconds + "s（上下文 " + ctxSize + "）");
    } catch (e) {
      item.status = "error";
      item.error = String(e?.message ?? e).slice(0, 300);
      item.seconds = +((Date.now() - t0) / 1000).toFixed(1);
      log("保存即审：" + item.path + " 失败 " + item.error);
    } finally {
      if (ctx) await ctx.dispose().catch(() => {});
      reviewWatch.busy = false;
      reviewWatchKick(); // 还有 pending 就继续（串行）
    }
  }).catch(() => { reviewWatch.busy = false; item.status = "error"; item.error = "审查锁异常"; });
}

function reviewWatchStart() {
  if (reviewWatch.timer) clearInterval(reviewWatch.timer);
  reviewWatch.timer = setInterval(() => { reviewWatchTick().catch(() => {}); }, REVIEW_WATCH_MS);
  if (reviewWatch.timer.unref) reviewWatch.timer.unref();
}
function reviewWatchStop() {
  if (reviewWatch.timer) clearInterval(reviewWatch.timer);
  reviewWatch.timer = null;
}

function reviewWatchState() {
  return {
    ok: true,
    enabled: reviewWatch.enabled,
    intervalMs: REVIEW_WATCH_MS,
    lastTickAt: reviewWatch.lastTickAt,
    lastError: reviewWatch.lastError,
    busy: reviewWatch.busy,
    watched: reviewWatch.snaps.size,
    inbox: reviewWatch.inbox.map((x) => ({
      id: x.id, path: x.path, name: x.name, at: x.at, status: x.status, summary: x.summary,
      hunks: x.hunks, issues: x.issues, memorySkipped: x.memorySkipped, seconds: x.seconds, model: x.model, error: x.error,
    })),
  };
}

/** 只算计划（不需要模型）：给定当前文件与基线内容 → 变更段（探针/预览用） */
function reviewIncrementalPlan(body) {
  const rel = String(body?.path ?? "").trim();
  const hasCode = typeof body?.code === "string";
  const baseline = typeof body?.baseline === "string" ? body.baseline : "";
  const cur = hasCode ? String(body.code) : "";
  if (!hasCode) throw codeJobError(400, "需要 code（当前内容）");
  if (!baseline) throw codeJobError(400, "需要 baseline（上次审查时的内容）");
  const hunks = computeHunks(baseline, cur);
  const rows = splitLines(cur);
  const prompt = hunks.length ? buildIncrementalPrompt({ file: rel || "未命名", lang: (rel.split(".").pop() || ""), intent: body?.intent, codeLines: rows, hunks }) : "";
  return { ok: true, hunks, summary: summarizeHunks(hunks), lineCount: rows.length, promptChars: prompt.length, prompt };
}

/** v1.13.1：审查记忆 —— GET 列表 / POST mark / POST clear（令牌必需；纯本地 json） */
function handleReviewMemoryGet(req, res) {
  if (req.headers["x-local-token"] !== LOCAL_TOKEN) return sendJson(res, 403, { error: { message: "缺少或错误的本地令牌（x-local-token）" } });
  const mem = loadMemory(REVIEW_MEMORY_FILE);
  const entries = Object.entries(mem.entries || {})
    .map(([fp, e]) => ({ fp, file: e.file, title: e.title, line: e.line, action: e.action, at: e.at }))
    .sort((a, b) => (Number(b.at) || 0) - (Number(a.at) || 0))
    .slice(0, 500);
  return sendJson(res, 200, { ok: true, version: mem.version || 1, file: REVIEW_MEMORY_FILE, count: entries.length, entries });
}

async function handleReviewMemoryMark(req, res) {
  if (req.headers["x-local-token"] !== LOCAL_TOKEN) return sendJson(res, 403, { error: { message: "缺少或错误的本地令牌（x-local-token）" } });
  let body;
  try { body = await readBody(req); }
  catch (e) { return sendJson(res, e?.code === "BODY_TOO_LARGE" ? 413 : 400, { error: { message: e?.message ?? "JSON 解析失败" } }); }
  const file = String(body?.file ?? "").trim();
  const title = String(body?.title ?? "").trim();
  const snippet = String(body?.snippet ?? "");
  if (!file || (!title && !snippet.trim())) return sendJson(res, 400, { error: { message: "需要 file 以及 title 或 snippet（用来算指纹）" } });
  const mem = loadMemory(REVIEW_MEMORY_FILE);
  const { fp, entry } = markMemory(mem, { file, title, snippet, line: body?.line, action: body?.action, at: Date.now() });
  saveMemory(REVIEW_MEMORY_FILE, mem);
  log("审查记忆：标记 " + entry.action + " " + entry.file + "「" + String(entry.title).slice(0, 40) + "」 fp=" + fp);
  return sendJson(res, 200, { ok: true, fp, entry, count: Object.keys(mem.entries || {}).length });
}

async function handleReviewMemoryClear(req, res) {
  if (req.headers["x-local-token"] !== LOCAL_TOKEN) return sendJson(res, 403, { error: { message: "缺少或错误的本地令牌（x-local-token）" } });
  let body;
  try { body = await readBody(req); }
  catch (e) { return sendJson(res, e?.code === "BODY_TOO_LARGE" ? 413 : 400, { error: { message: e?.message ?? "JSON 解析失败" } }); }
  const mem = loadMemory(REVIEW_MEMORY_FILE);
  if (body?.all === true) {
    mem.entries = {};
    saveMemory(REVIEW_MEMORY_FILE, mem);
    log("审查记忆：已清空全部");
    return sendJson(res, 200, { ok: true, cleared: "all", count: 0 });
  }
  const fp = String(body?.fp ?? "").trim();
  if (!fp) return sendJson(res, 400, { error: { message: "需要 fp，或 all:true 清空" } });
  const ok = clearMemory(mem, fp);
  if (!ok) return sendJson(res, 404, { error: { message: "没有这条记忆" } });
  saveMemory(REVIEW_MEMORY_FILE, mem);
  return sendJson(res, 200, { ok: true, cleared: fp, count: Object.keys(mem.entries || {}).length });
}


/** v1.13.2：保存即审 —— GET 状态/收件箱、POST 开关、POST clear、POST tick（令牌必需） */
function handleReviewWatchGet(req, res) {
  if (req.headers["x-local-token"] !== LOCAL_TOKEN) return sendJson(res, 403, { error: { message: "缺少或错误的本地令牌（x-local-token）" } });
  return sendJson(res, 200, reviewWatchState());
}

async function handleReviewWatchSet(req, res) {
  if (req.headers["x-local-token"] !== LOCAL_TOKEN) return sendJson(res, 403, { error: { message: "缺少或错误的本地令牌（x-local-token）" } });
  let body;
  try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { error: { message: e?.message ?? "JSON 解析失败" } }); }
  const want = body?.enabled === true;
  reviewWatch.enabled = want;
  if (want) {
    reviewWatchStart();
    reviewWatchTick().catch(() => {}); // 立刻做一次基线
    log("保存即审：已开启（间隔 " + REVIEW_WATCH_MS + "ms）");
  } else {
    reviewWatchStop();
    log("保存即审：已关闭");
  }
  return sendJson(res, 200, reviewWatchState());
}

async function handleReviewWatchClear(req, res) {
  if (req.headers["x-local-token"] !== LOCAL_TOKEN) return sendJson(res, 403, { error: { message: "缺少或错误的本地令牌（x-local-token）" } });
  reviewWatch.inbox = [];
  return sendJson(res, 200, { ok: true, ...reviewWatchState() });
}

async function handleReviewWatchTick(req, res) {
  if (req.headers["x-local-token"] !== LOCAL_TOKEN) return sendJson(res, 403, { error: { message: "缺少或错误的本地令牌（x-local-token）" } });
  if (!reviewWatch.enabled) return sendJson(res, 409, { error: { message: "保存即审未开启" } });
  await reviewWatchTick();
  return sendJson(res, 200, reviewWatchState());
}

async function handleReviewIncrementalPlan(req, res) {
  if (req.headers["x-local-token"] !== LOCAL_TOKEN) return sendJson(res, 403, { error: { message: "缺少或错误的本地令牌（x-local-token）" } });
  let body;
  try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { error: { message: e?.message ?? "JSON 解析失败" } }); }
  try {
    return sendJson(res, 200, reviewIncrementalPlan(body));
  } catch (e) {
    return sendJson(res, e?.status || 400, { error: { message: String(e?.message ?? e) } });
  }
}

/** POST /api/code/review/compare3 —— 三方对照（令牌必需；纯函数，不碰模型 / 不落盘） */
async function handleCodeReviewCompare3(req, res) {
  if (req.headers["x-local-token"] !== LOCAL_TOKEN) {
    return sendJson(res, 403, { error: { message: "缺少或错误的本地令牌（x-local-token）" } });
  }
  let body;
  try {
    body = await readBody(req);
  } catch (e) {
    return sendJson(res, e?.code === "BODY_TOO_LARGE" ? 413 : 400, { error: { message: e?.message ?? "JSON 解析失败" } });
  }
  const lineCount = Number(body?.lineCount) || 0;
  try {
    const out = compareThreeWayFindings(body?.local?.issues ?? body?.local, body?.cross?.issues ?? body?.cross, body?.cloud?.issues ?? body?.cloud, lineCount);
    return sendJson(res, 200, { ok: true, ...out });
  } catch (e) {
    return sendJson(res, 500, { error: { message: "三方对照失败：" + String(e?.message ?? e).slice(0, 200) } });
  }
}

/**
 * 挑第二审查员（契约 §1.2 选模型规则，确定性）：
 *  - 指定了 model → 用它；与当前相同则 sameModel=true；
 *  - 没指定 → 按 scanModels() 顺序挑第一个与当前**不同**的可用模型；
 *  - 只有一个可用模型（或候选只剩 Phi）→ 用当前模型 + temperature 0.45 + sameModel=true；
 *  - 永远不选 Phi-4-mini*（Vulkan 上偶发原生层卡死，只能重启进程，见硬约束）。
 * 切模型沿用 pickCodeJobModel 的同款前置检查（loading / activeChats / vision → 409）。
 */
async function pickCrossModel(raw) {
  const before = String(state.file ?? "");
  const want = String(raw ?? "").trim();
  if (want) {
    if (/^Phi-4-mini/i.test(want)) throw codeJobError(400, "Phi-4-mini 不能用作审查模型（Vulkan 上会偶发卡死）：换一个模型");
    const pick = await pickCodeJobModel(want);
    return { file: pick.file, switched: pick.switched, sameModel: Boolean(before) && before === pick.file };
  }
  const models = await scanModels();
  const usable = models.filter((m) => !/^Phi-4-mini/i.test(m.file));
  const other = usable.find((m) => m.file !== before);
  if (other) {
    const pick = await pickCodeJobModel(other.file);
    return { file: pick.file, switched: pick.switched, sameModel: Boolean(before) && before === pick.file };
  }
  // 只有一个可用模型：不切、用当前模型做对抗式复审（没有已加载模型时 pickCodeJobModel("") 会抛 409）
  const pick = await pickCodeJobModel("");
  return { file: pick.file, switched: false, sameModel: true };
}

/** 质询的提示词：先摆原审查结论与历史轮次，再放代码，最后问本轮质疑（代码放靠后，模型更容易照着走） */
function challengePrompt({ code, lang, file, intent, primary, history, question }) {
  const lines = [];
  lines.push("【用户意图】" + (String(intent ?? "").trim() || "（未提供，按代码本身判断）"));
  lines.push("【文件】" + (String(file ?? "").trim() || "未命名") + "　【语言】" + (String(lang ?? "").trim() || "未知"));
  lines.push("【原审查结论】");
  if (primary && primary.summary) lines.push("结论：" + primary.summary);
  if (primary && primary.issues && primary.issues.length) {
    lines.push("原审查提出的问题：");
    for (const it of primary.issues.slice(0, 40)) {
      lines.push("- 行 " + it.line + (it.endLine > it.line ? "-" + it.endLine : "") + " [" + it.severity + "] " + it.title + (it.detail ? "：" + it.detail : ""));
    }
  } else {
    lines.push("（原审查没有给出结构化问题）");
  }
  if (Array.isArray(history) && history.length) {
    lines.push("");
    lines.push("【前几轮质询（按时间顺序，旧的在前）】");
    history.forEach((h, i) => {
      lines.push("第 " + (i + 1) + " 轮质疑：" + h.question);
      lines.push("第 " + (i + 1) + " 轮你的回答：" + h.answer);
    });
  }
  lines.push("");
  lines.push("代码：");
  lines.push(FENCE + String(lang ?? "").trim());
  lines.push(String(code ?? ""));
  lines.push(FENCE);
  lines.push("");
  lines.push("【本轮质疑】" + question);
  lines.push("请针对本条质疑给出：成立 / 不成立 / 需验证 + 依据 + 最小验证步骤；承认错误时不狡辩；不输出 JSON、不输出代码块；不超过 400 字。");
  return lines.join("\n");
}

/** 云端复审的用户提示词：代码已脱敏（占位符），代码放最后一个围栏 */
function cloudReviewPrompt({ code, lang, file, intent, lineCount, redactions }) {
  return [
    "【用户意图】" + (String(intent ?? "").trim() || "（未提供，按代码本身判断）"),
    "【文件】" + (String(file ?? "").trim() || "未命名"),
    "【语言】" + (String(lang ?? "").trim() || "未知"),
    "【代码行数】" + lineCount,
    "【脱敏】已把疑似密钥/邮箱/路径/IP/长 hex 替换成占位符，共 " + redactions + " 处",
    "",
    "代码：",
    FENCE + String(lang ?? "").trim(),
    String(code ?? ""),
    FENCE,
  ].join("\n");
}

/** 拼上游地址：baseURL 已以 /chat/completions 结尾就不再拼（契约 §1.3.4） */
function cloudUpstreamURL(baseURL) {
  const base = String(baseURL ?? "").trim().replace(/\/+$/, "");
  if (/\/chat\/completions$/i.test(base)) return base;
  return base + "/chat/completions";
}

/** POST /api/code/review/challenge —— 质询（SSE，令牌必需；stateless：每次新建小 context，靠 history 重放） */
async function handleCodeChallengeStream(req, res) {
  if (req.headers["x-local-token"] !== LOCAL_TOKEN) {
    return sendJson(res, 403, { error: { message: "缺少或错误的本地令牌（x-local-token）" } });
  }
  let body;
  try {
    body = await readBody(req);
  } catch (e) {
    return sendJson(res, e?.code === "BODY_TOO_LARGE" ? 413 : 400, { error: { message: e?.message ?? "JSON 解析失败" } });
  }
  const code = typeof body?.code === "string" ? body.code : "";
  if (!code.trim()) return sendJson(res, 400, { error: { message: "缺少 code" } });
  if (code.length > CODE_REVIEW_MAX_CHARS) {
    return sendJson(res, 413, { error: { message: "代码太长（上限 " + CODE_REVIEW_MAX_CHARS + " 字符）" } });
  }
  const question = String(body?.question ?? "").trim().slice(0, 1000);
  if (!question) return sendJson(res, 400, { error: { message: "缺少 question（要质询什么）" } });
  const lineCount = code.split("\n").length;
  const lang = String(body?.lang ?? "").trim().slice(0, 40);
  const file = String(body?.file ?? "").trim().slice(0, 120);
  const intent = String(body?.intent ?? "").trim().slice(0, 500);
  // primary 可省略（没有原结论也能质询，只是少了对照）
  const primary = {
    summary: String(body?.primary?.summary ?? "").trim().slice(0, 300),
    issues: normalizeReviewIssues(body?.primary?.issues, lineCount),
  };
  // history 最多 4 轮（多传截断到最近 4 轮），每轮 question/answer 各截断到 1500/4000 字符（契约 §1.1）
  const history = (Array.isArray(body?.history) ? body.history : [])
    .slice(-4)
    .map((h) => ({
      question: String(h?.question ?? "").trim().slice(0, 1500),
      answer: String(h?.answer ?? "").trim().slice(0, 4000),
    }))
    .filter((h) => h.question || h.answer);
  const rawMax = Number(body?.max_tokens);
  const maxTokens = Math.max(128, Math.min(2000, Number.isFinite(rawMax) && rawMax > 0 ? Math.round(rawMax) : 1200));

  // v1.7.1 同款：客户端断开（点「停止」/关面板）就把生成掐掉，别再把整段跑完白烧 CPU
  let clientGone = false;
  let ac = null;
  const onClientClose = () => {
    if (clientGone) return;
    clientGone = true;
    try { if (ac) ac.abort(codeJobError(499, "客户端已断开（已停止）")); } catch {}
  };
  res.on("close", onClientClose);

  return codeJobLocked(async () => {
    const t0 = Date.now();
    let send = null;
    try {
      const pick = await pickCodeJobModel(body?.model);
      const { ctx, size } = await openReviewContext();
      try {
        if (clientGone) {
          log("代码质询 " + (file || "未命名") + " 客户端已断开，跳过生成");
          return;
        }
        send = sseOpen(res);
        send({ type: "meta", model: path.basename(pick.file), modelFile: pick.file, contextSize: size, switchedModel: pick.switched, startedAt: t0, turn: history.length + 1 });
        // stateless：这次请求新建的小 context 用完即 dispose，不碰主会话的 KV 缓存
        const session = new LlamaChatSession({
          contextSequence: ctx.getSequence(),
          chatWrapper: state.wrapperNoThink ?? "auto",
          systemPrompt: CODE_CHALLENGE_SYSTEM,
        });
        const prompt = challengePrompt({ code, lang, file, intent, primary, history, question });
        let streamed = "";
        ac = new AbortController();
        const watchdog = setTimeout(() => ac.abort(codeJobError(504, "质询超时（" + Math.round(CODE_JOB_TIMEOUT_MS / 1000) + "s 没有跑完）：换个模型或缩短代码")), CODE_JOB_TIMEOUT_MS);
        try {
          await session.promptWithMeta(prompt, {
            maxTokens,
            temperature: 0.2,
            signal: ac.signal,
            onResponseChunk: (c) => {
              if (c && c.text) {
                streamed += c.text;
                send({ type: "delta", text: c.text });
              }
            },
          });
        } finally {
          clearTimeout(watchdog);
        }
        if (clientGone) throw codeJobError(499, "客户端已断开（已停止）");
        const answer = String(streamed).trim();
        const seconds = +((Date.now() - t0) / 1000).toFixed(1);
        send({ type: "done", seconds, model: path.basename(pick.file) });
        // done 之后立刻结束 SSE（原因同 review/stream：别让 ctx.dispose() 把界面卡在「运行中」）
        try { if (!res.writableEnded) res.end(); } catch {}
        log("代码质询 " + (file || "未命名") + " 第 " + (history.length + 1) + " 轮 上下文 " + size + " 回答 " + answer.length + " 字 " + seconds + "s" + (pick.switched ? "（切换模型）" : ""));
      } finally {
        await ctx.dispose().catch(() => {});
      }
    } catch (e) {
      if (clientGone) {
        log("代码质询 " + (file || "未命名") + " 已停止（客户端断开）");
        return;
      }
      const status = e?.status || 500;
      if (!send) return sendJson(res, status, { error: { message: String(e?.message ?? e) } });
      send({ type: "error", message: String(e?.message ?? e) });
      log("代码质询 失败 " + (file || "未命名") + ": " + String(e?.message ?? e));
    } finally {
      res.off("close", onClientClose);
      try { if (!res.writableEnded) res.end(); } catch {}
    }
  });
}

/** POST /api/code/review/cross —— 他人复审（SSE，令牌必需）：两阶段（思路流式 → 同 context 要 JSON） */
async function handleCodeCrossStream(req, res) {
  if (req.headers["x-local-token"] !== LOCAL_TOKEN) {
    return sendJson(res, 403, { error: { message: "缺少或错误的本地令牌（x-local-token）" } });
  }
  let body;
  try {
    body = await readBody(req);
  } catch (e) {
    return sendJson(res, e?.code === "BODY_TOO_LARGE" ? 413 : 400, { error: { message: e?.message ?? "JSON 解析失败" } });
  }
  const code = typeof body?.code === "string" ? body.code : "";
  if (!code.trim()) return sendJson(res, 400, { error: { message: "缺少 code" } });
  if (code.length > CODE_REVIEW_MAX_CHARS) {
    return sendJson(res, 413, { error: { message: "代码太长（上限 " + CODE_REVIEW_MAX_CHARS + " 字符）" } });
  }
  const lineCount = code.split("\n").length;
  const lang = String(body?.lang ?? "").trim().slice(0, 40);
  const file = String(body?.file ?? "").trim().slice(0, 120);
  const intent = String(body?.intent ?? "").trim().slice(0, 500);
  const role = String(body?.role ?? "").trim().slice(0, 60) || "独立复核员";
  // primary 只用于「事后比对」，**不进第二阶段提示词**（避免把第二审查员带偏）
  const primaryIssues = normalizeReviewIssues(body?.primary?.issues, lineCount);
  const rawMax = Number(body?.max_tokens);
  const maxTokens = Math.max(128, Math.min(2000, Number.isFinite(rawMax) && rawMax > 0 ? Math.round(rawMax) : 1200));

  let clientGone = false;
  let ac = null;
  const onClientClose = () => {
    if (clientGone) return;
    clientGone = true;
    try { if (ac) ac.abort(codeJobError(499, "客户端已断开（已停止）")); } catch {}
  };
  res.on("close", onClientClose);

  return codeJobLocked(async () => {
    const t0 = Date.now();
    let send = null;
    try {
      const pick = await pickCrossModel(body?.model);
      const temperature = pick.sameModel ? 0.45 : 0.3;
      const { ctx, size } = await openReviewContext();
      try {
        if (clientGone) {
          log("他人复审 " + (file || "未命名") + " 客户端已断开，跳过生成");
          return;
        }
        send = sseOpen(res);
        send({ type: "meta", model: path.basename(pick.file), modelFile: pick.file, contextSize: size, switchedModel: pick.switched, sameModel: pick.sameModel, startedAt: t0 });
        const session = new LlamaChatSession({
          contextSequence: ctx.getSequence(),
          chatWrapper: state.wrapperNoThink ?? "auto",
          systemPrompt: CODE_CROSS_SYSTEM,
        });
        // 第一阶段：只流式输出「审查思路」（与 v1.7.0 两阶段同理：小模型一次要两样经常给不出合法 JSON）
        const stage1 = ["【你的角色】" + role, codeJobPrompt({ code, lang, file, intent, lineCount })];
        if (pick.sameModel) stage1.push("", CODE_CROSS_SAME_MODEL_NOTE);
        let thinkText = "";
        ac = new AbortController();
        const watchdog = setTimeout(() => ac.abort(codeJobError(504, "他人复审超时（" + Math.round(CODE_JOB_TIMEOUT_MS / 1000) + "s 没有跑完）：换个模型或分段审查")), CODE_JOB_TIMEOUT_MS);
        let meta;
        try {
          meta = await session.promptWithMeta(stage1.join("\n"), {
            maxTokens,
            temperature,
            signal: ac.signal,
            onResponseChunk: (c) => {
              if (c && c.text) {
                thinkText += c.text;
                send({ type: "delta", text: c.text });
              }
            },
          });
        } finally {
          clearTimeout(watchdog);
        }
        const thinking = String(meta?.responseText ?? "") || thinkText;
        if (clientGone) throw codeJobError(499, "客户端已断开（已停止）");
        // 第二阶段：同一个 context 里只要 JSON。注意：**不要把 primary 的 issues 塞进来**（避免被带偏）
        send({ type: "phase", phase: "findings" });
        const jsonPrompt = [
          "【代码行数】" + lineCount,
          "把上面这次复核整理成一个 JSON 对象，只输出 JSON，不要解释：",
          CODE_REVIEW_JSON_SYSTEM.split("\n").slice(2).join("\n"),
          "",
          "复核思路原文（供你归纳，不要复述）：",
          String(thinking).slice(-2000),
        ].join("\n");
        ac = new AbortController();
        const watchdog2 = setTimeout(() => ac.abort(codeJobError(504, "他人复审结论整理超时")), Math.min(120000, CODE_JOB_TIMEOUT_MS));
        let jm;
        try {
          jm = await session.promptWithMeta(jsonPrompt, { maxTokens: 700, temperature: 0.1, signal: ac.signal });
        } finally {
          clearTimeout(watchdog2);
        }
        const findings = parseFindingsFromText(String(jm?.responseText ?? ""), lineCount);
        // 行号吸到真代码行（与 v1.7.1 review/stream 一致）
        snapIssuesToCodeLines(findings.issues, code);
        const compare = compareReviewFindings(primaryIssues, findings.issues, lineCount);
        const seconds = +((Date.now() - t0) / 1000).toFixed(1);
        send({ type: "findings", summary: findings.summary, issues: findings.issues, parsed: findings.parsed, lineCount });
        send({ type: "compare", verdict: compare.verdict, stats: compare.stats, agree: compare.agree, onlyPrimary: compare.onlyPrimary, onlySecond: compare.onlySecond, conflicts: compare.conflicts });
        send({ type: "done", seconds, model: path.basename(pick.file) });
        try { if (!res.writableEnded) res.end(); } catch {}
        log("他人复审 " + (file || "未命名") + " 上下文 " + size + " 模型 " + path.basename(pick.file) + (pick.sameModel ? "（同模型对抗）" : "") + " 判定 " + compare.verdict + " 问题 " + findings.issues.length + " " + seconds + "s" + (pick.switched ? "（切换模型）" : ""));
      } finally {
        await ctx.dispose().catch(() => {});
      }
    } catch (e) {
      if (clientGone) {
        log("他人复审 " + (file || "未命名") + " 已停止（客户端断开）");
        return;
      }
      const status = e?.status || 500;
      if (!send) return sendJson(res, status, { error: { message: String(e?.message ?? e) } });
      send({ type: "error", message: String(e?.message ?? e) });
      log("他人复审 失败 " + (file || "未命名") + ": " + String(e?.message ?? e));
    } finally {
      res.off("close", onClientClose);
      try { if (!res.writableEnded) res.end(); } catch {}
    }
  });
}

/** GET /api/cloud/config —— 只读、无令牌（契约 §1.3.2）：只回遮罩后的配置 */
async function handleCloudConfigGet(req, res) {
  const cfg = await cloudConfigRead();
  return sendJson(res, 200, cloudView(cfg));
}

/** POST /api/cloud/config —— 只更新出现的字段；dryRun 只校验不落盘；apiKey:"" 清除（契约 §1.3.3） */
async function handleCloudConfigPost(req, res) {
  if (req.headers["x-local-token"] !== LOCAL_TOKEN) {
    return sendJson(res, 403, { error: { message: "缺少或错误的本地令牌（x-local-token）" } });
  }
  let body;
  try {
    body = await readBody(req);
  } catch (e) {
    return sendJson(res, e?.code === "BODY_TOO_LARGE" ? 413 : 400, { error: { message: e?.message ?? "JSON 解析失败" } });
  }
  const cur = await cloudConfigRead();
  const next = { ...cur };
  if (body?.baseURL !== undefined) {
    const r = normalizeCloudBaseURL(body.baseURL);
    if (!r.ok) return cloudFail(res, 400, r.code, r.message);
    next.baseURL = r.value;
  }
  if (body?.model !== undefined) {
    const m = String(body.model ?? "").trim();
    if (m.length > 120 || (!m && body?.enabled !== false)) {
      return cloudFail(res, 400, "BAD_MODEL", "model 必须是 1..120 个字符");
    }
    // 允许「跟着停用一起清空模型名」（探针/用户收尾会整份回填），单独清空 model 仍算非法
    next.model = m;
  }
  if (body?.apiKey !== undefined) {
    const k = String(body.apiKey ?? "");
    if (k.length > 400) return cloudFail(res, 400, "BAD_KEY", "apiKey 太长（上限 400 字符）");
    next.apiKey = k; // "" = 清除已存的 Key
  }
  if (body?.enabled !== undefined) {
    if (typeof body.enabled !== "boolean") return cloudFail(res, 400, "BAD_ENABLED", "enabled 必须是 true / false");
    next.enabled = body.enabled;
  }
  // dryRun：只校验，不落盘（契约 §1.3.3）
  if (body?.dryRun === true) {
    return sendJson(res, 200, { ...cloudView(next), dryRun: true });
  }
  try {
    const saved = await cloudConfigWrite(next);
    // 只记 host / 模型 / 有没有 Key，绝不记 apiKey（契约 §1.3.4 的日志红线）
    log("云端复审配置：" + (saved.enabled ? "已启用" : "未启用") + " host=" + (cloudHost(saved.baseURL) || "（未配置）") + " 模型=" + (saved.model || "（未配置）") + (saved.apiKey ? " 已存 Key" : " 无 Key"));
    return sendJson(res, 200, cloudView(saved));
  } catch (e) {
    return cloudFail(res, 500, "WRITE_FAILED", "云端配置写盘失败：" + String(e?.message ?? e).slice(0, 160));
  }
}

/** POST /api/code/review/cloud —— 云端复审（SSE，令牌必需；每次必须用 confirm 确认目标域名） */
async function handleCloudReviewStream(req, res) {
  if (req.headers["x-local-token"] !== LOCAL_TOKEN) {
    return sendJson(res, 403, { error: { message: "缺少或错误的本地令牌（x-local-token）" } });
  }
  let body;
  try {
    body = await readBody(req);
  } catch (e) {
    return sendJson(res, e?.code === "BODY_TOO_LARGE" ? 413 : 400, { error: { message: e?.message ?? "JSON 解析失败" } });
  }
  const code = typeof body?.code === "string" ? body.code : "";
  if (!code.trim()) return cloudFail(res, 400, "BAD_CODE", "缺少 code");
  if (code.length > CODE_REVIEW_MAX_CHARS) {
    return cloudFail(res, 413, "CODE_TOO_LONG", "代码太长（上限 " + CODE_REVIEW_MAX_CHARS + " 字符）");
  }
  const cfg = await cloudConfigRead();
  const host = cloudHost(cfg.baseURL);
  if (!cloudReady(cfg)) {
    return cloudFail(res, 400, "CLOUD_NOT_READY", "云端复审还没配置好：到「设置 → 代码 → 云端复审」填 baseURL / 模型 / API Key 并勾选启用");
  }
  // 每次必须确认目标域名：confirm 由前端弹窗确认后带回（契约 §1.3.4）
  const confirm = String(body?.confirm ?? "").trim();
  if (!confirm || confirm !== host) {
    return cloudFail(res, 409, "CONFIRM_REQUIRED", "未确认目标域名：请求体 confirm 必须等于当前配置的 host（" + host + "）");
  }
  const lineCount = code.split("\n").length;
  const lang = String(body?.lang ?? "").trim().slice(0, 40);
  const file = String(body?.file ?? "").trim().slice(0, 120);
  const intent = String(body?.intent ?? "").trim().slice(0, 500);
  const rawMax = Number(body?.max_tokens);
  const maxTokens = Math.max(128, Math.min(2000, Number.isFinite(rawMax) && rawMax > 0 ? Math.round(rawMax) : 1200));

  let clientGone = false;
  let ac = null;
  const onClientClose = () => {
    if (clientGone) return;
    clientGone = true;
    try { if (ac) ac.abort(codeJobError(499, "客户端已断开（已停止）")); } catch {}
  };
  res.on("close", onClientClose);

  return codeJobLocked(async () => {
    const t0 = Date.now();
    let send = null;
    // 重试阶梯计数（日志 / meta 用）：attempt1 默认，attempt2 兼容不认 thinking 的网关，attempt3 给推理型上游放大预算
    let attempts = 0;
    let thinkingDisabled = true;
    let usedReasoningFallback = false;
    try {
      if (clientGone) {
        log("云端复审 " + host + " 客户端已断开，跳过请求");
        return;
      }
      // 只发脱敏后的代码（契约 §1.3.5）
      const clean = sanitizeCodeForCloud(code);
      const prompt = cloudReviewPrompt({ code: clean.text, lang, file, intent, lineCount, redactions: clean.total });
      const upstream = cloudUpstreamURL(cfg.baseURL);
      // 上游调用放在开 SSE 之前：这样超时/上游错误能给出真正的 504/502 状态码（契约 §1.3.4）
      ac = new AbortController();
      const timeoutSignal = AbortSignal.timeout(CLOUD_JOB_TIMEOUT_MS);
      const signal = typeof AbortSignal.any === "function" ? AbortSignal.any([timeoutSignal, ac.signal]) : timeoutSignal;
      // v1.8.1：推理型上游（如 deepseek-flash）会把预算全烧在 reasoning_content 上，
      // 表现为 HTTP 200 但 content 为空、finish_reason=length。默认先带顶层
      // thinking:{type:"disabled"} 把推理关掉；下面的重试阶梯共享同一个 AbortController
      // 和同一个 timeout signal，总时长仍受 CLOUD_JOB_TIMEOUT_MS 管（契约 §1.3.4）。
      // v1.9.1：上游真流式。stream:true 请求 OpenAI 兼容 SSE，收到 delta 就转发给前端（不再等整段）；
      // 不支持流式、返回整段 JSON 的网关走「非 SSE 兜底」，外层再按 80 字补 delta（行为与 v1.8.1 一致）。
      let deltaCount = 0;
      const callCloudUpstream = async ({ maxTokens: mt, thinking, onDelta }) => {
        const bodyObj = {
          model: cfg.model,
          messages: [
            { role: "system", content: CODE_CLOUD_SYSTEM },
            { role: "user", content: prompt },
          ],
          temperature: 0.2,
          max_tokens: mt,
          stream: true,
        };
        if (thinking) bodyObj.thinking = { type: "disabled" };
        let up;
        try {
          up = await fetch(upstream, {
            method: "POST",
            headers: { "content-type": "application/json", authorization: "Bearer " + cfg.apiKey },
            body: JSON.stringify(bodyObj),
            signal,
          });
        } catch (e) {
          if (clientGone) {
            log("云端复审 " + host + " 已停止（客户端断开）");
            return { stopped: true };
          }
          if (timeoutSignal.aborted) throw codeJobError(504, "云端复审超时（" + Math.round(CLOUD_JOB_TIMEOUT_MS / 1000) + "s 没有返回）：" + host);
          throw codeJobError(502, "云端复审请求失败：" + String(e?.message ?? e).slice(0, 200));
        }
        if (!up.ok) {
          const rawText = await up.text().catch(() => "");
          return { ok: false, status: up.status, rawText: String(rawText).slice(0, 400) };
        }
        const ctype = String(up.headers.get("content-type") || "").toLowerCase();
        if (ctype.includes("text/event-stream") && up.body && typeof up.body.getReader === "function") {
          let content = "";
          let reasoning = "";
          let finishReason = "";
          const reader = up.body.getReader();
          const dec = new TextDecoder();
          let buf = "";
          try {
            for (;;) {
              const step = await reader.read();
              if (step.done) break;
              buf += dec.decode(step.value, { stream: true });
              let cut;
              while ((cut = buf.indexOf("\n\n")) >= 0) {
                const chunk = buf.slice(0, cut);
                buf = buf.slice(cut + 2);
                for (const line of chunk.split("\n")) {
                  if (!line.startsWith("data:")) continue;
                  const raw = line.slice(5).trim();
                  if (!raw || raw === "[DONE]") continue;
                  let j = null;
                  try { j = JSON.parse(raw); } catch { continue; }
                  const ch = j && Array.isArray(j.choices) ? j.choices[0] : null;
                  const d = ch && ch.delta ? ch.delta : null;
                  const c = String(d?.content ?? "");
                  const rs = String(d?.reasoning_content ?? d?.reasoning ?? "");
                  if (c) { content += c; if (onDelta) onDelta(c); }
                  if (rs) { reasoning += rs; if (onDelta) onDelta(rs); }
                  if (ch?.finish_reason) finishReason = String(ch.finish_reason);
                }
              }
            }
          } catch (e) {
            if (timeoutSignal.aborted) throw codeJobError(504, "云端复审超时（" + Math.round(CLOUD_JOB_TIMEOUT_MS / 1000) + "s 没有读完）：" + host);
            throw e;
          }
          return { ok: true, status: up.status, content: content.trim(), reasoning: reasoning.trim(), finishReason, streamed: true };
        }
        // 非 SSE：200 但返回整段 JSON（老网关 / 测试 stub）→ 沿用 v1.8.1 的解析，外层再补 delta
        let data = null;
        try { data = await up.json(); } catch {}
        const choice = data && Array.isArray(data.choices) ? data.choices[0] : null;
        const msg = choice && choice.message ? choice.message : null;
        return {
          ok: true,
          status: up.status,
          content: String(msg?.content ?? "").trim(),
          reasoning: String(msg?.reasoning_content ?? msg?.reasoning ?? "").trim(),
          finishReason: String(choice?.finish_reason ?? ""),
          streamed: false,
        };
      };

      const sendMeta = () => {
        if (!send) return;
        // 日志红线：只记 host / 模型 / 字符数 / 脱敏处数 / 秒数 / attempts，绝不记 apiKey、不记代码正文、不记上游原文
        send({ type: "meta", provider: "cloud", host, model: cfg.model, sentChars: prompt.length, redactions: clean.total, startedAt: t0, attempts, thinkingDisabled, usedReasoningFallback, streaming: true });
      };
      const ensureSse = () => { if (!send) { send = sseOpen(res); sendMeta(); } };
      const onDelta = (t) => {
        if (clientGone) return;
        const s2 = String(t);
        if (!s2) return;
        ensureSse();
        deltaCount += 1;
        send({ type: "delta", text: s2 });
      };
      const retryUpstream = (reason) => {
        deltaCount = 0;
        if (send) send({ type: "retry", attempt: attempts + 1, reason: String(reason || "").slice(0, 120) });
      };

      // 重试阶梯（契约 v1.8.1；v1.9.1 起每一步都可能已经推过 delta，重试会发 retry 事件让前端清空输出区）
      attempts += 1;
      let r = await callCloudUpstream({ maxTokens, thinking: true, onDelta });
      if (r.stopped) return;
      if (!r.ok && [400, 422, 404].includes(r.status) && /thinking/i.test(r.rawText)) {
        log("云端复审 " + host + " 上游不认 thinking 参数，去掉后重发（attempts " + (attempts + 1) + "）");
        attempts += 1;
        thinkingDisabled = false;
        retryUpstream("上游不认 thinking 参数");
        r = await callCloudUpstream({ maxTokens, thinking: false, onDelta });
        if (r.stopped) return;
      }
      if (!r.ok) throw codeJobError(502, "上游 " + r.status + "：" + String(r.rawText || "").slice(0, 200));
      if (!r.content && r.reasoning) {
        const bigMax = Math.min(6000, Math.max(2400, maxTokens * 3));
        log("云端复审 " + host + " 正文空但推理非空，放大 max_tokens=" + bigMax + " 重发（attempts " + (attempts + 1) + "）");
        attempts += 1;
        thinkingDisabled = false;
        retryUpstream("正文空、改用推理内容重试");
        r = await callCloudUpstream({ maxTokens: bigMax, thinking: false, onDelta });
        if (r.stopped) return;
        if (!r.ok) throw codeJobError(502, "上游 " + r.status + "：" + String(r.rawText || "").slice(0, 200));
      }
      let text = r.content;
      if (!text && r.reasoning) {
        text = r.reasoning;
        usedReasoningFallback = true;
        log("云端复审 " + host + " 正文仍空，改用推理内容当答案（attempts " + attempts + "）");
      }
      if (!text) {
        const emptyErr = codeJobError(502, "上游 200 但正文为空（finish_reason=" + (r.finishReason || "unknown") + "）：如果是推理模型，请换成非推理模型或加大 max_tokens");
        emptyErr.code = "CLOUD_EMPTY";
        throw emptyErr;
      }
      if (clientGone) throw codeJobError(499, "客户端已断开（已停止）");
      ensureSse();
      sendMeta(); // 用最终的 attempts / thinkingDisabled / usedReasoningFallback 刷新 meta
      if (!r.streamed || deltaCount === 0) {
        const flat = String(text);
        const CHUNK = 80;
        for (let i = 0; i < flat.length; i += CHUNK) {
          if (clientGone) throw codeJobError(499, "客户端已断开（已停止）");
          send({ type: "delta", text: flat.slice(i, i + CHUNK) });
        }
      }
      const findings = parseFindingsFromText(text, lineCount);
      snapIssuesToCodeLines(findings.issues, code);
      const seconds = Math.max(0.1, +((Date.now() - t0) / 1000).toFixed(1));
      send({ type: "findings", summary: findings.summary, issues: findings.issues, parsed: findings.parsed, lineCount });
      send({ type: "done", seconds, model: cfg.model });
      try { if (!res.writableEnded) res.end(); } catch {}
      log("云端复审 " + host + " 模型 " + cfg.model + " 发出 " + prompt.length + " 字符 / 脱敏 " + clean.total + " 处 " + seconds + "s / attempts " + attempts + (usedReasoningFallback ? "（推理兜底）" : ""));
    } catch (e) {
      if (clientGone) {
        log("云端复审 " + host + " 已停止（客户端断开）");
        return;
      }
      const status = e?.status || 500;
      const code2 = e?.code === "CLOUD_EMPTY" ? "CLOUD_EMPTY" : status === 504 ? "CLOUD_TIMEOUT" : status === 502 ? "CLOUD_UPSTREAM" : (e?.status ? "CLOUD_FAILED" : "CLOUD_INTERNAL");
      if (!send) return cloudFail(res, status, code2, String(e?.message ?? e));
      send({ type: "error", message: String(e?.message ?? e) });
      // 日志红线：失败日志也不带上游原文、不带代码正文
      log("云端复审 失败 " + host + " " + status + " " + code2 + " attempts " + attempts);
    } finally {
      res.off("close", onClientClose);
      try { if (!res.writableEnded) res.end(); } catch {}
    }
  });
}

// ---------------------------------------------------------------- 文档检索（RAG：workspace 文档 → BM25）
/**
 * 目标：让模型能回答"我的资料里怎么说"，而不是只能读单个文件。
 * 做法刻意保持零依赖、全本地：
 *  - 只索引 workspace 里的文本类文档（md/txt/log/csv/rst），二进制与超大文件跳过；
 *  - 按空行切段落、超长段落再滑窗切开，每段约 560 字；
 *  - 检索用 BM25：英文按词、中文按相邻两字（bigram）——不需要分词词典，也能召回；
 *  - 索引落 workspace\rag\index.json，按 mtime+size 增量更新，删文件会清掉它的片段。
 */
const RAG_DIR = path.join(WORKSPACE, "rag");
const RAG_INDEX = path.join(RAG_DIR, "index.json");
// .docx/.pdf 走 doc-extract.mjs 抽文本；其余按 UTF-8 直读
const RAG_EXTS = new Set([".md", ".markdown", ".txt", ".log", ".rst", ".csv", ".docx", ".pdf"]);
const RAG_SKIP_DIRS = new Set(["sessions", "session-snapshots", "rag"]);
const RAG_MAX_FILES = 800;
const RAG_MAX_FILE_BYTES = 1024 * 1024;
const RAG_MAX_CHUNKS = 8000;
const RAG_CHUNK_CHARS = 560;

const rag = { ready: false, loading: null, chunks: [], files: {}, builtAt: 0, df: new Map(), avgLen: 0, checkedAt: 0 };

/** 中英混排的粗糙分词：英文按词，中文按 bigram */
function ragTerms(text) {
  const s = String(text ?? "").toLowerCase();
  const out = [];
  const latin = s.match(/[a-z0-9_]{2,}/g) || [];
  for (const w of latin) out.push(w);
  const cjk = s.replace(/[^\u4e00-\u9fa5]+/g, " ");
  for (const seg of cjk.split(/\s+/)) {
    if (seg.length < 2) continue;
    for (let i = 0; i + 1 < seg.length; i++) out.push(seg.slice(i, i + 2));
  }
  return out;
}

function ragChunkText(text) {
  const paras = String(text).replace(/\r\n/g, "\n").split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
  const chunks = [];
  let buf = "";
  const flush = () => { if (buf) { chunks.push(buf); buf = ""; } };
  for (const p of paras) {
    if (p.length > RAG_CHUNK_CHARS) {
      flush();
      const step = RAG_CHUNK_CHARS - 60;
      for (let i = 0; i < p.length; i += step) {
        chunks.push(p.slice(i, i + RAG_CHUNK_CHARS));
        if (i + RAG_CHUNK_CHARS >= p.length) break;
      }
      continue;
    }
    if (buf && buf.length + p.length + 2 > RAG_CHUNK_CHARS) flush();
    buf = buf ? buf + "\n\n" + p : p;
  }
  flush();
  return chunks.slice(0, 400);
}

function ragRebuildPostings() {
  const df = new Map();
  const chunks = [];
  for (const c of rag.chunks) {
    const tf = new Map();
    for (const t of ragTerms(c.text)) tf.set(t, (tf.get(t) || 0) + 1);
    for (const t of tf.keys()) df.set(t, (df.get(t) || 0) + 1);
    chunks.push({ file: c.file, text: c.text, tf, len: Math.max(1, c.text.length) });
  }
  rag.chunks = chunks;
  rag.df = df;
  rag.avgLen = chunks.length ? chunks.reduce((a, c) => a + c.len, 0) / chunks.length : 0;
}

async function ragWalk() {
  const out = [];
  const walk = async (dir, rel, depth) => {
    if (depth > 4 || out.length >= RAG_MAX_FILES) return;
    let items = [];
    try { items = await readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const it of items) {
      if (out.length >= RAG_MAX_FILES) return;
      if (it.name.startsWith(".")) continue;
      const full = path.join(dir, it.name);
      const r = rel ? rel + "/" + it.name : it.name;
      if (it.isDirectory()) {
        if (RAG_SKIP_DIRS.has(it.name)) continue;
        await walk(full, r, depth + 1);
        continue;
      }
      if (!it.isFile()) continue;
      if (!RAG_EXTS.has(path.extname(it.name).toLowerCase())) continue;
      let st;
      try { st = await stat(full); } catch { continue; }
      if (st.size > RAG_MAX_FILE_BYTES) continue;
      out.push({ rel: r, full, size: st.size, mtimeMs: Math.round(st.mtimeMs) });
    }
  };
  await walk(WORKSPACE, "", 0);
  return out;
}

async function ragLoadPersisted() {
  if (rag.ready) return;
  try {
    const j = JSON.parse(await readFile(RAG_INDEX, "utf8"));
    if (Array.isArray(j.chunks) && j.files) {
      rag.chunks = j.chunks.map((c) => ({ file: String(c.file || ""), text: String(c.text || "") })).filter((c) => c.file && c.text);
      rag.files = j.files || {};
      rag.builtAt = Number(j.builtAt) || 0;
      ragRebuildPostings();
    }
  } catch {}
  rag.ready = true;
}

async function ragSave() {
  try {
    await mkdir(RAG_DIR, { recursive: true });
    const body = {
      version: 1,
      builtAt: rag.builtAt,
      files: rag.files,
      chunks: rag.chunks.map((c) => ({ file: c.file, text: c.text })),
    };
    const text = JSON.stringify(body);
    await writeFile(RAG_INDEX + ".tmp", text, "utf8");
    await rename(RAG_INDEX + ".tmp", RAG_INDEX).catch(async () => { await writeFile(RAG_INDEX, text, "utf8").catch(() => {}); });
  } catch (e) {
    log("文档索引写盘失败:", e?.message ?? e);
  }
}

/** 增量同步：没变的文件直接复用旧片段，省掉重复切词 */
async function ragSync(force) {
  await ragLoadPersisted();
  const files = await ragWalk();
  const prevFiles = rag.files || {};
  const byFile = new Map();
  if (!force) {
    for (const c of rag.chunks) {
      if (!byFile.has(c.file)) byFile.set(c.file, []);
      byFile.get(c.file).push(c);
    }
  }
  const next = {};
  const chunks = [];
  let changed = Boolean(force);
  for (const f of files) {
    const prev = prevFiles[f.rel];
    const reuse = !force && prev && prev.size === f.size && prev.mtimeMs === f.mtimeMs && byFile.has(f.rel);
    if (reuse) {
      for (const c of byFile.get(f.rel)) chunks.push(c);
      next[f.rel] = prev;
      continue;
    }
    try {
      const ext = path.extname(f.rel).toLowerCase();
      let text;
      if (ext === ".pdf" || ext === ".docx") {
        // 二进制文档：先抽成纯文本；抽不出来就跳过（别把二进制当文本塞进索引）
        text = extractTextBuffer(await readFile(f.full), ext) || "";
        if (!text.trim()) continue;
      } else {
        text = await readFile(f.full, "utf8");
        if (text.includes("\u0000")) continue; // 二进制冒充文本，跳过
      }
      const parts = ragChunkText(text);
      for (const t of parts) chunks.push({ file: f.rel, text: t });
      next[f.rel] = { size: f.size, mtimeMs: f.mtimeMs };
      changed = true;
    } catch {
      changed = true;
    }
  }
  if (Object.keys(prevFiles).length !== Object.keys(next).length) changed = true;
  rag.files = next;
  rag.chunks = chunks.slice(0, RAG_MAX_CHUNKS);
  ragRebuildPostings();
  if (changed) rag.builtAt = Date.now();
  rag.checkedAt = Date.now();
  if (changed) await ragSave();
  return { changed, files: Object.keys(next).length, chunks: rag.chunks.length };
}

function ragEnsure(force = false) {
  if (rag.loading) return rag.loading;
  const fresh = !force && rag.ready && Date.now() - rag.checkedAt < 60000;
  if (fresh) return Promise.resolve({ changed: false, files: Object.keys(rag.files).length, chunks: rag.chunks.length });
  rag.loading = ragSync(force)
    .catch((e) => { log("文档索引失败:", e?.message ?? e); return { changed: false, files: 0, chunks: 0 }; })
    .finally(() => { rag.loading = null; });
  return rag.loading;
}

function ragStatus() {
  return {
    files: Object.keys(rag.files || {}).length,
    chunks: (rag.chunks || []).length,
    builtAt: rag.builtAt || 0,
    dir: RAG_DIR,
    indexBytes: 0,
    exts: [...RAG_EXTS],
  };
}

/** BM25（k1=1.5, b=0.75）；同一个文件最多出 2 段，避免结果被一份文档占满 */
function ragSearch(query, k = 5) {
  const terms = [...new Set(ragTerms(query))];
  if (!terms.length || !rag.chunks.length) return [];
  const N = rag.chunks.length;
  const avg = rag.avgLen || 1;
  const k1 = 1.5;
  const b = 0.75;
  const scored = [];
  for (const c of rag.chunks) {
    let score = 0;
    for (const t of terms) {
      const f = c.tf.get(t) || 0;
      if (!f) continue;
      const df = rag.df.get(t) || 0;
      const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
      score += idf * (f * (k1 + 1)) / (f + k1 * (1 - b + b * (c.len / avg)));
    }
    if (score > 0) scored.push({ file: c.file, text: c.text, score });
  }
  scored.sort((a, b2) => b2.score - a.score);
  const perFile = new Map();
  const out = [];
  for (const r of scored) {
    const n = perFile.get(r.file) || 0;
    if (n >= 2) continue;
    perFile.set(r.file, n + 1);
    out.push(r);
    if (out.length >= k) break;
  }
  return out;
}

/**
 * 只允许数字、运算符、小数点、括号和空白的表达式求值。
 * 白名单里没有任何字母/下划线/方括号，因此不可能注入代码。
 */
function safeEval(expr) {
  const s = String(expr ?? "").trim();
  if (!s) throw new Error("表达式为空");
  if (s.length > 200) throw new Error("表达式过长");
  if (!/^[0-9+\-*/%.() \t]+$/.test(s)) throw new Error("表达式含非法字符（只允许数字和 + - * / % ** ( )）");
  // eslint-disable-next-line no-new-func
  const v = Function(`"use strict"; return (${s});`)();
  if (typeof v !== "number" || !Number.isFinite(v)) throw new Error("结果不是有限数值");
  return v;
}

// ---------------------------------------------------------------- 联网工具（搜索 / 抓取）
/**
 * 两条实测结论决定了这里怎么写：
 *
 * 1) **百度按 UA 拦人，不是按 IP**。同一个 IP 下桌面 Chrome UA 拿到 1438 字节的
 *    「百度安全验证」页，换成移动 Chrome UA 就是 1.85MB 正常结果。所以百度一律走
 *    m.baidu.com + 移动 UA。
 * 2) 百度移动版**没有可直接抓的 href**：标题在 `<h3 class="cosc-title">`，真实地址
 *    藏在页面属性里编码过的 JSON（`dataUrl&quot;:&quot;https://…&quot;`）。实测一页能取到
 *    8 个标题 / 7 个地址，按出现顺序配对，缺地址的条目明确标出来。
 *
 * Bing 反而规整：10 个 `b_algo` 块，title/url/snippet 都好取，作为回落引擎。
 */
const WEB_UA_DESKTOP =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const WEB_UA_MOBILE =
  "Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";
const WEB_TIMEOUT_MS = Number(process.env.WEB_TIMEOUT_MS ?? 12000);
const WEB_MAX_BYTES = Number(process.env.WEB_MAX_BYTES ?? 2 * 1024 * 1024);
const WEB_TEXT_LIMIT = Number(process.env.WEB_TEXT_LIMIT ?? 6000);
const WEB_RESULT_LIMIT = Number(process.env.WEB_RESULT_LIMIT ?? 8);

/** 从 Content-Type 或页面头部猜字符集；百度偶尔是 gbk */
function decodeBody(buf, contentType) {
  let charset = (String(contentType).match(/charset=([\w-]+)/i) || [])[1] || "";
  if (!charset) {
    const head = buf.subarray(0, 2048).toString("latin1");
    charset = (head.match(/charset=["']?([\w-]+)/i) || [])[1] || "utf-8";
  }
  try {
    return new TextDecoder(charset.toLowerCase()).decode(buf);
  } catch {
    return buf.toString("utf8");
  }
}

/** 私网 / 本机地址一律拒绝，避免模型被诱导去探内网 */
function isPrivateHost(hostRaw) {
  const h = String(hostRaw ?? "").toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!h) return true;
  if (h === "localhost" || h === "::1" || h === "0.0.0.0") return true;
  if (/\.(local|internal|localhost|lan|home)$/.test(h)) return true;
  if (/^127\./.test(h) || /^10\./.test(h) || /^0\./.test(h)) return true;
  if (/^192\.168\./.test(h)) return true;
  if (/^169\.254\./.test(h)) return true;
  const m = h.match(/^172\.(\d{1,3})\./);
  if (m) {
    const n = Number(m[1]);
    if (n >= 16 && n <= 31) return true;
  }
  return false;
}

/** 只允许 http/https，且拒绝私网主机 */
function checkUrl(raw) {
  let u;
  try {
    u = new URL(String(raw ?? "").trim());
  } catch {
    throw new Error("网址不合法");
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("只支持 http/https");
  if (isPrivateHost(u.hostname)) throw new Error("拒绝访问本机/内网地址");
  return u;
}

/** 手动跟随跳转，每一跳都重新做私网校验（否则 302 就能绕过） */
async function fetchPage(rawUrl, { mobile = false, maxBytes = WEB_MAX_BYTES } = {}) {
  let url = checkUrl(rawUrl).toString();
  const ua = mobile ? WEB_UA_MOBILE : WEB_UA_DESKTOP;
  for (let hop = 0; hop < 4; hop += 1) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), WEB_TIMEOUT_MS);
    let r;
    try {
      r = await fetch(url, {
        headers: {
          "user-agent": ua,
          accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
        },
        redirect: "manual",
        signal: ctrl.signal,
      });
    } catch (err) {
      clearTimeout(timer);
      const msg = String(err?.message ?? err);
      throw new Error(/abort/i.test(msg) ? "请求超时" : `请求失败：${msg}`);
    }
    clearTimeout(timer);

    if (r.status >= 300 && r.status < 400) {
      const loc = r.headers.get("location");
      if (!loc) throw new Error(`跳转没有 Location（HTTP ${r.status}）`);
      url = checkUrl(new URL(loc, url).toString()).toString();
      continue;
    }
    const buf = Buffer.from(await r.arrayBuffer());
    const slice = buf.length > maxBytes ? buf.subarray(0, maxBytes) : buf;
    const contentType = r.headers.get("content-type") || "";
    return {
      status: r.status,
      url,
      contentType,
      bytes: buf.length,
      truncated: buf.length > maxBytes,
      text: decodeBody(slice, contentType),
    };
  }
  throw new Error("跳转次数过多");
}

/** 去标签取正文，保留段落换行；脚本样式注释一律丢掉 */
function htmlToText(html) {
  return String(html ?? "")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|h[1-6]|tr|section|article)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    // 数字实体必须解：Bing 的标题里用 &#183; 表示「·」，不解码就会原样显示给用户
    .replace(/&#(\d{1,6});/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]{1,5});/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/&[a-z]+;/gi, " ")
    .replace(/[ \t\u00a0]+/g, " ")
    .replace(/\n\s*\n+/g, "\n")
    .trim();
}

function stripTags(s) {
  return htmlToText(String(s ?? "").replace(/<!--[\s\S]*?-->/g, "")).replace(/\s+/g, " ").trim();
}

/** 百度：移动 UA + m.baidu.com；标题与 dataUrl 按出现顺序配对 */
async function searchBaidu(query, limit) {
  const url = `https://m.baidu.com/s?word=${encodeURIComponent(query)}`;
  const page = await fetchPage(url, { mobile: true });
  if (page.bytes < 20000 || /百度安全验证|wappass\.baidu\.com\/passport/.test(page.text)) {
    throw new Error("百度返回安全验证页（反爬）");
  }
  const html = page.text;

  // 标题：<h3 class="...cosc-title...">
  const titles = [];
  const h3Re = /<h3[^>]*class="[^"]*cosc-title[^"]*"[^>]*>([\s\S]{0,400}?)<\/h3>/g;
  let m;
  while ((m = h3Re.exec(html)) !== null) {
    const text = stripTags(m[1].replace(/<!--[\s\S]*?-->/g, ""));
    if (text) titles.push({ title: text, index: m.index });
  }
  // 真实地址：属性里编码过的 JSON
  const urls = [];
  const uRe = /dataUrl&quot;:&quot;(https?:\/\/[^&]{6,300}?)&quot;/g;
  while ((m = uRe.exec(html)) !== null) urls.push({ url: m[1], index: m.index });

  const results = [];
  let used = 0;
  for (const t of titles) {
    // 取「在标题之前、且还没被用过」的最后一个地址
    let pick = null;
    for (let i = urls.length - 1; i >= 0; i -= 1) {
      if (urls[i].index < t.index && i >= used) {
        pick = urls[i];
        used = i + 1;
        break;
      }
    }
    results.push({
      title: t.title,
      url: pick ? pick.url : "",
      ...(pick ? {} : { note: "该条没有可直接访问的地址" }),
    });
    if (results.length >= limit) break;
  }
  if (!results.length) throw new Error("百度没有解析出结果（页面结构可能变了）");
  return { engine: "baidu", query, results };
}

/** Bing：结构规整，按 b_algo 块取 h2/a 与摘要 */
async function searchBing(query, limit) {
  const url = `https://www.bing.com/search?q=${encodeURIComponent(query)}&setlang=zh-CN&count=10`;
  const page = await fetchPage(url);
  const html = page.text;
  const blocks = html.split(/<li class="b_algo"/).slice(1);
  const results = [];
  for (const b of blocks) {
    const a = b.match(/<h2[^>]*>\s*<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/);
    if (!a) continue;
    const link = a[1];
    if (/bing\.com|go\.microsoft\.com|microsofttranslator/.test(link)) continue;
    const title = stripTags(a[2]);
    const cap = b.match(/<p[^>]*class="[^"]*b_lineclamp[^"]*"[^>]*>([\s\S]*?)<\/p>/)
      || b.match(/<div[^>]*class="[^"]*b_caption[^"]*"[^>]*>([\s\S]*?)<\/div>/);
    const snippet = cap ? stripTags(cap[1]).slice(0, 300) : "";
    if (!title) continue;
    results.push({ title, url: link, snippet });
    if (results.length >= limit) break;
  }
  if (!results.length) throw new Error("Bing 没有解析出结果（页面结构可能变了）");
  return { engine: "bing", query, results };
}

/**
 * 搜索入口：中文查询优先百度，被反爬挡下来就自动回落 Bing，并把回落原因写进结果，
 * 让模型和用户都知道「这次结果来自谁、为什么换人」。
 */
async function webSearch(query, enginePref) {
  const q = String(query ?? "").trim().slice(0, 200);
  if (!q) throw new Error("查询词为空");
  const limit = WEB_RESULT_LIMIT;
  const pref = String(enginePref ?? "auto").toLowerCase();
  const chinese = /[\u4e00-\u9fa5]/.test(q);
  const order = pref === "bing"
    ? ["bing"]
    : pref === "baidu"
      ? ["baidu"]
      : chinese
        ? ["baidu", "bing"]
        : ["bing", "baidu"];

  const tried = [];
  for (const engine of order) {
    try {
      const out = engine === "baidu" ? await searchBaidu(q, limit) : await searchBing(q, limit);
      return {
        ...out,
        ...(tried.length ? { fallbackFrom: tried.join("、"), fallbackReason: "前一个引擎被反爬拦截或没解析出结果" } : {}),
      };
    } catch (err) {
      tried.push(`${engine}（${String(err?.message ?? err)}）`);
    }
  }
  throw new Error(`搜索失败：${tried.join("；")}`);
}

/** 抓网页正文 */
async function fetchUrlText(rawUrl) {
  const page = await fetchPage(rawUrl, { mobile: false, maxBytes: WEB_MAX_BYTES });
  if (page.status >= 400) throw new Error(`HTTP ${page.status}`);
  const ct = String(page.contentType).toLowerCase();
  const isText = !ct || /text\/|json|xml|xhtml|javascript/.test(ct);
  const raw = isText ? page.text : "";
  const title = (raw.match(/<title[^>]*>([\s\S]{0,300}?)<\/title>/i) || [])[1];
  const body = /html|xml/.test(ct) || /<html/i.test(raw) ? htmlToText(raw) : raw.trim();
  const text = body.slice(0, WEB_TEXT_LIMIT);
  return {
    url: page.url,
    status: page.status,
    title: title ? stripTags(title) : "",
    contentType: ct || "未知",
    bytes: page.bytes,
    truncated: page.truncated || body.length > WEB_TEXT_LIMIT,
    chars: text.length,
    text,
    ...(isText ? {} : { note: "不是文本类内容，未提取正文" }),
  };
}

/**
 * 工具的纯数据注册表。
 *
 * 为什么不再用 `defineChatSessionFunction`：那套要 node-llama-cpp 从 jinja 模板里
 * **探测**出函数调用语法才算数，探不到就把 functions 静默丢掉
 * （`_requireFunctionCallSettingsExtraction` 默认 false），模型于是自己吐出
 * <tool_call> 文本，而没人解析——这就是工具调用一直失效的根因。
 *
 * 现在改成自己定协议：系统提示里给工具清单与格式，模型输出 <tool_call> 块，
 * 我们自己解析、执行、以 <tool_response> 回填，再让它续答。格式完全可控，
 * 也不依赖任何模板探测结果。
 */
// ---------------------------------------------------------------- 插件
/**
 * 插件 = plugins\ 目录下的一个 .mjs 文件，导出：
 *   export const name = "工具名";              // 必填，字母/下划线开头
 *   export const description = "什么时候用";     // 必填，模型靠它决定调不调
 *   export const params = { type:"object", properties:{...} };  // 可选
 *   export async function run(args, ctx) { return 任意可 JSON 化的结果; }
 *
 * 加载后会和内置工具一起出现在系统提示里，模型能直接调用；
 * 改文件即热重载（fs.watch 防抖 400ms），不用重启服务。
 *
 * 注意：插件在主进程里跑，拥有和本程序一样的权限。只放你自己信得过的插件。
 */
const PLUGIN_DIR = process.env.PLUGIN_DIR ?? path.join(HERE, "..", "plugins");
/** 启用/禁用状态存 workspace\plugins.json：只记被禁用的文件名，新增插件默认启用 */
const PLUGIN_CONFIG = path.join(WORKSPACE, "plugins.json");
const pluginState = { items: [], loadedAt: 0 };
let pluginWatcher = null;
let pluginWatchTimer = null;

async function readPluginConfig() {
  try {
    const j = JSON.parse(await readFile(PLUGIN_CONFIG, "utf8"));
    return { disabled: Array.isArray(j.disabled) ? j.disabled.map(String) : [] };
  } catch {
    return { disabled: [] };
  }
}

async function writePluginConfig(cfg) {
  await mkdir(WORKSPACE, { recursive: true });
  await writeFile(PLUGIN_CONFIG, JSON.stringify({ disabled: cfg.disabled || [] }, null, 2), "utf8");
}

async function loadPlugins() {
  const items = [];
  let files = [];
  try {
    await mkdir(PLUGIN_DIR, { recursive: true });
    files = (await readdir(PLUGIN_DIR)).filter((f) => /\.(mjs|js)$/i.test(f));
  } catch {
    pluginState.items = [];
    pluginState.loadedAt = Date.now();
    return pluginState;
  }
  const cfg = await readPluginConfig();
  for (const file of files.sort()) {
    const full = path.join(PLUGIN_DIR, file);
    if (cfg.disabled.includes(file)) {
      // 禁用的插件不 import、不注册，但要在列表里看得见，用户才能再打开
      items.push({ file, name: file.replace(/\.(mjs|js)$/i, ""), ok: true, disabled: true, description: "已禁用", params: { type: "object", properties: {} } });
      continue;
    }
    try {
      // 带时间戳导入：同一路径重复 import 会命中模块缓存，热重载就失效了
      const mod = await import(pathToFileURL(full).href + "?t=" + Date.now());
      const def = (mod && mod.default && mod.default.name) ? mod.default : mod;
      const rawName = String(def?.name ?? "");
      if (!rawName) throw new Error("没有导出 name");
      if (typeof def.run !== "function") throw new Error("没有导出 run 函数");
      const name = rawName.replace(/[^A-Za-z0-9_]/g, "_").slice(0, 40);
      if (!/^[A-Za-z_]/.test(name)) throw new Error("name 必须以字母或下划线开头");
      items.push({
        file,
        name,
        ok: true,
        description: String(def.description ?? "（未写说明）"),
        params: def.params ?? { type: "object", properties: {} },
        run: (args, ctx) => def.run(args, ctx),
      });
    } catch (e) {
      items.push({ file, name: file, ok: false, error: String(e?.message ?? e) });
      log(`插件加载失败 ${file}: ${e?.message ?? e}`);
    }
  }
  // 重名就加后缀，避免两个插件互相顶掉
  const seen = new Set();
  for (const it of items) {
    if (!it.ok) continue;
    while (seen.has(it.name)) it.name += "_2";
    seen.add(it.name);
  }
  pluginState.items = items;
  pluginState.loadedAt = Date.now();
  const bad = items.filter((x) => !x.ok).length;
  const off = items.filter((x) => x.disabled).length;
  log(`插件：${items.length - bad - off} 个可用${off ? `，${off} 个已禁用` : ""}${bad ? `，${bad} 个失败` : ""}（${PLUGIN_DIR}）`);
  return pluginState;
}

function activePlugins() {
  return pluginState.items.filter((x) => x.ok && !x.disabled);
}

function watchPlugins() {
  try {
    if (pluginWatcher) pluginWatcher.close();
    pluginWatcher = watch(PLUGIN_DIR, { persistent: false }, () => {
      if (pluginWatchTimer) clearTimeout(pluginWatchTimer);
      pluginWatchTimer = setTimeout(() => {
        loadPlugins().catch(() => {});
      }, 400);
    });
  } catch {}
}

/** 给插件用的上下文：目录、日志，够写大部分工具了 */
function pluginContext() {
  return { workspace: WORKSPACE, modelDir: MODEL_DIR, log };
}

function buildToolRegistry(journal, onCall, options = {}) {
  const record = async (name, args, fn) => {
    const t0 = Date.now();
    let result;
    try {
      result = await fn();
    } catch (err) {
      result = { error: String(err?.message ?? err) };
    }
    const entry = { name, args, result, ms: Date.now() - t0 };
    journal.push(entry);
    try {
      onCall?.(entry);
    } catch {}
    return entry;
  };

  const defs = [
    {
      name: "get_current_time",
      description: "获取当前本地日期、时间、星期。问时间/日期/星期必须调用，不要凭记忆回答。",
      params: { type: "object", properties: {} },
      run: () =>
        record("get_current_time", {}, () => {
          const now = new Date();
          return {
            localTime: now.toLocaleString("zh-CN", { hour12: false }),
            iso: now.toISOString(),
            weekday: now.toLocaleDateString("zh-CN", { weekday: "long" }),
          };
        }),
    },
    {
      name: "calculate",
      description: "精确计算数学表达式（+ - * / % ** 括号）。涉及数值计算必须调用，不要心算。",
      params: {
        type: "object",
        properties: { expression: { type: "string", description: "要计算的数学表达式，例如 (1234*56)+78" } },
        required: ["expression"],
      },
      run: (args) => {
        const expression = String(args?.expression ?? "");
        return record("calculate", { expression }, () => ({ expression, value: safeEval(expression) }));
      },
    },
    {
      name: "list_local_models",
      description: "列出本机已下载的可用模型文件及其大小（GB）。",
      params: { type: "object", properties: {} },
      run: () =>
        record("list_local_models", {}, async () => {
          const ms = await scanModels();
          return { count: ms.length, models: ms.map((m) => ({ file: m.file, sizeGB: m.sizeGB })) };
        }),
    },
    {
      name: "read_workspace_file",
      description: "只读：读取 workspace 根目录下的文本文件（只接受文件名，不带目录）。查看内容用它，不要用 write_workspace_file。",
      params: {
        type: "object",
        properties: {
          name: { type: "string", description: "文件名，例如 note.txt" },
          path: { type: "string", description: "同 name（两种字段名都接受）" },
        },
        required: [],
      },
      run: (args) => {
        const name = String(args?.name ?? args?.path ?? "");
        return record("read_workspace_file", { name }, async () => {
          if (!name || name.includes("/") || name.includes("\\") || name.includes("..")) {
            throw new Error("非法文件名");
          }
          const full = path.join(WORKSPACE, name);
          const st = await stat(full);
          if (!st.isFile()) throw new Error("不是文件");
          if (st.size > 256 * 1024) throw new Error("文件超过 256KB，拒绝读取");
          const text = await readFile(full, "utf8");
          return { name, sizeBytes: st.size, content: text.slice(0, 8000) };
        });
      },
    },
    {
      name: "list_workspace_files",
      description: "列出 workspace 下的文件与子目录（相对路径）。",
      params: { type: "object", properties: { dir: { type: "string", description: "子目录，留空列根目录" } }, required: [] },
      run: (args) =>
        record("list_workspace_files", { dir: String(args?.dir ?? "") }, async () => {
          const r = await wsList(String(args?.dir ?? ""));
          return { dir: r.dir, entries: r.entries.map((e) => ({ name: e.name, path: e.path, dir: e.dir, size: e.size })) };
        }),
    },
    {
      name: "write_workspace_file",
      description: "新建或覆盖 workspace 下的文本文件（相对路径，最大 256KB）。只在需要保存结果时用；查看内容用 read_workspace_file。",
      params: {
        type: "object",
        properties: { path: { type: "string", description: "相对路径，例如 notes/todo.md" }, content: { type: "string" } },
        required: ["path", "content"],
      },
      run: (args) =>
        record("write_workspace_file", { path: String(args?.path ?? "") }, async () => {
          const content = String(args?.content ?? "");
          if (Buffer.byteLength(content) > 256 * 1024) throw new Error("内容超过 256KB");
          return await wsSave(String(args?.path ?? ""), content);
        }),
    },
    {
      name: "run_code",
      description: "在本机运行代码（javascript/python/c/cpp/java/go/rust），返回 stdout/stderr 与退出码；10 秒超时、64KB 输出上限。",
      params: {
        type: "object",
        properties: {
          language: { type: "string", description: "语言：javascript / python / c / cpp / java / go / rust" },
          code: { type: "string", description: "完整源码" },
        },
        required: ["language", "code"],
      },
      run: (args) =>
        record("run_code", { language: String(args?.language ?? "") }, async () => {
          const alias = { js: "javascript", node: "javascript", py: "python", "c++": "cpp", cxx: "cpp", golang: "go", rs: "rust" };
          const key = String(args?.language ?? "").toLowerCase().trim();
          const lang = alias[key] || key;
          const supported = new Set(["javascript", "python", "c", "cpp", "java", "go", "rust"]);
          if (!supported.has(lang)) throw new Error("不支持的语言：" + key);
          const r = await runCode(lang, String(args?.code ?? ""));
          return {
            exitCode: r.code,
            stdout: String(r.stdout ?? "").slice(0, 4000),
            stderr: String(r.stderr ?? "").slice(0, 2000),
            timedOut: !!r.timedOut,
            ms: r.ms,
          };
        }),
    },
    {
      name: "search_documents",
      description:
        "检索 workspace 文档（md/txt/log/csv/docx/pdf），按相关度返回片段与出处；问「资料里怎么说」时先调用它，拿到文件名可用 read_workspace_file 读全文。",
      params: {
        type: "object",
        properties: {
          query: { type: "string", description: "要检索的关键词或短句，中文英文都行" },
          k: { type: "number", description: "返回几段，默认 5，最多 8" },
        },
        required: ["query"],
      },
      run: (args) =>
        record("search_documents", { query: String(args?.query ?? "") }, async () => {
          const q = String(args?.query ?? "").trim();
          if (!q) throw new Error("query 不能为空");
          await ragEnsure();
          const k = Math.min(8, Math.max(1, Number(args?.k) || 5));
          const hits = ragSearch(q, k);
          if (!hits.length) {
            return { query: q, hits: [], note: "文档里没有匹配内容；可以换关键词，或如实说没找到" };
          }
          return {
            query: q,
            count: hits.length,
            hits: hits.map((h) => ({ file: h.file, score: Math.round(h.score * 100) / 100, text: h.text.slice(0, 500) })),
          };
        }),
    },
  ];

  // 联网工具默认不注册：关着的时候模型连"有搜索"都不知道，不会去编
  if (options.web) {
    defs.push(
      {
        name: "web_search",
        description:
          "联网搜索网页（中文优先百度，被拦自动回落 Bing），返回标题、地址与摘要。",
        params: {
          type: "object",
          properties: {
            query: { type: "string", description: "搜索关键词，尽量具体" },
            engine: { type: "string", description: "可选：baidu / bing / auto，默认 auto" },
          },
          required: ["query"],
        },
        run: (args) => {
          const query = String(args?.query ?? "");
          const engine = String(args?.engine ?? "auto");
          return record("web_search", { query, engine }, () => webSearch(query, engine));
        },
      },
      {
        name: "fetch_url",
        description:
          "读取网页正文（已去标签）。只支持 http/https，拒绝本机与内网地址。",
        params: {
          type: "object",
          properties: { url: { type: "string", description: "完整网址，必须以 http:// 或 https:// 开头" } },
          required: ["url"],
        },
        run: (args) => {
          const url = String(args?.url ?? "");
          return record("fetch_url", { url }, () => fetchUrlText(url));
        },
      },
    );
  }

  // 插件工具：和内置的用同一套 record()，所以界面上的卡片、耗时、journal 表现完全一致
  for (const plugin of activePlugins()) {
    if (defs.some((d) => d.name === plugin.name)) continue;
    defs.push({
      name: plugin.name,
      description: plugin.description,
      params: plugin.params,
      run: (args) => record(plugin.name, args ?? {}, () => plugin.run(args ?? {}, pluginContext())),
    });
  }

  const byName = new Map(defs.map((d) => [d.name, d]));
  return {
    defs,
    /** 拼成塞进系统提示的说明书 */
    describe() {
      // 只列参数名、不列参数说明：这段会拼进系统提示、每轮都要预填充一次。
      // 参数含义模型从工具名与描述基本能推出来，省下的 token 直接换成首字延迟
      //（2026-11-15 实测：工具说明 ~680 token，在这台核显上约 8 秒预填充）。
      return defs
        .map((d) => {
          const props = (d.params && d.params.properties) || {};
          const keys = Object.keys(props);
          const args = keys.length ? keys.join("、") : "无";
          return "- " + d.name + "（参数：" + args + "）：" + d.description;
        })
        .join("\n");
    },
    run(name, args) {
      const d = byName.get(name);
      if (!d) {
        // 明确列出「现在到底有哪些工具」：模型凭训练记忆瞎猜工具名时，
        // 只有这句能把它拉回来，否则它会顺着猜测继续编结果
        return record(name, args ?? {}, async () => ({
          error: `没有这个工具：${name}`,
          availableTools: defs.map((x) => x.name).join("、"),
          hint: "只能使用 availableTools 里的工具。如果确实需要联网或别能力，请如实告诉用户当前没有这个工具，不要编造结果。",
        }));
      }
      return d.run(args ?? {});
    },
  };
}

/** 一轮对话里最多允许几次「工具往返」，防止模型来回刷 */
const TOOL_ROUND_LIMIT = Math.max(1, Number(process.env.TOOL_ROUNDS ?? 4));

function buildToolInstructions(registry) {
  // 这段每轮都进系统提示、都要预填充。保持「格式 + 硬规则」够用即可，别写成长文。
  return [
    "需要未知信息或精确计算时调用本机工具。可用工具：",
    registry.describe(),
    "",
    "需要时只输出一个调用块，前面不要解释：",
    "<tool_call>",
    '{"name":"工具名","arguments":{}}',
    "</tool_call>",
    "我用 <tool_response> 回结果；拿到后直接回答，不要复述 JSON、不要编造。",
    "时间/日期/数值计算/文件与模型列表一律用工具；读文件用 read_workspace_file，只在要保存时用 write_workspace_file。",
  ].join("\n");
}

/** 从模型输出里抽出所有 <tool_call> 块；JSON 坏了就退一步截首尾花括号再试 */
function parseToolCalls(text) {
  const src = String(text ?? "");
  const calls = [];
  // 也接受「没有闭合标签」的块：模型在调用块中间被 max_tokens 截断时就是这种
  const re = /<tool_call>([\s\S]*?)(?:<\/tool_call>|$)/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    let obj = null;
    const body = m[1].trim();
    try {
      obj = JSON.parse(body);
    } catch {
      const s = body.indexOf("{");
      const e = body.lastIndexOf("}");
      if (s >= 0 && e > s) {
        try {
          obj = JSON.parse(body.slice(s, e + 1));
        } catch {}
      }
    }
    if (obj && obj.name) {
      const args = obj.arguments ?? obj.params ?? obj.args ?? {};
      calls.push({ name: String(obj.name), args: typeof args === "string" ? safeJson(args) : args });
    }
  }
  return calls;
}

function safeJson(s) {
  try {
    return JSON.parse(s);
  } catch {
    return {};
  }
}

/** 给用户看的正文里不该出现原始调用块 */
function stripToolCalls(text) {
  return String(text ?? "")
    .replace(/<tool_call>[\s\S]*?(?:<\/tool_call>|$)/g, "")
    .replace(/<tool_response>[\s\S]*?<\/tool_response>/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * 工具模式的流式正文过滤器：正文里一旦出现 <tool_call> 块，必须整块扣住不外发
 * （标记可能被 tokenizer 拆成两半）。只把「确认不可能是标记前缀」的片段交给 onText；
 * 一轮结束时 finish() 放出尾巴，未闭合的调用块直接丢弃（本来就不该给用户看）。
 */
const TOOL_OPEN_TAG = "<tool_call>";
const TOOL_CLOSE_TAG = "</tool_call>";
function createToolCallScrubber(onText) {
  let buf = "";
  let inCall = false;
  const push = (t) => {
    if (t) onText(t);
  };
  return {
    feed(text) {
      buf += text;
      for (;;) {
        if (inCall) {
          const i = buf.indexOf(TOOL_CLOSE_TAG);
          if (i < 0) {
            // 调用块的参数可能很长，留一点尾巴足够认出闭合标签即可
            if (buf.length > 4096) buf = buf.slice(-64);
            return;
          }
          buf = buf.slice(i + TOOL_CLOSE_TAG.length);
          inCall = false;
          continue;
        }
        const i = buf.indexOf(TOOL_OPEN_TAG);
        if (i >= 0) {
          push(buf.slice(0, i));
          buf = buf.slice(i + TOOL_OPEN_TAG.length);
          inCall = true;
          continue;
        }
        const hold = partialSuffixLen(buf, TOOL_OPEN_TAG);
        push(buf.slice(0, buf.length - hold));
        buf = buf.slice(buf.length - hold);
        return;
      }
    },
    finish() {
      if (!inCall) push(buf);
      buf = "";
      inCall = false;
    },
  };
}

// ---------------------------------------------------------------- 聊天
async function handleChat(payload, res) {
  if (!state.context) {
    return sendJson(res, 409, { error: { message: "当前没有已加载的模型，请先在界面上点「加载」" } });
  }
  const toolsEnabled = payload.tools === true;
  // 工具日志与实时推送：界面靠它证明"工具真的跑了"，而不是模型编造执行过
  const toolJournal = [];
  let emitTool = () => {};
  const webEnabled = payload.web === true;
  // 联网工具挂在"调用工具"之下：没有工具循环，光有搜索能力也没人会用
  const toolRegistry = toolsEnabled
    ? buildToolRegistry(toolJournal, (e) => emitTool(e), { web: webEnabled })
    : null;
  const messages = Array.isArray(payload.messages) ? payload.messages : [];
  let system =
    messages
      .filter((m) => m.role === "system")
      .map((m) => (typeof m.content === "string" ? m.content : ""))
      .join("\n")
      .trim() || DEFAULT_SYSTEM;
  // 工具说明书拼进系统提示：必须放在 sessionKey / initialHistory 之前，
  // 这样开关工具会让会话指纹变化、重建会话，而不是复用带旧提示的会话。
  if (toolRegistry) system = `${system}\n\n${buildToolInstructions(toolRegistry)}`;
  const history = toHistory(messages);
  const lastUser = history.filter((h) => h.type === "user").pop();
  if (!lastUser) return sendJson(res, 400, { error: { message: "缺少 user 消息" } });
  let priorHistory = history.slice(0, history.length - 1);

  const maxTokens = Number(payload.max_tokens ?? 1024);
  const temperature = Number(payload.temperature ?? 0.7);

  // 上下文预算：为系统提示、末条用户消息、生成长度和模板误差都留出空间。
  // 低估会撑爆上下文——实测会触发 Vulkan ErrorDeviceLost 并让进程退出，所以宁严勿松。
  {
    const ctxSize = state.contextSize || 8192;
    const reserve = 512;
    const fixedCost =
      tokenCount(state.model, system) + tokenCount(state.model, lastUser.text) + reserve;
    const available = ctxSize - maxTokens - fixedCost;
    if (available < 256) {
      return sendJson(res, 413, {
        error: {
          message:
            `上下文空间不足：上下文 ${ctxSize} tok − max_tokens ${maxTokens} − 固定开销约 ` +
            `${fixedCost} tok，历史已无可用空间。请调小 max_tokens 或换更大上下文。`,
        },
      });
    }
    const target = Math.floor(available * 0.9);
    const { kept, dropped, remaining } = trimHistory(priorHistory, state.model, target);
    priorHistory = kept;
    if (dropped > 0) {
      log(`历史超预算（预算 ${target} tok），裁掉最老 ${dropped} 条，保留约 ${remaining} tok`);
    }
  }
  const modelId = state.file?.replace(/\.gguf$/i, "") ?? "local";
  const id = "chatcmpl-" + Math.random().toString(36).slice(2, 12);
  const created = Math.floor(Date.now() / 1000);

  // ---- 序列与常驻会话：KV 缓存能不能复用，全看这两件事 ----
  // 1) 序列必须一直活着——dispose 就等于把 KV 缓存和比对基准一起丢掉；
  // 2) 客户端回传的历史和上一轮会话已知的历史一致时，连 setChatHistory 都不做，
  //    直接在原会话上续问：库只会解码「新用户消息 + 模板尾巴」这几个 token。
  let persistent = false;
  let sequence = null;
  let meter = new TokenMeter();
  if (KV_REUSE && state.sequence) {
    sequence = state.sequence;
    meter = state.meter;
    persistent = true;
  } else {
    try {
      sequence = state.context.getSequence({ _tokenMeter: meter });
    } catch (err) {
      return sendJson(res, 503, { error: { message: `上下文序列暂时用尽，请稍后重试（${err.message}）` } });
    }
  }

  let released = false;
  const release = async () => {
    if (released) return;
    released = true;
    if (!persistent) {
      try {
        await sequence.dispose();
      } catch {}
    }
  };

  // 客户端断开（关窗口/刷新/断网）就中止生成，别让核显白跑满 max_tokens
  const ac = new AbortController();
  res.on("close", () => {
    if (!res.writableFinished) {
      log("客户端断开，中止生成");
      ac.abort();
    }
  });

  // 一个序列同时只能承载一个对话：先排队，免得两个请求互相踩 KV 缓存
  let releaseSlot = null;
  try {
    releaseSlot = await acquireChatSlot(ac.signal);
  } catch {
    log("请求在排队时被取消，直接放弃");
    return;
  }

  activeChats += 1;
  let session = null;
  try {
    // thinking=true 走"允许思考"的 wrapper；默认关闭思考（思考模型的空回复问题由它解决）
    const useThinking = payload.thinking === true;
    const chatWrapper = (useThinking ? state.wrapperThink : state.wrapperNoThink) ?? "auto";
    const key = sessionKeyOf({
      file: state.file,
      contextSize: state.contextSize,
      thinking: useThinking,
      tools: toolsEnabled,
      system,
    });
    const clientSig = historySignature(priorHistory);

    let resumed = false;
    if (persistent && state.session && state.sessionKey === key && state.sessionSig === clientSig) {
      session = state.session; // 命中：历史分毫未变，直接续问
      resumed = true;
    } else {
      if (persistent && state.session && state.sessionKey !== key) {
        // 换了模型/上下文/思考开关/系统提示：旧会话的模板上下文已经作废
        try {
          state.session.dispose();
        } catch {}
        state.session = null;
      }
      session = persistent ? state.session : null;
      if (!session) {
        session = new LlamaChatSession({
          contextSequence: sequence,
          chatWrapper,
          systemPrompt: system || undefined,
        });
        if (persistent) {
          state.session = session;
          state.sessionKey = key;
        }
      }
      if (priorHistory.length) {
        try {
          session.setChatHistory([...initialHistory(chatWrapper, system), ...priorHistory]);
        } catch (e) {
          log("setChatHistory 失败，忽略历史:", e.message);
        }
      } else {
        // 新会话：恢复成「只有系统提示」的初始状态
        try {
          session.resetChatHistory();
        } catch (e) {
          log("resetChatHistory 失败:", e.message);
        }
      }
      if (persistent) state.sessionSig = clientSig;
    }

    // 只把中止信号交给库；工具调用由我们自己的循环负责（见下方 toolsEnabled 分支）
    const toolOpts = { signal: ac.signal, stopOnAbortSignal: true };

    // ---- 计时 / 计量 ----
    // 一次请求拆成三段：预填充(首个 token 之前) / 工具执行 / 生成。
    // 关键作用：Agent 多轮调用时工具耗时混进总时长会拉低 tok/s，这里把它剔除。
    // KV 复用生效后 prefillMs 只包含「新增 token」的解码时间，首字延迟因此掉一个数量级。
    const t0 = Date.now();
    const meterBefore = meter.getState();
    const kvBefore = persistent ? sequence.nextTokenIndex : 0;
    const dbg = (tag) => {
      if (process.env.KV_DEBUG) log(`[kv] ${tag} +${Date.now() - t0}ms`);
    };
    dbg(`准备完成 resumed=${resumed} kv=${kvBefore}`);
    let ttftMs = null;
    const onToken = () => {
      if (ttftMs === null) {
        ttftMs = Date.now() - t0;
        dbg("首个 token");
      }
    };

    /**
     * 记下「这一轮结束后客户端应该带回的历史」的指纹。
     * 指纹覆盖 历史 + 本轮提问 + 本轮回复——正好等于客户端下一次发来的 priorHistory。
     * 只有「回复正文原样回到客户端」时才记；思考段、空回复兜底文案、被中止的半截内容
     * 客户端的下一轮历史都对不上，一律置空，下一轮老老实实重放历史（KV 仍按前缀复用）。
     */
    const commitSession = (text, trustworthy) => {
      if (!persistent) return;
      state.sessionSig =
        trustworthy && text
          ? historySignature([
              ...priorHistory,
              { type: "user", text: lastUser.text },
              { type: "model", response: [text] },
            ])
          : null;
    };

    const finishMetrics = () => {
      const st = meter.diff(meterBefore); // 本请求真正解码的 token（复用部分不在内）
      dbg("prompt 返回");
      const prefillTokens = st.usedInputTokens;
      const completionTokens = st.usedOutputTokens;
      // 完整提示长度：把模板渲染一遍再分词（含系统提示），与 prefillTokens 的差就是复用量
      const windowHistory = [
        ...initialHistory(chatWrapper, system),
        ...priorHistory,
        { type: "user", text: lastUser.text },
      ];
      const promptTokens = estimatePromptTokens(chatWrapper, windowHistory, state.model) ?? prefillTokens + kvBefore;
      const reusedTokens = Math.max(0, Math.min(kvBefore, promptTokens - prefillTokens));
      const totalMs = Date.now() - t0;
      const toolMs = toolJournal.reduce((sum, t) => sum + (Number(t.ms) || 0), 0);
      const prefillMs = ttftMs ?? totalMs;
      // ttft 没记到 = 一个 token 都没出：别拿 1ms 兜底去算速度（会得出几十万 tok/s）
      const genMs = ttftMs === null ? 0 : Math.max(0, totalMs - prefillMs - toolMs);
      return {
        promptTokens,
        // —— KV 缓存复用 ——
        prefillTokens, // 本次实际送去解码的输入 token
        reusedTokens, // 直接从 KV 缓存里复用的 token
        cacheHit: promptTokens > 0 ? +(reusedTokens / promptTokens).toFixed(3) : 0,
        resumed, // 是否命中「原会话续聊」
        completionTokens,
        totalTokens: promptTokens + completionTokens,
        // —— 计时明细（毫秒）——
        ttftMs: ttftMs ?? null,
        prefillMs,
        toolMs,
        genMs,
        totalMs,
        // —— 派生速度 ——
        tokPerSec: genMs > 0 ? +(completionTokens / (genMs / 1000)).toFixed(2) : 0,
        promptTokPerSec: prefillMs > 0 ? +(prefillTokens / (prefillMs / 1000)).toFixed(1) : 0,
        // —— 工具统计 ——
        toolCalls: toolJournal.length,
        rounds: toolJournal.length + 1,
      };
    };

    // ---------------------------------------------------------------- 工具调用（Agent 循环）
    //
    // 这条分支完全绕开 node-llama-cpp 的 functions 支持，自己跑「模型要工具 → 我们执行 →
    // 结果回填 → 模型续答」。库要从模板里探测函数调用语法，探不到就静默丢弃 functions，
    // 模型于是只吐一堆 <tool_call> 文本而没人解析——工具调用一直失效就是这么来的。
    //
    // 注意：这条分支不逐 token 流式。调用块的标记可能被拆在两个 token 之间，
    // 边流边滤会把 <tool_call> 漏给用户；改成「每轮跑完再一次性推正文」，正确性优先。
    if (toolsEnabled) {
      const streaming = payload.stream === true;
      let chunk = null;
      if (streaming) {
        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache",
          connection: "keep-alive",
        });
        chunk = (delta, finish = null, extra = undefined) =>
          res.write(
            `data: ${JSON.stringify({
              id,
              object: "chat.completion.chunk",
              created,
              model: modelId,
              choices: [{ index: 0, delta, finish_reason: finish }],
              ...(extra ?? {}),
            })}\n\n`,
          );
        chunk({ role: "assistant", content: "" });
        // 工具真正执行时立刻推给界面，证明"确实跑了"而不是模型编的
        emitTool = (t) => chunk({ tool: { name: t.name, args: t.args, result: t.result, ms: t.ms } });
      }

      let visible = "";
      let round = 0;
      let rawCallSeen = false;
      // 工具模式也边生成边显示（2026-11-15 修）：正文过 <tool_call> 过滤器后逐段外发，
      // 思考段走 reasoning_content。非流式请求保持原样，仍是一次性返回。
      let streamedChars = 0;
      const scrubber = streaming
        ? createToolCallScrubber((t) => {
            streamedChars += t.length;
            chunk({ content: t });
          })
        : null;
      const splitter = streaming
        ? createThoughtSplitter(
            (t) => chunk({ reasoning_content: t }),
            (t) => scrubber.feed(t),
          )
        : null;
      const promptTurn = async (text) => {
        if (!streaming) {
          return await session.prompt(text, { maxTokens, temperature, onToken, ...toolOpts });
        }
        const meta = await session.promptWithMeta(text, {
          maxTokens,
          temperature,
          // 计时用：首个 token 到达才算预填充结束。少了这个，单轮直接作答时
          // ttft 会在整段生成完之后才补记，生成时间被算进预填充，速度算出几十万 tok/s。
          onToken,
          ...toolOpts,
          onResponseChunk: (c) => {
            if (!c || !c.text) return;
            if (ttftMs === null) ttftMs = Date.now() - t0;
            if (c.segmentType === "thought") chunk({ reasoning_content: c.text });
            else splitter.feed(c.text);
          },
        });
        return meta.responseText ?? "";
      };
      let turnText = await promptTurn(lastUser.text);
      if (ttftMs === null) ttftMs = Date.now() - t0;
      if (/<tool_call>/i.test(turnText)) rawCallSeen = true;
      visible += stripToolCalls(turnText);

      while (round < TOOL_ROUND_LIMIT) {
        const calls = parseToolCalls(turnText);
        if (!calls.length) break;
        const feedback = [];
        for (const c of calls) {
          const entry = await toolRegistry.run(c.name, c.args);
          feedback.push(
            `<tool_response>\n${JSON.stringify({ name: c.name, result: entry.result })}\n</tool_response>`,
          );
        }
        round += 1;
        turnText = await promptTurn(feedback.join("\n"));
        if (/<tool_call>/i.test(turnText)) rawCallSeen = true;
        visible += stripToolCalls(turnText);
      }
      if (parseToolCalls(turnText).length) {
        visible += `\n\n（已达到 ${TOOL_ROUND_LIMIT} 轮工具调用上限，先答到这里）`;
      }

      // 流式路径把两处缓冲的尾巴放完（未闭合的调用块会被丢弃）
      if (splitter) {
        splitter.finish();
        scrubber.finish();
      }

      // 思考段照旧拆开：Qwen3 这类走模板段，R1 那类把  thinking 混在正文里
      const split = splitThinking(visible);
      const templateThoughts = extractThoughts(session);
      const reasoning = [templateThoughts, split.thought].filter(Boolean).join("\n\n").trim();
      let text = split.content.trim();
      if (!text) {
        if (rawCallSeen) {
          text = "（工具调用没有完整生成：输出在调用块中间被截断了。把「最大生成长度」调大，或先让它只给代码、再分步写文件。）";
        } else {
          text = reasoning
            ? `（全部 token 都用在了思考上，没有得出最终结论。以下是它的推理过程）\n\n${reasoning}`
            : EMPTY_HINT;
        }
      }
      // 工具往返后会话内部历史 ≠ 客户端看到的历史，下一轮必须重放（sig 置空）
      commitSession(text, false);
      const metrics = finishMetrics();
      metrics.rounds = round + 1;
      await release();

      const usage = {
        prompt_tokens: metrics.promptTokens,
        completion_tokens: metrics.completionTokens,
        total_tokens: metrics.totalTokens,
      };
      if (streaming) {
        // 思考段与正文已经在生成过程中推过了；这里只补「过程里没有可显示内容」的兜底文案，
        // 避免整段重复一遍（这正是工具模式以前首字要等整段生成的原因）。
        if (streamedChars === 0 && text) chunk({ content: text });
        chunk({}, "stop", { usage, metrics, tools: toolJournal });
        res.write("data: [DONE]\n\n");
        res.end();
      } else {
        sendJson(res, 200, {
          id,
          object: "chat.completion",
          created,
          model: modelId,
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: text,
                ...(reasoning ? { reasoning_content: reasoning } : {}),
              },
              finish_reason: "stop",
            },
          ],
          usage,
          metrics,
          tools: toolJournal,
        });
      }
      return;
    }

    if (payload.stream === true) {
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      const chunk = (delta, finish = null, extra = undefined) =>
        res.write(
          `data: ${JSON.stringify({
            id,
            object: "chat.completion.chunk",
            created,
            model: modelId,
            choices: [{ index: 0, delta, finish_reason: finish }],
            ...(extra ?? {}),
          })}\n\n`,
        );
      chunk({ role: "assistant", content: "" });
      // 工具真正执行时立刻推给界面，证明"确实跑了"而不是模型编的
      emitTool = (t) =>
        chunk({
          tool: { name: t.name, args: t.args, result: t.result, ms: t.ms },
        });

      let mainChars = 0;
      let thinkChars = 0;
      let contentAcc = ""; // 客户端实际收到的正文（不含思考段），用于记历史指纹
      // 模板没声明思考机制的推理模型会把  thinking 当正文吐出来，这里实时拆开
      const splitter = createThoughtSplitter(
        (t) => {
          thinkChars += t.length;
          chunk({ reasoning_content: t });
        },
        (t) => {
          mainChars += t.length;
          contentAcc += t;
          chunk({ content: t });
        },
      );
      const meta = await session.promptWithMeta(lastUser.text, {
        maxTokens,
        temperature,
        onToken,
        ...toolOpts,
        // 按 segmentType 分流：thought → reasoning_content（DeepSeek 风格字段），其余 → content
        onResponseChunk: (c) => {
          if (!c || !c.text) return;
          if (ttftMs === null) ttftMs = Date.now() - t0;
          if (c.segmentType === "thought") {
            thinkChars += c.text.length;
            chunk({ reasoning_content: c.text });
          } else {
            splitter.feed(c.text);
          }
        },
      });
      splitter.finish();

      if (mainChars === 0) {
        // 思考型模型在慢机器上可能把整个 token 预算用在 thought 段上。
        chunk({
          content:
            thinkChars > 0
              ? "（推理过程已在上方输出，但模型没来得及给出最终结论——可以把 max_tokens 调大，或关闭深度思考）"
              : EMPTY_HINT,
        });
      }
      commitSession(contentAcc || (meta.responseText ?? ""), mainChars > 0 && thinkChars === 0);

      const metrics = finishMetrics();
      // 归还序列（常驻模式下 release 什么都不做，序列要留给下一轮复用）
      await release();
      chunk({}, "stop", {
        usage: {
          prompt_tokens: metrics.promptTokens,
          completion_tokens: metrics.completionTokens,
          total_tokens: metrics.totalTokens,
        },
        metrics,
        tools: toolJournal,
      });
      res.write("data: [DONE]\n\n");
      res.end();
    } else {
      const meta = await session.promptWithMeta(lastUser.text, {
        maxTokens,
        temperature,
        onToken,
        ...toolOpts,
      });
      // 模板声明了思考段的模型（Qwen3 等）走 extractThoughts；
      // 模板没声明的推理模型（DeepSeek-R1 蒸馏、gpt-oss）把  thinking 当正文吐，这里拆开
      const split = splitThinking(meta.responseText ?? "");
      const templateThoughts = extractThoughts(session);
      const reasoning = [templateThoughts, split.thought].filter(Boolean).join("\n\n").trim();
      let text = split.content.trim();
      commitSession(split.content.trim(), Boolean(text) && !reasoning);
      if (!text) {
        text = reasoning
          ? `（全部 token 都用在了思考上，没有得出最终结论。以下是它的推理过程）\n\n${reasoning}`
          : EMPTY_HINT;
      }
      const metrics = finishMetrics();
      await release();
      sendJson(res, 200, {
        id,
        object: "chat.completion",
        created,
        model: modelId,
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: text,
              ...(reasoning ? { reasoning_content: reasoning } : {}),
            },
            finish_reason: "stop",
          },
        ],
        usage: {
          prompt_tokens: metrics.promptTokens,
          completion_tokens: metrics.completionTokens,
          total_tokens: metrics.totalTokens,
        },
        metrics,
        tools: toolJournal,
      });
    }
  } catch (err) {
    const msg = String(err?.message ?? err);
    log("聊天错误:", msg);
    // 出错后会话内部状态不可信，下一轮强制重放历史
    if (persistent) state.sessionSig = null;
    await release();
    // 中止生成（点停止/关窗口）在 Vulkan 后端上可能把上下文搞坏：
    // llama.cpp 会报 ErrorDeviceLost 或 KV 位置错乱，之后所有请求都会 500。
    // 这种情况只能重载模型，所以这里自动重载，别让用户以为坏了。
    const fatal = /ErrorDeviceLost|Eval has failed|failed to initialize batch|inconsistent sequence positions|llama_decode failed/i.test(msg);
    if (fatal && !state.restarting) exitForRestart(msg);
    if (!res.headersSent) {
      sendJson(res, 500, {
        error: {
          message: fatal
            ? `生成被中断后推理引擎损坏，服务正在自动重启（约 15 秒），稍后直接再发即可（${msg.slice(0, 50)}）`
            : msg,
        },
      });
    } else res.end();
  } finally {
    activeChats -= 1;
    if (!persistent && session) {
      try {
        session.dispose();
      } catch {}
    }
    await release();
    releaseSlot?.();
  }
}

// ---------------------------------------------------------------- 路由
// ---------------------------------------------------------------- 多会话（对话列表）
/**
 * 每个会话一个 JSON 文件：<MODEL_DIR>\workspace\sessions\<id>.json
 *
 * 为什么落在服务端磁盘而不是 localStorage：便携包换机器、清 WebView2 缓存、
 * 换浏览器都不该把对话弄丢；而且和 /api/export 的落盘目录一致，便于备份。
 */
const SESSION_DIR = path.join(MODEL_DIR, "workspace", "sessions");
/** 会话 id 要直接拼进文件名，必须严格校验字符集，顺便防住目录穿越 */
const SESSION_ID_RE = /^[A-Za-z0-9_-]{6,64}$/;
// 会话快照：每次覆盖写之前把旧内容整份留一份，按天分目录。
// 2026-10-25 丢过一次 13 条会话（探针 wipe 直接 unlink，回收站与卷影都没有），这层是兜底。
const SNAPSHOT_DIR = path.join(MODEL_DIR, "workspace", "session-snapshots");
const SNAPSHOT_DAYS = 30;          // 按天目录，超过就整目录删
const SNAPSHOT_PER_SESSION = 20;   // 单会话最多留 20 个版本，防止频繁写把盘吃满
/** 单会话文件上限：异常数据别把磁盘写满 */
const SESSION_MAX_BYTES = 24 * 1024 * 1024;
const SESSION_TITLE_MAX = 60;

function sessionFile(id) {
  const s = String(id ?? "");
  return SESSION_ID_RE.test(s) ? path.join(SESSION_DIR, `${s}.json`) : null;
}

/** 用第一条用户消息当标题：足够区分，也不必额外让模型起名 */
function deriveTitle(messages) {
  const list = Array.isArray(messages) ? messages : [];
  const first = list.find((m) => m && m.role === "user" && String(m.content ?? "").trim());
  const raw = first ? String(first.content).replace(/\s+/g, " ").trim() : "";
  return raw ? raw.slice(0, SESSION_TITLE_MAX) : "新对话";
}

async function listSessions() {
  await mkdir(SESSION_DIR, { recursive: true });
  let names = [];
  try {
    names = (await readdir(SESSION_DIR)).filter((f) => f.toLowerCase().endsWith(".json"));
  } catch {
    return [];
  }
  const out = [];
  for (const f of names.slice(0, 400)) {
    try {
      const j = JSON.parse(await readFile(path.join(SESSION_DIR, f), "utf8"));
      const id = String(j.id ?? f.replace(/\.json$/i, ""));
      if (!SESSION_ID_RE.test(id)) continue;
      const messages = Array.isArray(j.messages) ? j.messages : [];
      out.push({
        id,
        title: String(j.title ?? "").trim() || deriveTitle(messages),
        renamed: Boolean(j.renamed),
        model: String(j.model ?? ""),
        createdAt: Number(j.createdAt) || 0,
        updatedAt: Number(j.updatedAt) || 0,
        turns: messages.filter((m) => m && m.role === "user").length,
        count: messages.length,
      });
    } catch {
      // 单个文件坏了就跳过，别让它拖垮整个列表
    }
  }
  out.sort((a, b) => (b.updatedAt || b.createdAt) - (a.updatedAt || a.createdAt));
  return out;
}

async function readSession(id) {
  const full = sessionFile(id);
  if (!full) return null;
  try {
    const j = JSON.parse(await readFile(full, "utf8"));
    const messages = Array.isArray(j.messages) ? j.messages : [];
    // title 只存「用户手动起的名字」：空表示还没起过，展示时用首句兜底。
    // 这样客户端拿回空 title 就不会把自动标题误当成自定义标题钉死。
    const raw = String(j.title ?? "").trim();
    return {
      id: String(j.id ?? id),
      title: raw,
      renamed: Boolean(j.renamed),
      displayTitle: raw || deriveTitle(messages),
      model: String(j.model ?? ""),
      createdAt: Number(j.createdAt) || 0,
      updatedAt: Number(j.updatedAt) || 0,
      messages,
    };
  } catch {
    return null;
  }
}

/** 自动标题的清洗：去掉引号、句末标点、前缀，压成一行短标题 */
function cleanTitle(raw) {
  let s = String(raw ?? "").split("\n").map((x) => x.trim()).filter(Boolean)[0] ?? "";
  s = s.replace(/^(标题|题目|对话标题)\s*[:：]\s*/, "");
  s = s.replace(/^["'“”‘’《「『]+|["'“”‘’》」』]+$/g, "");
  s = s.replace(/[。！？!?，,、；;：:.]+$/g, "");
  s = s.replace(/\s+/g, " ").trim();
  return s.slice(0, 20);
}

/**
 * 用主模型生成标题。
 * 单独开一个 512 上下文的小 context：不往对话的 sequence 里塞 token，
 * 也就不会破坏下一轮要复用的 KV 缓存（首字 0.97s 靠的就是它）。
 */
async function generateTitleWithModel(prompt) {
  const ctx = await state.model.createContext({ contextSize: 512 });
  try {
    const session = new LlamaChatSession({
      contextSequence: ctx.getSequence(),
      // 必须和聊天主路径用同一个「不思考」模板：Qwen3 这类思考模型默认会先写 <think>，
      // 24 个 token 全被思维链吃掉后正文为空，cleanTitle 拿到空串 → 自动标题静默失效。
      chatWrapper: state.wrapperNoThink ?? "auto",
      systemPrompt: "你是标题生成器。只输出标题，不要解释。",
    });
    return await session.prompt(prompt, { maxTokens: 32, temperature: 0.2 });
  } finally {
    await ctx.dispose().catch(() => {});
  }
}

async function handleAutoTitle(res, url) {
  const id = url.slice("/api/sessions/".length, -"/auto-title".length);
  if (!sessionFile(id)) return sendJson(res, 400, { error: { message: "非法的会话 id" } });
  const s = await readSession(id);
  if (!s) return sendJson(res, 404, { error: { message: "会话不存在" } });
  if (s.renamed) return sendJson(res, 200, { skipped: "renamed" });
  const msgs = Array.isArray(s.messages) ? s.messages : [];
  const asks = msgs.filter((m) => m && m.role === "user" && String(m.content ?? "").trim()).slice(0, 2);
  const answers = msgs
    .filter((m) => m && m.role === "assistant" && m.kind !== "second" && String(m.content ?? "").trim())
    .slice(0, 2);
  if (asks.length < 2 || answers.length < 2) return sendJson(res, 200, { skipped: "too-early" });
  if (!state.model) return sendJson(res, 200, { skipped: "no-model" });
  if (activeChats > 0) return sendJson(res, 409, { error: { message: "模型正忙，稍后再试" } });
  const clip = (t, n) => String(t).replace(/\s+/g, " ").trim().slice(0, n);
  const prompt = [
    "根据下面这轮对话，起一个 6–12 个汉字的中文标题。只输出标题本身，不要引号、标点、换行和解释。",
    `用户1：${clip(asks[0].content, 160)}`,
    `助手1：${clip(answers[0].content, 160)}`,
    `用户2：${clip(asks[1].content, 160)}`,
  ].join("\n");
  let raw;
  try {
    raw = await generateTitleWithModel(prompt);
  } catch (e) {
    log("自动标题失败:", e?.message ?? e);
    return sendJson(res, 500, { error: { message: String(e?.message ?? e) } });
  }
  const title = cleanTitle(raw);
  if (!title) {
    // 静默失败最难查：把原始输出留一行日志，下次一眼看出是空串、模板跑偏还是截断。
    log(`自动标题为空 ${id}；原始输出=${JSON.stringify(String(raw ?? "").slice(0, 120))}`);
    return sendJson(res, 200, { skipped: "empty" });
  }
  const again = await readSession(id);
  if (!again || again.renamed) return sendJson(res, 200, { skipped: "renamed" });
  await writeSession(id, { title });
  log(`自动标题 ${id} → ${title}`);
  return sendJson(res, 200, { id, title });
}

function snapshotDayDir(d = new Date()) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return path.join(SNAPSHOT_DIR, y + "-" + m + "-" + day);
}

/** 单会话版本数封顶：按天目录 + 文件名时间戳排序，超了就删最老的 */
async function pruneSessionSnapshots(id) {
  const days = await readdir(SNAPSHOT_DIR).catch(() => []);
  const mine = [];
  for (const d of days.sort()) {
    const files = await readdir(path.join(SNAPSHOT_DIR, d)).catch(() => []);
    for (const f of files.sort()) if (f.startsWith(id + ".")) mine.push(path.join(SNAPSHOT_DIR, d, f));
  }
  while (mine.length > SNAPSHOT_PER_SESSION) {
    const oldest = mine.shift();
    await unlink(oldest).catch(() => {});
  }
}

/** 超过保留天数的快照整目录清掉；启动时与每次快照后各跑一次，成本只有几次 readdir */
async function pruneOldSnapshotDirs() {
  const days = await readdir(SNAPSHOT_DIR).catch(() => []);
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - SNAPSHOT_DAYS);
  const cut = cutoff.toISOString().slice(0, 10);
  for (const d of days) {
    if (/^d{4}-d{2}-d{2}$/.test(d) && d < cut) {
      await rm(path.join(SNAPSHOT_DIR, d), { recursive: true, force: true }).catch(() => {});
      log("清理过期会话快照 " + d);
    }
  }
}

/** 写盘前留档。prevRaw 是即将被覆盖的那份原文；没有旧文件（新建）就不留。 */
async function snapshotBeforeWrite(id, prevRaw) {
  if (!prevRaw) return;
  try {
    const dir = snapshotDayDir();
    await mkdir(dir, { recursive: true });
    const now = new Date();
    // 到毫秒：同一秒里连写两次（比如"回滚"紧接着又存一次）不会互相覆盖
    const stamp =
      [now.getHours(), now.getMinutes(), now.getSeconds()]
        .map((n) => String(n).padStart(2, "0")).join("-") +
      "-" + String(now.getMilliseconds()).padStart(3, "0");
    await writeFile(path.join(dir, id + "." + stamp + ".json"), prevRaw, "utf8");
    await pruneSessionSnapshots(id);
  } catch (e) {
    log("会话快照失败（不影响主流程）:", e?.message ?? e);
  }
}

async function writeSession(id, patch = {}) {
  const full = sessionFile(id);
  if (!full) throw new Error("非法的会话 id");
  await mkdir(SESSION_DIR, { recursive: true });
  // 覆盖前先读原文留档：解析出来的对象可能丢字段，快照要的是字节级原样
  let prevRaw = null;
  try { prevRaw = await readFile(full, "utf8"); } catch {}
  const existing = await readSession(id);
  const prev = existing ?? { title: "", model: "", createdAt: Date.now(), messages: [], renamed: false };
  const messages = Array.isArray(patch.messages) ? patch.messages : prev.messages;
  const title = String(patch.title ?? prev.title ?? "").replace(/\s+/g, " ").trim().slice(0, SESSION_TITLE_MAX);
  // 用户手改过就置 true：自动标题从此不再覆盖（策略与界面上报一致）
  const renamed = Boolean(patch.renamed ?? prev.renamed ?? false);
  const model = String(patch.model ?? prev.model ?? "");
  // 内容一模一样就别抬 updatedAt：否则「只是切了个对话」也会让侧栏顺序乱跳
  if (
    existing &&
    title === prev.title &&
    model === prev.model &&
    renamed === prev.renamed &&
    JSON.stringify(messages) === JSON.stringify(prev.messages)
  ) {
    return existing;
  }
  const body = {
    id,
    title,
    renamed,
    model,
    createdAt: prev.createdAt || Date.now(),
    updatedAt: Date.now(),
    messages,
  };
  const text = JSON.stringify(body);
  if (Buffer.byteLength(text) > SESSION_MAX_BYTES) throw new Error("会话过大，无法保存");
  await snapshotBeforeWrite(id, prevRaw);
  await writeFile(full, text, "utf8");
  // 落盘成功后顺手排一次异地备份（关闭时这里是空操作）
  scheduleBackup("write");
  return { ...body, displayTitle: body.title || deriveTitle(messages) };
}

/** 时间前缀让文件名天然按时间排序，uuid 后缀保证唯一 */
function newSessionId() {
  return `${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
}


// ---------------------------------------------------------------- 会话备份（镜像到另一块盘/网络盘）
/**
 * 会话与它的历史版本都在 <MODEL_DIR>\workspace 下，也就是同一块盘。
 * 这块盘坏了、目录被误删，快照一起没了——所以再往外镜像一份。
 *
 * 约定：
 *  - 只往用户指定的目录里写 sessions\、daily\<日期>\、backup.json，不碰目录里其它东西；
 *  - 只拷贝「有变化」的文件（比对上次写的清单，不信 mtime，因为 copyFile 不保留时间）；
 *  - 源里没有、备份里有的会话**不删**：那可能正是事故删掉的，留着还能捞；
 *  - 备份失败只记状态、写日志，绝不打断对话。
 */
const BACKUP_FILE = path.join(WORKSPACE, "backup.json");
const BACKUP_DEFAULT = { enabled: false, dir: "", keepDays: 14, intervalMin: 30 };
const BACKUP_VERSION = 1;
const backupState = { running: false, lastRunAt: 0, lastResult: null, timer: null, loop: null };

async function readBackupConfig() {
  try {
    const j = JSON.parse(await readFile(BACKUP_FILE, "utf8"));
    return { ...BACKUP_DEFAULT, ...j, enabled: Boolean(j.enabled) };
  } catch {
    return { ...BACKUP_DEFAULT };
  }
}

async function writeBackupConfig(patch = {}) {
  const cur = await readBackupConfig();
  const next = { ...cur, ...patch };
  next.enabled = Boolean(next.enabled);
  next.keepDays = Math.max(1, Math.min(365, Number(next.keepDays) || BACKUP_DEFAULT.keepDays));
  next.intervalMin = Math.max(5, Math.min(240, Number(next.intervalMin) || BACKUP_DEFAULT.intervalMin));
  await mkdir(WORKSPACE, { recursive: true });
  await writeFile(BACKUP_FILE, JSON.stringify(next, null, 2), "utf8");
  return next;
}

/** 校验备份目录：必须是绝对路径，且不能是会话目录本身/它的上级（那等于原地复制） */
function resolveBackupDir(raw) {
  const s = String(raw ?? "").trim();
  if (!s) return "";
  if (s.length > 400) throw new Error("路径太长了");
  if (!path.isAbsolute(s)) throw new Error("请填绝对路径，例如 E:\\LocalAI-Backup 或 \\\\NAS\\share\\LocalAI");
  const full = path.resolve(s);
  const sessRoot = path.resolve(SESSION_DIR).toLowerCase();
  const low = full.toLowerCase();
  if (low === sessRoot || low.startsWith(sessRoot + path.sep)) throw new Error("备份目录不能放在会话目录里");
  if (sessRoot.startsWith(low + path.sep)) throw new Error("备份目录不能是会话目录的上级，请另建一个子目录");
  return full;
}

/** 备份目录和模型目录是不是同一块盘：是的话只能防误删，防不了整盘损坏，界面要说明白 */
function sameDriveAsModel(dir) {
  if (!dir) return false;
  try {
    return path.parse(path.resolve(dir)).root.toLowerCase() === path.parse(path.resolve(MODEL_DIR)).root.toLowerCase();
  } catch {
    return false;
  }
}

/** 真建一次目录并写一个探针文件：盘没插、路径写错、没权限，在这个阶段就报出来 */
async function ensureDirWritable(dir) {
  await mkdir(dir, { recursive: true });
  const probe = path.join(dir, ".localai-write-test");
  await writeFile(probe, "ok", "utf8");
  await unlink(probe).catch(() => {});
}

function dayStamp(d = new Date()) {
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return d.getFullYear() + "-" + m + "-" + day;
}

async function listSessionFiles() {
  const names = await readdir(SESSION_DIR).catch(() => []);
  return names.filter((f) => f.toLowerCase().endsWith(".json"));
}

async function listDrives() {
  const out = [];
  for (const letter of "CDEFGHIJKLMNOPQRSTUVWXYZ") {
    const root = letter + ":\\";
    try {
      const s = await statfs(root);
      const bsize = Number(s.bsize) || 0;
      const total = bsize * Number(s.blocks || 0);
      const free = bsize * Number(s.bavail || 0);
      if (!total) continue;
      out.push({ root, totalGB: Math.round((total / 1024 ** 3) * 10) / 10, freeGB: Math.round((free / 1024 ** 3) * 10) / 10 });
    } catch {}
  }
  return out;
}

async function pruneBackupDays(dir, keepDays) {
  const dailyRoot = path.join(dir, "daily");
  const days = await readdir(dailyRoot).catch(() => []);
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - keepDays);
  const cut = dayStamp(cutoff);
  for (const d of days) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || d >= cut) continue;
    await rm(path.join(dailyRoot, d), { recursive: true, force: true }).catch(() => {});
    log("清理过期会话备份 " + d);
  }
}

async function runBackup(reason = "manual") {
  const cfg = await readBackupConfig();
  if (!cfg.dir) return { ok: false, skipped: "no-dir", reason };
  if (backupState.running) return { ok: false, skipped: "busy", reason };
  let dir;
  try {
    dir = resolveBackupDir(cfg.dir);
  } catch (e) {
    backupState.lastResult = { ok: false, error: String(e?.message ?? e), reason, at: Date.now() };
    return backupState.lastResult;
  }
  backupState.running = true;
  const startedAt = Date.now();
  const result = { reason, dir, at: startedAt, sessions: 0, copied: 0, bytes: 0, daily: "", errors: [] };
  try {
    await ensureDirWritable(dir);
    const mirror = path.join(dir, "sessions");
    await mkdir(mirror, { recursive: true });
    const metaFile = path.join(dir, "backup.json");
    let meta = {};
    try { meta = JSON.parse(await readFile(metaFile, "utf8")); } catch {}
    const known = meta && meta.sessions && typeof meta.sessions === "object" ? meta.sessions : {};
    const next = {};
    const day = dayStamp();
    const dailyDir = path.join(dir, "daily", day);
    for (const f of await listSessionFiles()) {
      const src = path.join(SESSION_DIR, f);
      let st;
      try { st = await stat(src); } catch { continue; }
      const id = f.replace(/\.json$/i, "");
      next[id] = { size: st.size, mtimeMs: Math.round(st.mtimeMs) };
      const prev = known[id];
      // 清单判断"变没变"：文件大小或 mtime 变了才复制，避免每次备份把整目录重写一遍
      const changed = !prev || prev.size !== st.size || Math.abs((Number(prev.mtimeMs) || 0) - st.mtimeMs) > 500;
      if (changed) {
        try {
          await copyFile(src, path.join(mirror, f));
          result.copied += 1;
          result.bytes += st.size;
        } catch (e) {
          result.errors.push(f + ": " + String(e?.message ?? e));
        }
      }
      result.sessions += 1;
      // 当日快照：当天第一次备份时每个会话留一份完整拷贝，日后能回答"昨天这时候是什么样"
      const dfile = path.join(dailyDir, f);
      const exists = await stat(dfile).then((x) => x.isFile()).catch(() => false);
      if (!exists) {
        try {
          await mkdir(dailyDir, { recursive: true });
          await copyFile(src, dfile);
          result.copied += 1;
          result.bytes += st.size;
          result.daily = day;
        } catch (e) {
          result.errors.push("daily/" + day + "/" + f + ": " + String(e?.message ?? e));
        }
      }
    }
    // 历史版本快照也一起镜像：快照是"写一次就不变"的文件，缺了才拷
    {
      const snapMirror = path.join(dir, "snapshots");
      let total = 0;
      let copiedSnap = 0;
      const days = await readdir(SNAPSHOT_DIR).catch(() => []);
      for (const day of days.sort()) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
        const files = (await readdir(path.join(SNAPSHOT_DIR, day)).catch(() => [])).filter((f) => f.toLowerCase().endsWith(".json"));
        for (const f of files.sort()) {
          total += 1;
          if (total > 5000) break;
          const dst = path.join(snapMirror, day, f);
          if (await stat(dst).then((s) => s.isFile()).catch(() => false)) continue;
          try {
            await mkdir(path.dirname(dst), { recursive: true });
            await copyFile(path.join(SNAPSHOT_DIR, day, f), dst);
            copiedSnap += 1;
          } catch (e) {
            result.errors.push("snapshots/" + day + "/" + f + ": " + String(e?.message ?? e));
          }
        }
        if (total > 5000) break;
      }
      result.snapshots = total;
      result.snapshotsCopied = copiedSnap;
    }
    const manifest = {
      app: "LocalAI",
      kind: "session-backup",
      version: BACKUP_VERSION,
      dir,
      updatedAt: Date.now(),
      sessions: next,
      note: "sessions\\ 是会话镜像，snapshots\\ 是历史版本；把 json 拷回 workspace\\sessions 或 workspace\\session-snapshots 即可恢复。",
    };
    // 原子写：先写 .tmp 再改名，半截文件不会被下次读到
    await writeFile(metaFile + ".tmp", JSON.stringify(manifest, null, 2), "utf8");
    await rename(metaFile + ".tmp", metaFile).catch(async () => {
      await writeFile(metaFile, JSON.stringify(manifest, null, 2), "utf8").catch(() => {});
    });
    await pruneBackupDays(dir, cfg.keepDays);
    const seconds = Math.round((Date.now() - startedAt) / 100) / 10;
    backupState.lastRunAt = Date.now();
    backupState.lastResult = { ...result, ok: result.errors.length === 0, seconds };
    log("会话备份 " + reason + "：" + result.sessions + " 个会话 / 复制 " + result.copied + " 个文件 / 历史版本 " + (result.snapshots || 0) + " 份（新增 " + (result.snapshotsCopied || 0) + "）/ " + (result.bytes / 1024).toFixed(0) + " KB → " + dir);
  } catch (e) {
    backupState.lastRunAt = Date.now();
    backupState.lastResult = { ...result, ok: false, error: String(e?.message ?? e), seconds: Math.round((Date.now() - startedAt) / 100) / 10 };
    log("会话备份失败（不影响对话）:", e?.message ?? e);
  } finally {
    backupState.running = false;
  }
  return backupState.lastResult;
}

/** 写盘之后顺手排一次：15 秒内的多次改动合并成一次，别每敲一句就全量比对 */
function scheduleBackup(reason = "write", delay = 15000) {
  try {
    if (backupState.timer) return;
    backupState.timer = setTimeout(() => {
      backupState.timer = null;
      readBackupConfig()
        .then((cfg) => (cfg.enabled && cfg.dir ? runBackup(reason) : null))
        .catch(() => {});
    }, delay);
    backupState.timer.unref?.();
  } catch {}
}

async function backupTick() {
  const cfg = await readBackupConfig();
  if (!cfg.enabled || !cfg.dir || backupState.running) return;
  const due = !backupState.lastRunAt || Date.now() - backupState.lastRunAt >= cfg.intervalMin * 60000;
  if (due) await runBackup("interval");
}

/** 启动就查一次（上次可能是隔夜跑的），之后每分钟看一次是否到点 */
function startBackupLoop() {
  try {
    backupState.loop = setInterval(() => { backupTick().catch(() => {}); }, 60000);
    backupState.loop.unref?.();
  } catch {}
  backupTick().catch(() => {});
}

// ---------------------------------------------------------------- 模型下载（首次使用引导用）
const DOWNLOAD_DIR = path.join(MODEL_DIR, ".downloads");
const ONBOARD_FILE = path.join(MODEL_DIR, "workspace", "onboarding.json");

async function readOnboarding() {
  try { return JSON.parse(await readFile(ONBOARD_FILE, "utf8")); } catch { return { done: false, scannedAt: 0 }; }
}

/** 写 onboarding 状态；如果刚选了新的 modelDir（待重启生效）且首启已完成，同时带到新目录的 workspace */
async function writeOnboardingState(next) {
  const files = [ONBOARD_FILE];
  try {
    const meta = await readModelDirMeta();
    if (meta.pending && meta.configuredAbs && next && next.done === true) {
      const f = path.join(meta.configuredAbs, "workspace", "onboarding.json");
      if (!files.some((p) => p.toLowerCase() === f.toLowerCase())) files.push(f);
    }
  } catch {}
  for (const f of files) {
    await mkdir(path.dirname(f), { recursive: true });
    await writeFile(f, JSON.stringify(next, null, 2), "utf8");
  }
}

/**
 * 使用说明（README）从哪儿读：发布包在 app\README.md，开发态在仓库根目录 README.md。
 * 首启弹窗、设置里的「使用说明…」都走同一份内容，不复制文案。
 */
const README_CANDIDATES = [path.join(HERE, "README.md"), path.join(HERE, "..", "README.md")];
async function loadReadme() {
  for (const p of README_CANDIDATES) {
    try {
      const md = await readFile(p, "utf8");
      if (md.trim()) return { markdown: md, source: p };
    } catch {}
  }
  return { markdown: "", source: "" };
}
// ModelScope 会按 UA 拦人：默认的 Node UA 拿 Range 会 403，换成浏览器 UA 才通（实测 5.8MB/s）
const DOWNLOAD_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const MS = "https://modelscope.cn/api/v1/models/Qwen/Qwen2.5-0.5B-Instruct-GGUF/repo?Revision=master&FilePath=";
// 1.5B 是「能单文件下完」的最大档（7B 在 ModelScope 是 -00001-of-00002 分片，当前下载器只吃单文件）
const MS15 = "https://modelscope.cn/api/v1/models/Qwen/Qwen2.5-1.5B-Instruct-GGUF/repo?Revision=master&FilePath=";
const DOWNLOAD_CATALOG = [
  {
    id: "qwen25-05b-q4km",
    channel: "modelscope",
    label: "Qwen2.5-0.5B-Instruct · Q4_K_M",
    file: "qwen2.5-0.5b-instruct-q4_k_m.gguf",
    sizeMB: 469,
    note: "推荐：0.5B，中文对话够用，约 470MB",
    url: MS + "qwen2.5-0.5b-instruct-q4_k_m.gguf",
  },
  {
    id: "qwen25-05b-q2k",
    channel: "modelscope",
    label: "Qwen2.5-0.5B-Instruct · Q2_K",
    file: "qwen2.5-0.5b-instruct-q2_k.gguf",
    sizeMB: 396,
    note: "最小：加载最快，质量略有下降",
    url: MS + "qwen2.5-0.5b-instruct-q2_k.gguf",
  },
  {
    id: "qwen25-05b-q8",
    channel: "modelscope",
    label: "Qwen2.5-0.5B-Instruct · Q8_0",
    file: "qwen2.5-0.5b-instruct-q8_0.gguf",
    sizeMB: 644,
    note: "更准：体积与解码开销都更大",
    url: MS + "qwen2.5-0.5b-instruct-q8_0.gguf",
  },
  {
    id: "qwen25-15b-q4km",
    channel: "modelscope",
    label: "Qwen2.5-1.5B-Instruct · Q4_K_M",
    file: "qwen2.5-1.5b-instruct-q4_k_m.gguf",
    sizeMB: 1066,
    note: "更聪明：1.5B，8GB 机器也跑得动；约 1.1GB（已实测可下）",
    url: MS15 + "qwen2.5-1.5b-instruct-q4_k_m.gguf",
  },
];

const dl = {
  active: false, file: "", id: "", received: 0, total: 0,
  error: null, startedAt: 0, finishedAt: 0, done: false,
  samples: [], sampleAt: 0, lastDataAt: 0, req: null, res: null, part: "",
};

/** 速度窗口：只用最近 4 秒的采样（否则限速/卡住时旧样本会让速度虚高、ETA 偏乐观） */
function dlSpeedMBs() {
  if (!dl.active) return 0;
  const now = Date.now();
  const recent = dl.samples.filter((s) => now - s.t <= 4000);
  if (recent.length < 2) return 0;
  const a = recent[0], b = recent[recent.length - 1];
  const sec = (b.t - a.t) / 1000;
  return sec > 0.2 ? Math.max(0, (b.b - a.b) / 1048576 / sec) : 0;
}

/**
 * 下载状态（顶栏进度条 + 首启弹窗共用）。
 * 除了百分比，还要给出「总量/已下/剩余/速度/预计剩余」——顶栏收起时只显示速度和百分比，
 * 展开后才有余量明细。所有字节字段都同时保留 bytes 与 MB 两种口径，前端不用自己换单位。
 */
function downloadState() {
  const speed = dlSpeedMBs();
  const eta = dl.active && speed > 0.05 && dl.total > 0 ? Math.max(1, Math.round((dl.total - dl.received) / 1048576 / speed)) : null;
  const remainingBytes = dl.total > 0 ? Math.max(0, dl.total - dl.received) : 0;
  const now = Date.now();
  return {
    active: dl.active, done: dl.done, file: dl.file, id: dl.id,
    received: dl.received, total: dl.total,
    receivedBytes: dl.received, totalBytes: dl.total, remainingBytes,
    receivedMB: Number((dl.received / 1048576).toFixed(1)),
    totalMB: Number((dl.total / 1048576).toFixed(1)),
    remainingMB: Number((remainingBytes / 1048576).toFixed(1)),
    pct: dl.total ? Math.min(100, Math.round((dl.received / dl.total) * 100)) : 0,
    speedMBs: Number(speed.toFixed(2)), speedBytes: Math.round(speed * 1048576),
    etaSec: eta, error: dl.error,
    elapsedSec: dl.startedAt ? Math.round((now - dl.startedAt) / 1000) : 0,
    startedAt: dl.startedAt || 0, finishedAt: dl.finishedAt || 0, updatedAt: now,
    // 卡住检测：超过 2.5 秒没有新数据，界面应显示「连接中…」而不是一个不动的速度
    lastDataAt: dl.lastDataAt || 0,
    stallSec: dl.active && dl.lastDataAt ? Number(((now - dl.lastDataAt) / 1000).toFixed(1)) : 0,
    elapsedTotalSec: dl.startedAt && dl.finishedAt ? Math.round((dl.finishedAt - dl.startedAt) / 1000) : 0,
  };
}

function cancelDownload() {
  // 没有进行中的下载时不要「假取消」：早期实现会在这里把 error 改成「已取消」，
  // 于是「刚下完」的状态会变成 done=true 同时又 error=已取消，顶栏不知道该显示完成还是失败。
  if (!dl.active) {
    log("下载取消：当前没有进行中的下载（忽略）");
    return { cancelled: false, reason: "no-active-download" };
  }
  try { dl.req?.destroy(new Error("用户取消")); } catch {}
  try { dl.res?.destroy(); } catch {}
  dl.active = false;
  dl.error = "已取消";
  try { if (dl.part && existsSync(dl.part)) unlinkSync(dl.part); } catch {}
  log("下载已取消");
  return { cancelled: true };
}

/** 跟随重定向取流。ModelScope 会 302 到 CDN，跳转必须手动跟随并保留 UA。 */
function followGet(url, headers, depth = 0) {
  return new Promise((resolve, reject) => {
    const lib = url.startsWith("https:") ? https : http;
    const req = lib.get(url, { headers }, (res) => {
      const code = res.statusCode || 0;
      if ([301, 302, 303, 307, 308].includes(code) && res.headers.location && depth < 6) {
        res.resume();
        const next = new URL(res.headers.location, url).toString();
        resolve(followGet(next, headers, depth + 1));
        return;
      }
      resolve({ req, res });
    });
    req.on("error", reject);
    req.setTimeout(30000, () => req.destroy(new Error("连接超时")));
  });
}

async function startDownload(target) {
  if (dl.active) throw new Error("已有下载正在进行");
  if (existsSync(path.join(MODEL_DIR, target.file))) throw new Error("这个文件已经在模型目录里了");
  await mkdir(DOWNLOAD_DIR, { recursive: true });
  const part = path.join(DOWNLOAD_DIR, target.file + ".part");
  try { if (existsSync(part)) unlinkSync(part); } catch {}

  Object.assign(dl, {
    active: true, file: target.file, id: target.id, received: 0, total: 0,
    error: null, startedAt: Date.now(), finishedAt: 0, done: false,
    samples: [], sampleAt: 0, lastDataAt: 0, part,
  });

  const { req, res } = await followGet(target.url, { "user-agent": DOWNLOAD_UA, accept: "*/*" });
  dl.req = req; dl.res = res;
  if ((res.statusCode || 0) !== 200) {
    res.resume();
    dl.active = false; dl.error = "HTTP " + res.statusCode;
    throw new Error("下载失败：HTTP " + res.statusCode);
  }
  dl.total = Number(res.headers["content-length"] || 0);
  log(`开始下载 ${target.file}（${(dl.total / 1048576).toFixed(1)}MB）`);

  const ws = createWriteStream(part);
  res.pipe(ws);
  res.on("data", (chunk) => {
    dl.received += chunk.length;
    const now = Date.now();
    dl.lastDataAt = now;
    // 顶栏进度条要 1 秒刷新一次，400ms 一采就够平滑；只留最近 20 个样本（见 dlSpeedMBs 的 4 秒窗口）
    if (now - dl.sampleAt > 400) {
      dl.samples.push({ t: now, b: dl.received });
      dl.sampleAt = now;
      if (dl.samples.length > 20) dl.samples.shift();
    }
  });

  try {
    await new Promise((resolve, reject) => {
      ws.on("finish", resolve);
      ws.on("error", reject);
      res.on("error", reject);
      res.on("aborted", () => reject(new Error("连接被中断")));
    });
    await rename(part, path.join(MODEL_DIR, target.file));
    Object.assign(dl, { active: false, done: true, finishedAt: Date.now() });
    log(`下载完成 ${target.file}，用时 ${Math.round((dl.finishedAt - dl.startedAt) / 1000)}s`);
    return { file: target.file, total: dl.total };
  } catch (e) {
    dl.active = false;
    dl.error = String(e?.message ?? e);
    try { if (existsSync(part)) unlinkSync(part); } catch {}
    throw e;
  }
}

// ---------------------------------------------------------------- 第二意见（@ 另一个模型）
/**
 * 内部转调用用的「假响应」：把 handleChat 的输出收进内存再解析。
 *
 * 为什么要绕这一圈：handleChat 里已经写好了提示词模板、思考段拆分、上下文预算、
 * KV 复用排队、工具调用——第二意见必须走同一条路，否则迟早两套实现不一致。
 */
function makeMemoryResponse() {
  const chunks = [];
  const mem = {
    headersSent: false,
    statusCode: 200,
    ended: false,
    writeHead(code) {
      mem.statusCode = code;
      mem.headersSent = true;
      return mem;
    },
    setHeader() {},
    getHeader() {
      return undefined;
    },
    removeHeader() {},
    flushHeaders() {},
    write(chunk) {
      mem.headersSent = true;
      if (chunk != null) chunks.push(String(chunk));
      return true;
    },
    end(chunk) {
      mem.headersSent = true;
      if (chunk != null) chunks.push(String(chunk));
      mem.ended = true;
      return mem;
    },
    on() {
      return mem;
    },
    once() {
      return mem;
    },
    emit() {
      return false;
    },
  };
  return { res: mem, text: () => chunks.join("") };
}

// ---------------------------------------------------------------- 常驻额外模型（多回答预加载）
/**
 * 「多回答预加载」：在你发问之前就把被 @ 的模型装好并常驻，第二意见不必再装卸。
 *
 * 这是唯一能既快又保住主模型 KV 缓存的做法——代价是**同时驻留多份权重**，
 * 所以必须先用 /api/capacity 算账，UI 在开启前弹窗警告并出示这份账单。
 *
 * 约定：extras 与 state.* 完全独立。主模型切换/卸载不会顺手把它们清掉
 * （否则用户刚预热的模型会在切模型时静默消失），只有显式 clear 或文件同名冲突才释放。
 */
const extras = new Map(); // file -> { file, model, context, wrappers, bytes, loadedAt, busy }
/** 预加载用的上下文：第二意见是短回答，4K 足够，能给内存留出余量 */
const PRELOAD_CONTEXT = Number(process.env.PRELOAD_CONTEXT ?? 4096);
/** 每个模型除了权重之外的运行时开销（上下文、临时缓冲），粗估 0.8GB */
const RUNTIME_OVERHEAD_BYTES = 0.8 * 1024 ** 3;
/** 权重之外还要乘以的系数：加载期会有拷贝、量化对齐等临时占用 */
const WEIGHT_INFLATE = 1.15;
/** 判定「余量充足」的门槛 */
const COMFORT_MARGIN_BYTES = 2 * 1024 ** 3;

function extrasSummary() {
  const list = [];
  let bytes = 0;
  for (const [file, ex] of extras) {
    list.push({ file, sizeGB: +(ex.bytes / 1024 ** 3).toFixed(2), loadedAt: ex.loadedAt, busy: ex.busy });
    bytes += ex.bytes;
  }
  return { files: list, totalGB: +(bytes / 1024 ** 3).toFixed(2), contextSize: PRELOAD_CONTEXT };
}

/**
 * 能力核算：主模型 + 目标模型同时驻留还够不够内存。
 * 用 os.freemem 而不是 commit，是因为 Windows 的 standby 会被回收，
 * freemem 偏保守——宁可低估余量，也别把机器拖进换页。
 */
async function capacityReport(files) {
  const models = await scanModels();
  const byFile = new Map(models.map((m) => [m.file, m]));
  const ramTotal = os.totalmem();
  const ramFree = os.freemem();

  const main = state.file && byFile.has(state.file) ? byFile.get(state.file) : null;
  const targets = [];
  for (const f of files) {
    const m = byFile.get(f);
    if (!m) {
      targets.push({ file: f, missing: true, resident: false, costGB: 0, marginGB: 0, verdict: "insufficient" });
      continue;
    }
    const resident = extras.has(f);
    const bytes = Math.round(m.sizeGB * 1024 ** 3);
    // 已驻留的不再算增量，只作为"已经在账上"列出
    const costBytes = resident ? 0 : bytes * WEIGHT_INFLATE + RUNTIME_OVERHEAD_BYTES;
    const marginBytes = ramFree - costBytes;
    const verdict = resident
      ? "ok"
      : marginBytes >= COMFORT_MARGIN_BYTES
        ? "ok"
        : marginBytes > 0
          ? "tight"
          : "insufficient";
    targets.push({
      file: f,
      sizeGB: m.sizeGB,
      resident,
      costGB: +(costBytes / 1024 ** 3).toFixed(2),
      marginGB: +(marginBytes / 1024 ** 3).toFixed(2),
      verdict,
    });
  }

  const needBytes = targets.reduce((s, t) => s + t.costGB * 1024 ** 3, 0);
  const marginBytes = ramFree - needBytes;
  const verdict =
    needBytes === 0
      ? "ok"
      : marginBytes >= COMFORT_MARGIN_BYTES
        ? "ok"
        : marginBytes > 0
          ? "tight"
          : "insufficient";
  const advice =
    verdict === "ok"
      ? "余量充足，可以同时驻留。"
      : verdict === "tight"
        ? `勉强够用，余量只有 ${(Math.max(marginBytes, 0) / 1024 ** 3).toFixed(1)}GB；同时开浏览器或大型程序可能触发换页、界面变卡。`
        : `内存不够，还差 ${(Math.abs(marginBytes) / 1024 ** 3).toFixed(1)}GB；强行预加载会让系统换页，反而更慢。`;

  return {
    ram: {
      totalGB: +(ramTotal / 1024 ** 3).toFixed(1),
      freeGB: +(ramFree / 1024 ** 3).toFixed(1),
    },
    main: main ? { file: main.file, sizeGB: main.sizeGB } : null,
    targets,
    needGB: +(needBytes / 1024 ** 3).toFixed(2),
    marginGB: +(marginBytes / 1024 ** 3).toFixed(2),
    verdict,
    advice,
    extras: extrasSummary(),
  };
}

async function preloadModel(file) {
  if (extras.has(file)) {
    return { file, ok: true, resident: true, reused: true, seconds: 0 };
  }
  if (state.file === file) {
    // 已经在跑主模型，没必要再装一份
    return { file, ok: true, resident: false, reused: true, note: "这是当前主模型", seconds: 0 };
  }
  const full = path.join(MODEL_DIR, file);
  const st = await stat(full).catch(() => null);
  if (!st || !st.isFile()) throw new Error("模型文件不存在");
  if (!llama) throw new Error("推理引擎尚未初始化");

  const t0 = Date.now();
  const model = await llama.loadModel({ modelPath: full, useMmap: false });
  let context = null;
  try {
    const pre = await createMainContext(model, PRELOAD_CONTEXT);
    context = pre.context;
    const wrappers = buildWrappers(model);
    extras.set(file, {
      file,
      model,
      context,
      wrappers,
      kvQuant: pre.kvQuant,
      bytes: st.size,
      loadedAt: Date.now(),
      busy: false,
    });
    log(`预加载 ${file}（context ${PRELOAD_CONTEXT}，${((Date.now() - t0) / 1000).toFixed(1)}s）`);
    return {
      file,
      ok: true,
      resident: true,
      seconds: +((Date.now() - t0) / 1000).toFixed(1),
      contextSize: PRELOAD_CONTEXT,
      sizeGB: +(st.size / 1024 ** 3).toFixed(2),
    };
  } catch (err) {
    try {
      await context?.dispose();
    } catch {}
    try {
      await model.dispose();
    } catch {}
    throw err;
  }
}

async function disposeExtra(file) {
  const ex = extras.get(file);
  if (!ex) return false;
  extras.delete(file);
  try {
    await ex.context?.dispose();
  } catch {}
  try {
    await ex.model?.dispose();
  } catch {}
  log(`释放预加载 ${file}`);
  return true;
}

async function clearExtras() {
  const files = [...extras.keys()];
  for (const f of files) await disposeExtra(f);
  return files;
}

/**
 * 用常驻模型作答：独立序列 + 一次性会话，不碰 state.*，也不做 KV 复用
 * （第二意见是一次性的，复用收益为零，反而会跟主模型的 KV 抢内存）。
 *
 * 模板与思考段拆分复用主链路的同一个函数，避免两套实现分叉。
 */
async function generateWithExtra(file, { messages, maxTokens, temperature }) {
  const ex = extras.get(file);
  if (!ex) throw new Error("该模型没有预加载");
  if (ex.busy) throw new Error("这个模型正在作答，稍等");
  ex.busy = true;
  let session = null;
  let sequence = null;
  try {
    const system =
      messages
        .filter((m) => m.role === "system")
        .map((m) => (typeof m.content === "string" ? m.content : ""))
        .join("\n")
        .trim() || DEFAULT_SYSTEM;
    const history = toHistory(messages);
    const lastUser = history.filter((h) => h.type === "user").pop();
    if (!lastUser) throw new Error("缺少 user 消息");
    const priorHistory = history.slice(0, history.length - 1);

    // thinking 一律关：第二意见走 noThink 模板，R1 那类内联 think 由 splitThinking 拆
    const chatWrapper = ex.wrappers.noThink ?? "auto";
    sequence = ex.context.getSequence();
    session = new LlamaChatSession({
      contextSequence: sequence,
      chatWrapper,
      systemPrompt: system || undefined,
    });
    session.setChatHistory([...initialHistory(chatWrapper, system), ...priorHistory]);

    const t0 = Date.now();
    const meta = await session.promptWithMeta(lastUser.text, { maxTokens, temperature });
    const totalMs = Date.now() - t0;
    const split = splitThinking(meta.responseText ?? "");
    const reasoning = split.thought.trim();
    let text = split.content.trim();
    if (!text) {
      text = reasoning
        ? `（全部 token 都用在了思考上，没有得出最终结论。以下是它的推理过程）\n\n${reasoning}`
        : "（这次没有收到内容）";
    }
    const completionTokens = tokenCount(ex.model, meta.responseText ?? "");
    const sec = Math.max(totalMs / 1000, 0.001);
    return {
      content: text,
      reasoning,
      usage: { completion_tokens: completionTokens, total_tokens: completionTokens },
      metrics: {
        completionTokens,
        totalTokens: completionTokens,
        totalMs,
        genMs: totalMs,
        tokPerSec: +(completionTokens / sec).toFixed(2),
        preloaded: true,
      },
      preloaded: true,
      loadSeconds: 0,
    };
  } finally {
    try {
      session?.dispose();
    } catch {}
    try {
      await sequence?.dispose();
    } catch {}
    ex.busy = false;
  }
}

/**
 * 让被 @ 的模型对同一个问题补一段看法。
 *
 * 一台机器同时只装得下一个模型，所以这里必然是「临时换人 + 换回来」：
 * 换回来的代价是主模型的 KV 缓存作废，下一轮要重新预填充——这是硬件决定的，
 * 值得在 UI 上把这两步的耗时直接摊给用户看。
 */
async function handleSecondOpinion(req, res) {
  let body;
  try {
    body = await readBody(req);
  } catch (e) {
    const code = e?.code === "BODY_TOO_LARGE" ? 413 : 400;
    return sendJson(res, code, { error: { message: e?.message ?? "JSON 解析失败" } });
  }
  const messages = Array.isArray(body.messages) ? body.messages : [];
  if (!messages.length) return sendJson(res, 400, { error: { message: "缺少 messages" } });
  const originalFile = state.file;
  if (!originalFile) return sendJson(res, 409, { error: { message: "当前没有已加载的模型" } });

  const targets = [];
  for (const t of Array.isArray(body.models) ? body.models : []) {
    const f = String(t ?? "").trim();
    if (!f || f === originalFile) continue;
    if (f.includes("/") || f.includes("\\") || f.includes("..")) continue;
    if (!targets.includes(f)) targets.push(f);
  }
  if (!targets.length) return sendJson(res, 400, { error: { message: "没有可征询的模型" } });

  const known = new Set((await scanModels()).map((m) => m.file));
  const unknown = targets.filter((f) => !known.has(f));
  if (unknown.length) return sendJson(res, 400, { error: { message: `模型不存在：${unknown.join("、")}` } });

  const originalCtx = state.contextSize || DEFAULT_CONTEXT;
  const maxTokens = Math.max(128, Math.min(2048, Number(body.max_tokens) || 900));
  const temperature = Number.isFinite(Number(body.temperature)) ? Number(body.temperature) : 0.7;

  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
    "x-accel-buffering": "no",
  });
  const send = (obj) => {
    try {
      res.write(`data: ${JSON.stringify(obj)}\n\n`);
    } catch {}
  };

  let restored = false;
  let swapped = false; // 是否真的动过主模型（决定最后要不要装回来）
  // 已预加载的直接作答：不碰主模型，主模型的 KV 缓存因此完整保留
  const residents = targets.filter((f) => extras.has(f));
  const swappers = targets.filter((f) => !extras.has(f));
  try {
    for (const target of residents) {
      const t0 = Date.now();
      send({ phase: "thinking", model: target, preloaded: true });
      const out = await generateWithExtra(target, { messages, maxTokens, temperature });
      send({
        phase: "answer",
        model: target,
        content: out.content,
        reasoning: out.reasoning,
        usage: out.usage,
        metrics: out.metrics,
        preloaded: true,
        seconds: +((Date.now() - t0) / 1000).toFixed(1),
      });
    }
    // 换人前先释放常驻模型：否则峰值是「主模型 + 常驻 + 目标」三份权重，正好压死内存
    if (swappers.length && extras.size) {
      log(`第二意见需要换模型，先释放 ${extras.size} 个预加载模型以腾出内存`);
      send({ phase: "releasing", count: extras.size });
      await clearExtras();
    }
    for (const target of swappers) {
      const t0 = Date.now();
      send({ phase: "loading", model: target });
      const lr = await loadModel(target, originalCtx);
      swapped = true;
      send({ phase: "thinking", model: target, loadSeconds: lr.seconds });
      const cap = makeMemoryResponse();
      await handleChat(
        { messages, max_tokens: maxTokens, temperature, stream: false, tools: false },
        cap.res,
      );
      let parsed = null;
      try {
        parsed = JSON.parse(cap.text());
      } catch {}
      if (!parsed) throw new Error("第二意见没有返回内容（服务可能刚重启，再试一次）");
      if (parsed.error) throw new Error(String(parsed.error?.message ?? "第二意见生成失败"));
      const m = parsed.choices?.[0]?.message ?? {};
      send({
        phase: "answer",
        model: target,
        content: String(m.content ?? ""),
        reasoning: String(m.reasoning_content ?? ""),
        usage: parsed.usage ?? null,
        metrics: parsed.metrics ?? null,
        seconds: +((Date.now() - t0) / 1000).toFixed(1),
      });
    }
  } catch (err) {
    const msg = String(err?.message ?? err);
    log("第二意见失败:", msg);
    send({ phase: "error", message: msg });
  } finally {
    // 只有真换过模型才需要装回来；全程走预加载时主模型压根没动过，不能白丢一次 KV
    if (swapped) {
      send({ phase: "restoring", model: originalFile });
      try {
        await loadModel(originalFile, originalCtx);
        restored = true;
      } catch (err) {
        log("恢复主模型失败:", String(err?.message ?? err));
        send({ phase: "restore-failed", model: originalFile, message: String(err?.message ?? err) });
      }
    } else {
      restored = true; // 主模型仍在原地
    }
    send({ phase: "done", restored, swapped });
    try {
      res.end();
    } catch {}
  }
}

// ---------------------------------------------------------------- 本地模型嗅探
/**
 * 目标：用户把 .gguf 下到下载目录/桌面/别的软件目录里，也能被直接发现并收进模型列表，
 * 不必手动拷到 MODEL_DIR。
 *
 * 三条设计约束：
 *  1) 只读所有候选位置，绝不改动源文件；收录时优先建硬链接（同盘瞬间完成、不占空间）。
 *  2) 全盘遍历可能很久，所以有深度上限、文件数上限和时间预算，超了就老实报告 truncated。
 *  3) Ollama 的模型是内容寻址的 blob（没有 .gguf 后缀），靠魔数 + manifest 反查名字。
 */
const DISCOVERY_FILE = path.join(MODEL_DIR, "workspace", "discovery.json");
const GGUF_MAGIC = Buffer.from("GGUF", "ascii");
const SCAN_MAX_FILES = 60000;
const SCAN_MAX_DEPTH = 6;
const SCAN_TIME_BUDGET_MS = 15000;
/** 小到不可能是模型的直接跳过（空壳文件、占位符） */
const SCAN_MIN_BYTES = 1024 * 1024;
/** 遍历时一律不进的目录：系统目录、包目录，进去只会浪费时间 */
const SKIP_DIRS = new Set([
  "node_modules", "$recycle.bin", "system volume information", "windows", "winsxs",
  "program files", "program files (x86)", "appdata", "drivers", "venv", "site-packages",
  "obj", "bin", "cache2", "gpucache", "code cache",
]);

function defaultDiscovery() {
  return { v: 1, onboarded: false, customDirs: [], lastScanAt: 0, lastScanCount: 0 };
}

async function readDiscovery() {
  try {
    const j = JSON.parse(await readFile(DISCOVERY_FILE, "utf8"));
    const d = defaultDiscovery();
    return {
      ...d,
      onboarded: j.onboarded === true,
      customDirs: Array.isArray(j.customDirs) ? j.customDirs.filter((x) => typeof x === "string").slice(0, 20) : [],
      lastScanAt: Number(j.lastScanAt) || 0,
      lastScanCount: Number(j.lastScanCount) || 0,
    };
  } catch {
    return defaultDiscovery();
  }
}

async function writeDiscovery(patch) {
  const cur = await readDiscovery();
  const next = {
    ...cur,
    ...(typeof patch.onboarded === "boolean" ? { onboarded: patch.onboarded } : {}),
    ...(Array.isArray(patch.customDirs)
      ? {
          customDirs: patch.customDirs
            .map((s) => String(s).trim())
            .filter(Boolean)
            .slice(0, 20),
        }
      : {}),
  };
  await mkdir(path.dirname(DISCOVERY_FILE), { recursive: true });
  await writeFile(DISCOVERY_FILE, JSON.stringify(next, null, 2), "utf8");
  return next;
}

/**
 * 盘符级的常见目录（<盘>:\Models、<盘>:\AI）：按本机真实存在的盘生成，不写死 D:。
 * 只做 existsSync 判断，不遍历子目录，代价可忽略。
 */
function driveRoots() {
  const drives = new Set();
  for (const base of [MODEL_DIR, process.cwd(), process.env.SystemDrive || "C:\\"]) {
    const root = path.parse(path.resolve(base)).root;
    if (root) drives.add(root);
  }
  for (const letter of ["C", "D", "E", "F", "G"]) drives.add(letter + ":\\");
  const out = [];
  for (const root of drives) {
    for (const name of ["Models", "AI"]) {
      const dir = path.join(root, name);
      if (existsSync(dir)) out.push({ dir, kind: "generic", label: dir });
    }
  }
  return out;
}

/** 常见位置：只返回这台机器上真实存在的 */
function commonRoots() {
  const home = os.homedir();
  const list = [
    { dir: path.join(home, "Downloads"), kind: "generic", label: "下载目录" },
    { dir: path.join(home, "Desktop"), kind: "generic", label: "桌面" },
    { dir: path.join(home, "Documents"), kind: "generic", label: "文档" },
    { dir: path.join(home, ".cache", "lm-studio", "models"), kind: "lmstudio", label: "LM Studio" },
    { dir: path.join(home, ".ollama", "models"), kind: "ollama", label: "Ollama" },
    { dir: path.join(process.env.APPDATA ?? "", "CherryStudio"), kind: "cherrystudio", label: "CherryStudio" },
    { dir: path.join(home, ".cherrystudio"), kind: "cherrystudio", label: "CherryStudio" },
    ...driveRoots(),
    { dir: path.join(home, "AppData", "Local", "Programs", "Ollama"), kind: "ollama", label: "Ollama(程序目录)" },
  ];
  return list.filter((r) => r.dir && path.isAbsolute(r.dir));
}

async function existingRoots() {
  const out = [];
  for (const r of commonRoots()) {
    const ok = await stat(r.dir).then((s) => s.isDirectory()).catch(() => false);
    if (ok) out.push(r);
  }
  return out;
}

/** 只读文件头 4 字节判断是不是 GGUF——比按后缀猜可靠，Ollama blob 就靠它 */
async function isGguf(file) {
  let fh = null;
  try {
    fh = await open(file, "r");
    const buf = Buffer.alloc(4);
    const { bytesRead } = await fh.read(buf, 0, 4, 0);
    return bytesRead === 4 && buf.equals(GGUF_MAGIC);
  } catch {
    return false;
  } finally {
    if (fh) await fh.close().catch(() => {});
  }
}

/**
 * 解析 Ollama 的 manifests，把 sha256 blob 映射回「模型名:tag」。
 * 结构：manifests/registry.ollama.ai/library/<name>/<tag> → JSON 里 layers[].digest
 */
async function ollamaBlobNames() {
  const map = new Map();
  const root = path.join(os.homedir(), ".ollama", "models", "manifests");
  const walk = async (dir, depth) => {
    if (depth > 4) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) await walk(full, depth + 1);
      else if (e.isFile()) {
        try {
          const j = JSON.parse(await readFile(full, "utf8"));
          const layers = Array.isArray(j.layers) ? j.layers : [];
          const modelLayer = layers.find((l) => String(l?.mediaType ?? "").includes("model"));
          const digest = String(modelLayer?.digest ?? "");
          if (!digest.startsWith("sha256:")) continue;
          const rel = path.relative(root, full).split(path.sep);
          // registry.ollama.ai/library/qwen2.5/7b → qwen2.5:7b
          const name = rel.slice(-2);
          if (name.length === 2) map.set("sha256-" + digest.slice(7), `${name[0]}:${name[1]}`);
        } catch {}
      }
    }
  };
  await walk(root, 0);
  return map;
}

/** 广度优先遍历，带深度/文件数/时间三重上限 */
async function walkForModels(dir, kind, state, out) {
  const queue = [{ dir, depth: 0 }];
  while (queue.length) {
    if (Date.now() - state.startedAt > SCAN_TIME_BUDGET_MS) {
      state.truncated = true;
      return;
    }
    const { dir: cur, depth } = queue.shift();
    let entries;
    try {
      entries = await readdir(cur, { withFileTypes: true });
    } catch {
      state.errors += 1;
      continue;
    }
    for (const e of entries) {
      state.files += 1;
      if (state.files > SCAN_MAX_FILES) {
        state.truncated = true;
        return;
      }
      const full = path.join(cur, e.name);
      if (e.isDirectory()) {
        if (depth >= SCAN_MAX_DEPTH) continue;
        const low = e.name.toLowerCase();
        if (SKIP_DIRS.has(low) || low.startsWith(".")) continue;
        queue.push({ dir: full, depth: depth + 1 });
      } else if (e.isFile()) {
        const low = e.name.toLowerCase();
        if (low.endsWith(".gguf") || (kind === "ollama" && low.startsWith("sha256-"))) {
          out.push({ file: full, kind });
        }
      }
    }
  }
}

/** MODEL_DIR 里已有同名同大小的，就算「已收录」，不重复列出 */
async function existingModelIndex() {
  const idx = new Map();
  let entries = [];
  try {
    entries = await readdir(MODEL_DIR, { withFileTypes: true });
  } catch {
    return idx;
  }
  for (const e of entries) {
    if (!e.isFile() || !/\.gguf$/i.test(e.name)) continue;
    const full = path.join(MODEL_DIR, e.name);
    const sz = await stat(full).then((s) => s.size).catch(() => 0);
    idx.set(`${e.name.toLowerCase()}|${sz}`, full);
  }
  return idx;
}

function safeModelName(base, ollamaName) {
  const raw = ollamaName ? ollamaName.replace(/[:/\\]/g, "-") : path.basename(base, path.extname(base));
  const cleaned = String(raw).replace(/[\\/:*?"<>|\u0000-\u001f]/g, "-").trim().slice(0, 120);
  return (cleaned || "model") + ".gguf";
}

async function scanForModels({ includeDefaults = true, dirs = [] } = {}) {
  const startedAt = Date.now();
  const seenRoots = new Set();
  const roots = [];
  const pushRoot = (r) => {
    const norm = path.resolve(r.dir).toLowerCase();
    if (seenRoots.has(norm)) return;
    seenRoots.add(norm);
    roots.push(r);
  };
  for (const d of dirs) {
    const s = String(d ?? "").trim();
    if (!s || !path.isAbsolute(s)) continue;
    pushRoot({ dir: s, kind: "custom", label: s });
  }
  if (includeDefaults) for (const r of await existingRoots()) pushRoot(r);
  // 模型主目录本身也扫（能发现用户手工放进去但没被识别的东西，通常是分片）
  pushRoot({ dir: MODEL_DIR, kind: "generic", label: "模型目录" });

  const state = { startedAt, files: 0, truncated: false, errors: 0 };
  const raw = [];
  for (const r of roots) await walkForModels(r.dir, r.kind, state, raw);

  const ollamaNames = await ollamaBlobNames();
  const existing = await existingModelIndex();
  const byPath = new Map();
  for (const item of raw) {
    if (byPath.has(item.file)) continue;
    byPath.set(item.file, item);
  }

  const modelRoot = path.resolve(MODEL_DIR).toLowerCase();
  const candidates = [];
  for (const item of byPath.values()) {
    // 模型目录第一层的文件本来就出现在模型选项卡里，再列一遍全是「已收录」噪音；
    // 只保留更深层的（典型是被手工丢进去、没人认领的分片）
    if (path.dirname(path.resolve(item.file)).toLowerCase() === modelRoot) continue;
    // 分片模型只认第一片，其余的单独收录进来只会是个坏模型
    const baseName = path.basename(item.file);
    if (isShard(baseName) && !isFirstShard(baseName)) continue;
    const st = await stat(item.file).catch(() => null);
    if (!st || !st.isFile() || st.size < SCAN_MIN_BYTES) continue;
    if (!(await isGguf(item.file))) continue;
    const ollamaName = item.kind === "ollama" ? ollamaNames.get(path.basename(item.file)) : undefined;
    const targetName = safeModelName(item.file, ollamaName);
    const already = existing.get(`${targetName.toLowerCase()}|${st.size}`) !== undefined
      || existing.get(`${path.basename(item.file).toLowerCase()}|${st.size}`) !== undefined;
    candidates.push({
      path: item.file,
      name: ollamaName ? `${ollamaName}（Ollama）` : path.basename(item.file),
      targetName,
      sizeBytes: st.size,
      sizeGB: +(st.size / 1024 ** 3).toFixed(2),
      mtime: st.mtimeMs,
      kind: item.kind,
      already,
    });
  }
  candidates.sort((a, b) => b.sizeBytes - a.sizeBytes || a.path.localeCompare(b.path));

  const result = {
    candidates,
    roots: roots.map((r) => ({ dir: r.dir, kind: r.kind, label: r.label })),
    scannedFiles: state.files,
    truncated: state.truncated,
    errors: state.errors,
    ms: Date.now() - startedAt,
  };
  await writeDiscovery({ lastScanAt: Date.now(), lastScanCount: candidates.length }).catch(() => {});
  log(`嗅探完成：${candidates.length} 个候选，遍历 ${state.files} 个文件，${result.ms}ms${state.truncated ? "（已截断）" : ""}`);
  return result;
}

/** 收录：同盘建硬链接（瞬间、不占空间），跨盘退回复制 */
async function adoptModel(srcPath) {
  const src = path.resolve(String(srcPath ?? ""));
  const st = await stat(src).catch(() => null);
  if (!st || !st.isFile()) throw new Error("文件不存在或不是普通文件");
  if (st.size < SCAN_MIN_BYTES) throw new Error("文件太小，不像是模型");
  if (!(await isGguf(src))) throw new Error("不是 GGUF 文件（文件头不是 GGUF）");
  const srcBase = path.basename(src);
  // 只链第一片：把 -00002-of-00003 单独链进来，模型是加载不起来的
  if (isShard(srcBase) && !isFirstShard(srcBase)) {
    throw new Error("这是分片模型的后续分片，请收录第一片所在的整个目录");
  }

  const ollamaNames = path.resolve(src).toLowerCase().includes(`${path.sep}.ollama${path.sep}`)
    ? await ollamaBlobNames()
    : new Map();
  const base = safeModelName(src, ollamaNames.get(path.basename(src)));

  await mkdir(MODEL_DIR, { recursive: true });
  let target = path.join(MODEL_DIR, base);
  // 重名：同名同大小视为已收录；同名不同大小就换个名字，别覆盖用户的模型
  for (let i = 2; i < 100; i += 1) {
    const t = await stat(target).catch(() => null);
    if (!t) break;
    if (t.size === st.size) return { ok: true, method: "existing", target, name: path.basename(target) };
    target = path.join(MODEL_DIR, base.replace(/\.gguf$/i, `-${i}.gguf`));
  }

  const sameVolume =
    path.parse(src).root.toLowerCase() === path.parse(MODEL_DIR).root.toLowerCase();
  let method = "hardlink";
  if (sameVolume) {
    try {
      await link(src, target);
    } catch {
      method = "copy";
      await copyFile(src, target);
    }
  } else {
    method = "copy";
    await copyFile(src, target);
  }
  const name = path.basename(target);
  log(`收录模型 ${name}（${method === "hardlink" ? "硬链接" : "复制"}）← ${src}`);
  return { ok: true, method, target, name };
}

// ---------------------------------------------------------------- 模型目录引导（首装 modelDir）
/** config.ini 的 modelDir 为空 = 便携默认 <安装目录>\models；这里给出当前/已配置/待重启状态 */
async function readModelDirMeta() {
  const configPath = path.join(HERE, "..", "config.ini");
  const cfg = await readConfigIni().catch(() => ({}));
  const raw = String(cfg.modelDir ?? "").trim();
  const configWritable = existsSync(configPath);
  let configuredAbs = "";
  let pending = false;
  if (raw) {
    if (path.isAbsolute(raw)) {
      configuredAbs = path.resolve(raw);
      pending = configuredAbs.toLowerCase() !== path.resolve(MODEL_DIR).toLowerCase();
    } else {
      pending = true;
    }
  }
  return {
    modelDir: MODEL_DIR,
    configured: raw,
    configuredAbs,
    isDefault: raw === "",
    pending,
    configPath,
    configWritable,
  };
}

function isModelDirGguf(e) {
  return e && e.isFile() && /\.gguf$/i.test(e.name) && !/mmproj/i.test(e.name);
}

async function inspectModelDirectory(dir) {
  let entries = [];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return { ok: false, modelCount: 0, sizeBytes: 0, sizeGB: 0 };
  }
  let modelCount = 0;
  let sizeBytes = 0;
  for (const e of entries) {
    if (!isModelDirGguf(e)) continue;
    const st = await stat(path.join(dir, e.name)).catch(() => null);
    if (st && st.isFile()) {
      modelCount += 1;
      sizeBytes += st.size;
    }
  }
  return { ok: true, modelCount, sizeBytes, sizeGB: +(sizeBytes / 1024 ** 3).toFixed(2) };
}

/** 检测可能装模型的目录：常见目录 + 各盘根目录下一层 + 当前/已配置/自定义目录；只读顶层，不递归 */
async function detectModelDirCandidates() {
  const roots = new Set();
  const add = (d) => {
    const s = String(d ?? "").trim();
    if (!s || !path.isAbsolute(s)) return;
    try { roots.add(path.resolve(s)); } catch {}
  };
  for (const r of commonRoots()) add(r.dir);
  add(MODEL_DIR);
  try { for (const d of (await readDiscovery()).customDirs || []) add(d); } catch {}
  try {
    const meta = await readModelDirMeta();
    if (meta.configuredAbs) add(meta.configuredAbs);
  } catch {}
  const drives = new Set();
  for (const base of [MODEL_DIR, process.cwd(), process.env.SystemDrive || "C:\\"]) {
    const root = path.parse(path.resolve(base)).root;
    if (root) drives.add(root);
  }
  for (const letter of ["C", "D", "E", "F", "G"]) drives.add(letter + ":\\");
  for (const root of drives) {
    if (!existsSync(root)) continue;
    let entries = [];
    try { entries = await readdir(root, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const low = e.name.toLowerCase();
      if (SKIP_DIRS.has(low) || low.startsWith(".")) continue;
      add(path.join(root, e.name));
    }
  }
  const cur = path.resolve(MODEL_DIR).toLowerCase();
  const out = [];
  const seen = new Set();
  for (const dir of roots) {
    const key = dir.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const info = await inspectModelDirectory(dir);
    if (!info.ok || info.modelCount <= 0) continue;
    out.push({ dir, modelCount: info.modelCount, sizeGB: info.sizeGB, current: key === cur });
  }
  out.sort((a, b) => b.modelCount - a.modelCount || a.dir.localeCompare(b.dir));
  return out.slice(0, 16);
}

async function buildModelDirInfo(withCandidates = true) {
  const meta = await readModelDirMeta();
  const models = await scanModels().catch(() => []);
  const info = {
    ok: true,
    ...meta,
    modelCount: models.length,
    note: meta.isDefault
      ? (meta.configWritable ? "modelDir 为空：当前使用便携默认目录" : "开发目录没有 config.ini：当前目录由 MODEL_DIR / 默认值决定")
      : (meta.pending ? "config.ini 已指向新目录，重启后生效" : "当前使用 config.ini 的 modelDir"),
  };
  if (withCandidates) info.candidates = await detectModelDirCandidates();
  return info;
}

/** 切换模型目录后把当前 workspace 的 onboarding / discovery 状态带到新目录（目标已有则不覆盖） */
async function mirrorStateFilesToDir(dir) {
  const copied = [];
  for (const [name, src] of [["onboarding.json", ONBOARD_FILE], ["discovery.json", DISCOVERY_FILE]]) {
    try {
      const dest = path.join(dir, "workspace", name);
      if (existsSync(dest)) continue;
      const text = await readFile(src, "utf8");
      await mkdir(path.dirname(dest), { recursive: true });
      await writeFile(dest, text, "utf8");
      copied.push(name);
    } catch {}
  }
  return copied;
}

async function handle(req, res) {
  const url = (req.url ?? "").split("?")[0];

  if (req.method === "GET" && (url === "/" || url === "/index.html")) {
    try {
      const html = await readFile(UI, "utf8");
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      return res.end(html);
    } catch (err) {
      return sendJson(res, 500, { error: { message: `app.html 读取失败: ${err.message}` } });
    }
  }

  if (req.method === "GET" && url === "/health") {
    return sendJson(res, 200, { status: "ok", model: state.file, context: state.contextSize, gpu: state.gpu });
  }

  // 首次启动「自动检查用户配置」：硬件体检 + 推荐模型/上下文/后端
  // ---------------------------------------------------------------- 显卡（Vulkan 设备）
  // 「独显调动入口」：列出 llama 看到的 Vulkan 设备，把选择写进 config.ini 的 vkDevices。
  // 真正生效要重启：GGML_VK_VISIBLE_DEVICES 只在 llama 初始化时读一次。
  if (url === "/api/gpus") {
    if (req.method === "GET") {
      const names = gpuDeviceNames;
      const cim = detectGpus();
      const vramOf = (name) => {
        const key = String(name || "").toLowerCase();
        const hit = cim.find((g) => {
          const gn = String(g.name || "").toLowerCase();
          return !!gn && (gn === key || gn.includes(key.slice(0, 10)) || key.includes(gn.slice(0, 10)));
        });
        return hit?.vramGB ?? null;
      };
      const cfgNow = String((await readConfigIni()).vkDevices ?? "").trim();
      const current = String(process.env.GGML_VK_VISIBLE_DEVICES ?? "").trim();
      return sendJson(res, 200, {
        ok: true,
        backend: state.gpu ?? "",
        pref: GPU_PREF,
        devices: names.map((name, i) => ({ index: i, name, vramGB: vramOf(name) })),
        current,
        config: cfgNow,
        needRestart: current !== cfgNow,
        configWritable: existsSync(path.join(HERE, "..", "config.ini")),
        note: names.length ? "" : (state.gpu === "vulkan" ? "Vulkan 后端没报出设备名" : "当前是 CPU 后端，没有可选的 Vulkan 设备"),
      });
    }
    if (req.method === "POST") {
      let body = {};
      try { body = await readBody(req); } catch {}
      const raw = body.devices === undefined ? "" : String(body.devices).trim();
      let list = [];
      if (raw !== "") {
        list = [...new Set(raw.split(",").map((x) => Number(x.trim())).filter((n) => Number.isInteger(n) && n >= 0))].sort((a, b) => a - b);
        if (!list.length) return sendJson(res, 400, { error: { message: "设备号无效：要逗号分隔的非负整数，例如 0 或 0,1" } });
        if (gpuDeviceNames.length && list.some((n) => n >= gpuDeviceNames.length)) {
          return sendJson(res, 400, { error: { message: "设备号越界：当前只有 " + gpuDeviceNames.length + " 个 Vulkan 设备（0.." + (gpuDeviceNames.length - 1) + "）" } });
        }
      }
      const canonical = list.join(",");
      const r = await updateConfigFile(path.join(HERE, "..", "config.ini"), { vkDevices: canonical });
      return sendJson(res, 200, {
        ok: true,
        config: canonical,
        saved: r.wrote === true,
        needRestart: true,
        note: r.wrote ? "已写入 config.ini，重启应用后生效" : "开发目录没有 config.ini，没写盘；可用环境变量 GGML_VK_VISIBLE_DEVICES 测试",
      });
    }
  }

  // 首装引导：模型目录（config.ini 的 modelDir）读取 / 保存 / 恢复默认
  if (url === "/api/model-dir") {
    try {
      if (req.method === "GET") return sendJson(res, 200, await buildModelDirInfo(true));
      if (req.method === "POST") {
        let body = {};
        try {
          body = await readBody(req);
        } catch (e) {
          const code = e?.code === "BODY_TOO_LARGE" ? 413 : 400;
          return sendJson(res, code, { error: { message: e?.message ?? "JSON 解析失败" } });
        }
        const dryRun = body.dryRun === true;
        const meta = await readModelDirMeta();
        if (body.reset === true) {
          let saved = false;
          let note = "";
          if (dryRun) {
            note = "dry-run：只校验不写 config.ini";
          } else {
            const r = await updateConfigFile(meta.configPath, { modelDir: "" });
            saved = r.wrote === true;
            note = saved ? "已恢复默认模型目录（config.ini 的 modelDir 留空），重启 QingYaoTP AILauncher 后生效" : "开发目录没有 config.ini，没写盘；源码模式可用环境变量 MODEL_DIR 指定模型目录";
          }
          return sendJson(res, 200, {
            ok: true, reset: true, dryRun, saved, needRestart: true,
            dir: path.join(path.resolve(HERE, ".."), "models"),
            configWritable: meta.configWritable, note,
          });
        }
        const rawInput = String(body.dir ?? body.modelDir ?? "").trim();
        if (!rawInput) return sendJson(res, 400, { error: { message: "请提供模型目录（绝对路径）" } });
        if (/[\r\n]/.test(rawInput) || rawInput.includes("\0")) return sendJson(res, 400, { error: { message: "路径包含非法字符" } });
        const unquoted = rawInput.replace(/^"|"$/g, "");
        if (!path.isAbsolute(unquoted)) return sendJson(res, 400, { error: { message: "请填写绝对路径，例如 D:\\LocalModels" } });
        let dir;
        try { dir = path.resolve(unquoted); } catch { return sendJson(res, 400, { error: { message: "路径无效" } }); }
        let st;
        try { st = await stat(dir); } catch { return sendJson(res, 400, { error: { message: "目录不存在：" + dir } }); }
        if (!st.isDirectory()) return sendJson(res, 400, { error: { message: "这不是目录：" + dir } });
        const info = await inspectModelDirectory(dir);
        let saved = false;
        let note = "";
        let copied = [];
        if (dryRun) {
          note = "dry-run：只校验不写 config.ini、不移动任何文件";
        } else {
          const r = await updateConfigFile(meta.configPath, { modelDir: dir });
          saved = r.wrote === true;
          if (saved) copied = await mirrorStateFilesToDir(dir);
          note = saved ? "已写入 config.ini，重启 QingYaoTP AILauncher 后生效；不会移动你的模型文件" : "开发目录没有 config.ini，没写盘；源码模式可用环境变量 MODEL_DIR 指定模型目录";
        }
        return sendJson(res, 200, {
          ok: true, dryRun, saved, dir,
          modelDir: MODEL_DIR,
          modelCount: info.modelCount,
          sizeGB: info.sizeGB,
          needRestart: true,
          configWritable: meta.configWritable,
          copied,
          warning: info.modelCount > 0 ? "" : "该目录目前没有 .gguf 模型（仍可保存，下载的模型会放到这里）",
          note,
        });
      }
      return sendJson(res, 405, { error: { message: "不支持的方法" } });
    } catch (err) {
      return sendJson(res, 500, { error: { message: String(err?.message ?? err) } });
    }
  }

  if (req.method === "GET" && url === "/api/sysinfo") {
    return sendJson(res, 200, await buildSysinfo());
  }

  // 一键按建议配置：写 config.ini +（模型已在本地就）立即按推荐上下文加载
  if (req.method === "POST" && url === "/api/firstrun/apply") {
    let body = {};
    try { body = await readBody(req); } catch {}
    try {
      return sendJson(res, 200, await applyFirstRunConfig(body));
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: { message: String(e?.message ?? e) } });
    }
  }
  // ---------------------------------------------------------------- 调试面板（Debugging Tool）
  if (req.method === "GET" && (url === "/debug" || url === "/debug.html")) {
    try {
      const html = await readFile(DEBUG_UI, "utf8");
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      return res.end(html);
    } catch (e) {
      return sendJson(res, 500, { error: { message: "debug.html 读不到：" + String(e?.message ?? e) } });
    }
  }

  // 调试工具自己的图标（∂ + AI + ?），用于调试窗口的标题栏 / favicon
  if (req.method === "GET" && url === "/debug-icon.png") {
    try {
      const buf = await readFile(path.join(HERE, "debug-icon-64.png"));
      res.writeHead(200, { "content-type": "image/png", "cache-control": "max-age=3600" });
      return res.end(buf);
    } catch {
      res.writeHead(404);
      return res.end();
    }
  }

  if (req.method === "GET" && url === "/debug-icon.ico") {
    try {
      const buf = await readFile(path.join(HERE, "debug.ico"));
      res.writeHead(200, { "content-type": "image/x-icon", "cache-control": "max-age=3600" });
      return res.end(buf);
    } catch {
      res.writeHead(404);
      return res.end();
    }
  }

  if (req.method === "GET" && url === "/api/diag") {
    return sendJson(res, 200, await buildDiag());
  }

  // 实时资源（CPU/内存/磁盘/进程/模型）：调试页 2 秒轮询，只读、不需要令牌
  if (req.method === "GET" && url === "/api/diag/resources") {
    return sendJson(res, 200, await buildResources());
  }

  if (req.method === "GET" && url.startsWith("/api/diag/logs")) {
    const q = new URL(req.url, "http://127.0.0.1");
    const which = q.searchParams.get("which") === "crash" ? "crash" : "app";
    const lines = Math.min(2000, Math.max(20, Number(q.searchParams.get("lines")) || 200));
    const file = which === "crash" ? CRASH_LOG : (logCandidates().find((p) => existsSync(p)) || logCandidates()[0]);
    const t = await tailText(file, lines);
    return sendJson(res, 200, { which, file, ...t });
  }


  // 诊断历史（只读）：页面「诊断历史」卡与 CLI --history 用
  if (req.method === "GET" && url.startsWith("/api/diag/history")) {
    const q = new URL(req.url, "http://127.0.0.1");
    const hours = Number(q.searchParams.get("hours")) || 24;
    const limit = Number(q.searchParams.get("limit")) || 200;
    await loadDiagHistory();
    return sendJson(res, 200, diagHistoryView(hours, limit));
  }

  // 导出诊断包（zip）：页面「导出诊断包」与 CLI --export 都走这里
  if (req.method === "POST" && url === "/api/diag/export") {
    if (req.headers["x-local-token"] !== LOCAL_TOKEN) {
      return sendJson(res, 403, { error: { message: "缺少或错误的本地令牌，拒绝导出诊断包" } });
    }
    try {
      const bundle = await buildDiagBundle();
      res.writeHead(200, {
        "content-type": "application/zip",
        "content-disposition": 'attachment; filename="' + bundle.name + '"',
        "content-length": String(bundle.zip.length),
        "cache-control": "no-store",
      });
      log("调试面板：导出诊断包 " + bundle.name + "（" + bundle.zip.length + " 字节 / " + bundle.entries + " 个文件）");
      return res.end(bundle.zip);
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: { message: "导出诊断包失败：" + String(e?.message ?? e) } });
    }
  }

  // 打开目录（程序目录 / 日志 / 模型 / 会话 / 工作区）：调试页三个按钮用
  if (req.method === "POST" && url === "/api/diag/open-path") {
    if (req.headers["x-local-token"] !== LOCAL_TOKEN) {
      return sendJson(res, 403, { error: { message: "缺少或错误的本地令牌，拒绝打开目录" } });
    }
    let body = {};
    try { body = await readBody(req); } catch { return sendJson(res, 400, { error: { message: "请求体不是合法 JSON" } }); }
    const which = String(body?.which || "");
    const targets = {
      dir: HERE,
      logs: path.dirname(logCandidates().find((p) => existsSync(p)) || logCandidates()[0]),
      modelDir: MODEL_DIR,
      sessions: SESSION_DIR,
      workspace: WORKSPACE,
    };
    if (!Object.prototype.hasOwnProperty.call(targets, which)) {
      return sendJson(res, 400, { error: { message: "不认识的目录：" + (which || "（空）") + "；可选 dir / logs / modelDir / sessions / workspace" } });
    }
    const target = targets[which];
    if (!existsSync(target)) return sendJson(res, 404, { error: { message: "目录不存在：" + target } });
    try {
      const child = spawn("explorer.exe", [target], { detached: true, stdio: "ignore", windowsHide: true });
      child.unref();
      log("调试面板：打开目录 " + which + " → " + target);
      return sendJson(res, 200, { ok: true, which, path: target });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: { message: "打开目录失败：" + String(e?.message ?? e) } });
    }
  }

  if (req.method === "POST" && url === "/api/diag/clear-crash") {
    if (req.headers["x-local-token"] !== LOCAL_TOKEN) {
      return sendJson(res, 403, { error: { message: "缺少或错误的本地令牌，拒绝清理崩溃记录" } });
    }
    let removed = false;
    try { await unlink(CRASH_LOG); removed = true; } catch {}
    log("调试面板：清理崩溃记录 " + (removed ? "成功" : "（本来就没有）"));
    return sendJson(res, 200, { ok: true, removed, exists: existsSync(CRASH_LOG) });
  }

  // 独立程序：localai-debug.mjs 自己起窗口，主程序只负责拉起它
  if (req.method === "POST" && url === "/api/debug/open") {
    if (req.headers["x-local-token"] !== LOCAL_TOKEN) {
      return sendJson(res, 403, { error: { message: "缺少或错误的本地令牌，拒绝打开调试工具" } });
    }
    // 首选：独立的 DebugTool.exe（自带 ico，标题栏/任务栏清晰）
    // 回退：node localai-debug.mjs --ui（用 Edge 应用模式开窗，图标来自 favicon，可能偏软）
    const exe = path.join(HERE, "..", "DebugTool.exe");
    const script = path.join(HERE, "localai-debug.mjs");
    try {
      let child;
      if (existsSync(exe)) {
        child = spawn(exe, [`http://127.0.0.1:${PORT}/debug`], {
          cwd: path.dirname(exe), detached: true, stdio: "ignore", windowsHide: false,
        });
        log("打开调试工具（DebugTool.exe，pid " + child.pid + "）");
      } else if (existsSync(script)) {
        child = spawn(process.execPath, [script, "--ui", "--base", `http://127.0.0.1:${PORT}`], {
          cwd: HERE, detached: true, stdio: "ignore", windowsHide: false,
        });
        log("打开调试工具（localai-debug.mjs --ui，pid " + child.pid + "）");
      } else {
        return sendJson(res, 500, { error: { message: "调试工具缺失（DebugTool.exe 与 localai-debug.mjs 都没有）" } });
      }
      child.unref();
      return sendJson(res, 200, { ok: true, pid: child.pid, exe: existsSync(exe) });
    } catch (e) {
      return sendJson(res, 500, { error: { message: "启动调试工具失败：" + String(e?.message ?? e) } });
    }
  }

  if (req.method === "GET" && url === "/api/version") {
    return sendJson(res, 200, versionInfo());
  }

  // ---- 视觉 sidecar（图片入口）：状态 + 启停 ----
  if (req.method === "GET" && url === "/api/vision/state") {
    return sendJson(res, 200, await visionState());
  }

  if (req.method === "POST" && url === "/api/vision/start") {
    let body = {};
    try {
      body = await readBody(req);
    } catch (e) {
      const code = e?.code === "BODY_TOO_LARGE" ? 413 : 400;
      return sendJson(res, code, { error: { message: e?.message ?? "JSON 解析失败" } });
    }
    try {
      const st = await startVision({ model: body.model, mmproj: body.mmproj });
      return sendJson(res, 200, st);
    } catch (err) {
      return sendJson(res, err?.status || 500, { error: { message: String(err?.message ?? err) } });
    }
  }

  if (req.method === "POST" && url === "/api/vision/stop") {
    try {
      return sendJson(res, 200, await stopVision());
    } catch (err) {
      return sendJson(res, 500, { error: { message: String(err?.message ?? err) } });
    }
  }

  // ---- 视觉增强包（v1.6.0）：状态 / 安装 / 卸载 ----
  // 主包不再带 appllama（101MB），看图能力改成按需安装；装/卸都要本地令牌（会往程序目录写 exe）。
  if (req.method === "GET" && url === "/api/vision/pack") {
    return sendJson(res, 200, await visionPackState());
  }

  if (req.method === "POST" && url === "/api/vision/pack/install") {
    if (req.headers["x-local-token"] !== LOCAL_TOKEN) {
      return sendJson(res, 403, { error: { message: "缺少或错误的本地令牌（x-local-token）" } });
    }
    const ctype = String(req.headers["content-type"] || "").toLowerCase();
    let tmpFile = "";
    try {
      let zipPath = "";
      let dryRun = false;
      let sourceName = "";
      if (ctype.includes("application/json")) {
        let body = {};
        try {
          body = await readBody(req);
        } catch (e) {
          return sendJson(res, e?.code === "BODY_TOO_LARGE" ? 413 : 400, { error: { message: e?.message ?? "JSON 解析失败" } });
        }
        dryRun = body.dryRun === true;
        zipPath = String(body.path || "").trim();
        if (!zipPath) {
          return sendJson(res, 400, { error: { message: "缺少 path（也可以直接把 zip 字节流 POST 上来上传安装）" } });
        }
        if (!/\.zip$/i.test(zipPath)) return sendJson(res, 400, { error: { message: "只接受 .zip 格式的视觉增强包" } });
        if (!path.isAbsolute(zipPath)) zipPath = path.resolve(MODEL_DIR, zipPath);
        if (!existsSync(zipPath)) return sendJson(res, 404, { error: { message: "找不到增强包文件：" + zipPath } });
      } else {
        // 原始字节流（界面里选文件上传）：流式落盘，不走 4MB 的 readBody 上限
        const up = await receiveUploadToTemp(req, { maxBytes: MAX_PACK_BYTES, ext: ".zip" });
        tmpFile = up.path;
        zipPath = up.path;
        dryRun = String(req.headers["x-vision-pack-dry"] || "") === "1";
        try { sourceName = decodeURIComponent(String(req.headers["x-vision-pack-name"] || "")).slice(0, 200); } catch { sourceName = ""; }
        log("视觉增强包：收到上传 " + Math.round(up.bytes / 1024 / 1024) + "MB");
      }
      return sendJson(res, 200, await runVisionPackInstall(zipPath, { dryRun, sourceName }));
    } catch (err) {
      return sendJson(res, err?.status || 500, { error: { message: String(err?.message ?? err) } });
    } finally {
      if (tmpFile) await unlink(tmpFile).catch(() => {});
    }
  }

  if (req.method === "POST" && url === "/api/vision/pack/uninstall") {
    if (req.headers["x-local-token"] !== LOCAL_TOKEN) {
      return sendJson(res, 403, { error: { message: "缺少或错误的本地令牌（x-local-token）" } });
    }
    let body = {};
    try {
      body = await readBody(req);
    } catch (e) {
      return sendJson(res, e?.code === "BODY_TOO_LARGE" ? 413 : 400, { error: { message: e?.message ?? "JSON 解析失败" } });
    }
    try {
      return sendJson(res, 200, await runVisionPackUninstall({ dryRun: body.dryRun === true }));
    } catch (err) {
      return sendJson(res, err?.status || 500, { error: { message: String(err?.message ?? err) } });
    }
  }

  if (req.method === "GET" && url === "/api/state") {
    return sendJson(res, 200, {
      models: await scanModels(),
      modelDir: MODEL_DIR,
      // 版本三件套：出问题时用户只要报这一行，就能对上代码与构建时间
      version: APP_VERSION,
      build: { commit: BUILD.commit, commitAt: BUILD.commitAt, builtAt: BUILD.builtAt, source: BUILD.source, dirty: BUILD.dirty },
      startedAt: STARTED_AT,
      loaded: state.file,
      context: state.contextSize,
      layers: state.layers,
      gpu: state.gpu,
    backendNote: backendNote.text,
      loading: state.loading,
      restarting: state.restarting,
      error: state.error,
      hasJinja: state.hasJinja,
      supportsThinking: state.supportsThinking,
      localToken: LOCAL_TOKEN,
      activeChats,
      // KV 缓存复用状态：cachedTokens 是当前常驻序列里已经评估过的 token 数
      kvReuse: KV_REUSE,
      kvQuant: state.kvQuant,
      kvQuantFallback: state.kvQuantFallback,
      kvQuantActual: kvCacheInfo(),
      cachedTokens: state.sequence?.nextTokenIndex ?? 0,
      draftFile: state.draftFile,
      draftTokens: DRAFT_TOKENS,
      draftDisabledReason: state.draftDisabledReason,
      // 多回答预加载的常驻模型（内存账要一起看）
      preloadContext: PRELOAD_CONTEXT,
      extras: extrasSummary(),
    });
  }

  if (req.method === "POST" && url === "/api/load") {
    // 代码审查/修正正在用小 context 跑：这时切模型会把底层权重卸掉，实测会把服务卡死（2026-11-15）
    if (codeJob.busy) {
      return sendJson(res, 409, { error: { message: "代码审查/修正正在进行，等它结束再切换模型" } });
    }
    if (activeChats > 0) {
      return sendJson(res, 409, {
        error: { message: "有对话正在进行，先等它结束（或在界面点停止）再切换模型" },
      });
    }
    let body;
    try {
      body = await readBody(req);
    } catch (e) {
      const code = e?.code === "BODY_TOO_LARGE" ? 413 : 400;
      return sendJson(res, code, { error: { message: e?.message ?? "JSON 解析失败" } });
    }
    if (!body.file) return sendJson(res, 400, { error: { message: "缺少 file 参数" } });
    // 防目录穿越：只允许模型目录内的文件名
    if (body.file.includes("/") || body.file.includes("\\") || body.file.includes("..")) {
      return sendJson(res, 400, { error: { message: "非法的文件名" } });
    }
    // 内存互斥：文本模型与视觉 sidecar 不同时驻留
    if (vision.active > 0) {
      return sendJson(res, 409, { error: { message: "有视觉请求正在进行，先等它结束再加载文本模型" } });
    }
    if (vision.starting) {
      return sendJson(res, 409, { error: { message: "视觉模型正在启动，请稍后再加载文本模型" } });
    }
    if (visionRunning()) {
      log("加载文本模型前先停视觉 sidecar（内存互斥）");
      await stopVision();
    }
    // 用户手动加载了模型 → 取消「看完图自动装回」的待执行任务，免得把刚选的模型顶掉
    clearVisionRestore();
    vision.lastText = null;
    try {
      const r = await loadModel(body.file, Number(body.contextSize ?? DEFAULT_CONTEXT));
      return sendJson(res, 200, { ok: true, ...r, context: state.contextSize, layers: state.layers });
    } catch (err) {
      return sendJson(res, 500, { error: { message: String(err?.message ?? err) } });
    }
  }

  // 删除模型文件（破坏性）：需令牌；dryRun 只做校验并返回「将会删掉哪些文件」
  if (req.method === "POST" && url === "/api/models/delete") {
    if (req.headers["x-local-token"] !== LOCAL_TOKEN) {
      return sendJson(res, 403, { error: { message: "缺少或错误的本地令牌，拒绝删除模型" } });
    }
    let body;
    try { body = await readBody(req); } catch (e) {
      return sendJson(res, 400, { error: { message: e?.message ?? "JSON 解析失败" } });
    }
    try {
      const r = await deleteModelFiles(body?.file, { dryRun: Boolean(body?.dryRun) });
      return sendJson(res, 200, r);
    } catch (e) {
      return sendJson(res, e?.status || 500, { ok: false, error: { message: String(e?.message ?? e) } });
    }
  }

  if (req.method === "POST" && url === "/api/unload") {
    if (activeChats > 0) {
      return sendJson(res, 409, { error: { message: "有对话正在进行，无法卸载模型" } });
    }
    await unloadModel();
    // 显式「卸载」意味着把内存还回去，预加载的常驻模型一并释放
    const freed = await clearExtras();
    return sendJson(res, 200, { ok: true, freedExtras: freed.length });
  }

  if (req.method === "POST" && url === "/api/shutdown") {
    // 破坏性操作：必须带同源页面从 /api/state 拿到的令牌。
    // 外部网页无法读取该令牌（同源策略），也无法带自定义头（无 CORS 授权）。
    if (req.headers["x-local-token"] !== LOCAL_TOKEN) {
      return sendJson(res, 403, { error: { message: "缺少或错误的本地令牌，拒绝退出" } });
    }
    if (activeChats > 0) {
      return sendJson(res, 409, { error: { message: "有对话正在进行，无法退出服务" } });
    }
    sendJson(res, 200, { ok: true });
    log("收到退出指令，正在关闭 ...");
    setTimeout(() => process.exit(0), 300);
    return;
  }

  // ---- 导出对话：服务端落盘，WebView2 里比浏览器下载可靠 ----
  if (req.method === "POST" && url === "/api/export") {
    let body;
    try {
      body = await readBody(req);
    } catch (e) {
      const code = e?.code === "BODY_TOO_LARGE" ? 413 : 400;
      return sendJson(res, code, { error: { message: e?.message ?? "JSON 解析失败" } });
    }
    const md = String(body.markdown ?? "");
    if (!md.trim()) return sendJson(res, 400, { error: { message: "内容为空" } });
    try {
      const dir = path.join(MODEL_DIR, "workspace");
      await mkdir(dir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, "-").replace("T", "_").slice(0, 19);
      const full = path.join(dir, `chat-${stamp}.md`);
      await writeFile(full, md, "utf8");
      log(`导出对话: ${path.basename(full)}（${md.length} 字）`);
      return sendJson(res, 200, { ok: true, path: full });
    } catch (err) {
      return sendJson(res, 500, { error: { message: String(err?.message ?? err) } });
    }
  }
  // ---- 代码工作区：Agent 模式代码收录 / 模型审查 ----
  if (req.method === "POST" && url === "/api/code/capture") return handleCodeCapture(req, res);
  if (req.method === "POST" && url === "/api/code/review") return handleCodeReview(req, res);
  // v1.7.0：流式审查（思路逐段 + findings）与流式修正（改好的代码 + 改动行区间）
  if (req.method === "POST" && url === "/api/code/review/stream") return handleCodeReviewStream(req, res);
  // v1.10.0：多文件 / 整工作区一起审查（plan 纯计算；multi 是 SSE；两条都必须令牌）
  if (req.method === "POST" && url === "/api/code/review/multi/plan") return handleCodeReviewMultiPlan(req, res);
  if (req.method === "POST" && url === "/api/code/review/multi") return handleCodeReviewMultiStream(req, res);
  if (req.method === "POST" && url === "/api/code/fix") return handleCodeFix(req, res);
  // v1.8.0：二次验证三件套（质询 / 他人复审 / 云端复审）+ 云端配置（契约 §1.1 / §1.2 / §1.3）
  if (req.method === "POST" && url === "/api/code/review/challenge") return handleCodeChallengeStream(req, res);
  if (req.method === "POST" && url === "/api/code/review/cross") return handleCodeCrossStream(req, res);
  if (req.method === "POST" && url === "/api/code/review/cloud") return handleCloudReviewStream(req, res);
  if (req.method === "POST" && url === "/api/code/review/export") return handleCodeReviewExport(req, res);
  // v1.13.1：审查记忆 / 误报抑制（GET 列表 / POST 标记 / POST 清除，均需本地令牌）
  if (req.method === "GET" && url === "/api/code/review/memory") return handleReviewMemoryGet(req, res);
  if (req.method === "POST" && url === "/api/code/review/memory/mark") return handleReviewMemoryMark(req, res);
  if (req.method === "POST" && url === "/api/code/review/memory/clear") return handleReviewMemoryClear(req, res);
  // v1.13.2：保存即审（watch / 收件箱 / 增量计划），均需本地令牌
  if (req.method === "GET" && url === "/api/code/watch") return handleReviewWatchGet(req, res);
  if (req.method === "POST" && url === "/api/code/watch") return handleReviewWatchSet(req, res);
  if (req.method === "POST" && url === "/api/code/watch/clear") return handleReviewWatchClear(req, res);
  if (req.method === "POST" && url === "/api/code/watch/tick") return handleReviewWatchTick(req, res);
  if (req.method === "POST" && url === "/api/code/review/incremental/plan") return handleReviewIncrementalPlan(req, res);
  if (req.method === "POST" && url === "/api/code/review/compare3") return handleCodeReviewCompare3(req, res);
  if (req.method === "GET" && url === "/api/cloud/config") return handleCloudConfigGet(req, res);
  if (req.method === "POST" && url === "/api/cloud/config") return handleCloudConfigPost(req, res);

  // ---- 工作区（文件管理） ----
  if (url.startsWith("/api/workspace/")) {
    const act = url.slice("/api/workspace/".length);
    const qs = new URLSearchParams((req.url ?? "").split("?")[1] ?? "");
    try {
      if (req.method === "GET" && act === "list") return sendJson(res, 200, await wsList(qs.get("dir") ?? ""));
      if (req.method === "GET" && act === "read") return sendJson(res, 200, await wsRead(qs.get("path") ?? ""));
      if (req.method === "POST") {
        let body = {};
        try {
          body = await readBody(req);
        } catch (e) {
          const code = e?.code === "BODY_TOO_LARGE" ? 413 : 400;
          return sendJson(res, code, { error: { message: e?.message ?? "JSON 解析失败" } });
        }
        if (act === "save") return sendJson(res, 200, await wsSave(body.path, body.content));
        if (act === "mkdir") {
          const full = wsResolve(body.path);
          if (!wsRel(full)) throw new Error("非法目录");
          await mkdir(full, { recursive: true });
          return sendJson(res, 200, { path: wsRel(full) });
        }
        if (act === "rename") {
          const from = wsResolve(body.from);
          const to = wsResolve(body.to);
          if (!wsRel(from) || !wsRel(to)) throw new Error("非法路径");
          await rename(from, to);
          return sendJson(res, 200, { path: wsRel(to) });
        }
        if (act === "delete") {
          const full = wsResolve(body.path);
          if (!wsRel(full)) throw new Error("不能删工作区根目录");
          const st = await stat(full);
          if (st.isDirectory()) {
            const left = await readdir(full);
            if (left.length) throw new Error("目录不为空，先清空里面的文件");
            await rmdir(full);
          } else {
            await unlink(full);
          }
          return sendJson(res, 200, { ok: true });
        }
        if (act === "upload") {
          const full = wsResolve(body.path);
          if (!wsRel(full)) throw new Error("非法路径");
          const buf = Buffer.from(String(body.data ?? ""), "base64");
          if (!buf.length) throw new Error("空文件");
          if (buf.length > WS_MAX_UPLOAD) throw new Error("文件超过 10MB");
          await mkdir(path.dirname(full), { recursive: true });
          await writeFile(full, buf);
          return sendJson(res, 200, { path: wsRel(full), size: buf.length });
        }
        return sendJson(res, 405, { error: { message: "不支持的操作" } });
      }
      return sendJson(res, 405, { error: { message: "不支持的方法" } });
    } catch (err) {
      return sendJson(res, 400, { error: { message: String(err?.message ?? err) } });
    }
  }

  // ---- 本地模型嗅探：配置 / 扫描 / 收录 ----
  // ---------------------------------------------------------------- 模型下载
  // ---------------------------------------------------------------- 插件
  if (req.method === "GET" && url === "/api/plugins") {
    return sendJson(res, 200, {
      dir: PLUGIN_DIR,
      loadedAt: pluginState.loadedAt,
      items: pluginState.items.map((x) => ({
        file: x.file, name: x.name, ok: x.ok, disabled: Boolean(x.disabled),
        description: x.ok && !x.disabled ? x.description : "", error: x.ok ? "" : x.error,
      })),
    });
  }
  if (req.method === "POST" && url === "/api/plugins/reload") {
    await loadPlugins();
    return sendJson(res, 200, { ok: true, count: activePlugins().length, items: pluginState.items.length });
  }
  if (req.method === "POST" && url === "/api/plugins/toggle") {
    let body;
    try { body = await readBody(req); } catch (e) {
      return sendJson(res, 400, { error: { message: e?.message ?? "JSON 解析失败" } });
    }
    const file = String(body?.file ?? "");
    if (!/^[A-Za-z0-9._-]+\.(mjs|js)$/i.test(file)) return sendJson(res, 400, { error: { message: "非法的插件文件名" } });
    const cfg = await readPluginConfig();
    const off = new Set(cfg.disabled);
    if (body.enabled) off.delete(file);
    else off.add(file);
    await writePluginConfig({ disabled: [...off] });
    await loadPlugins();
    log("插件" + (body.enabled ? "启用" : "禁用") + " " + file);
    return sendJson(res, 200, {
      ok: true,
      count: activePlugins().length,
      items: pluginState.items.map((x) => ({
        file: x.file, name: x.name, ok: x.ok, disabled: Boolean(x.disabled),
        description: x.ok && !x.disabled ? x.description : "", error: x.ok ? "" : x.error,
      })),
    });
  }
  if (req.method === "POST" && url === "/api/plugins/open") {
    try {
      const child = spawn("explorer.exe", [PLUGIN_DIR], { detached: true, stdio: "ignore" });
      child.unref();
      return sendJson(res, 200, { ok: true, dir: PLUGIN_DIR });
    } catch (e) {
      return sendJson(res, 500, { error: { message: String(e?.message ?? e) } });
    }
  }

  // ---------------------------------------------------------------- 首次使用引导
  if (url === "/api/onboarding") {
    if (req.method === "GET") {
      const o = await readOnboarding();
      const models = await scanModels().catch(() => []);
      return sendJson(res, 200, {
        done: Boolean(o.done),
        readmeShown: Boolean(o.readmeShown),
        scannedAt: o.scannedAt ?? 0,
        models: models.length,
      });
    }
    if (req.method === "POST") {
      let body = {};
      try { body = await readBody(req); } catch {}
      const o = await readOnboarding();
      const next = {
        ...o,
        done: body.done === undefined ? Boolean(o.done) : Boolean(body.done),
        // 首启「使用说明」弹窗是否已经看过：只看服务端这份状态，和浏览器 localStorage 无关
        readmeShown: body.readmeShown === undefined ? Boolean(o.readmeShown) : Boolean(body.readmeShown),
        scannedAt: body.scanned ? Date.now() : (o.scannedAt ?? 0),
        updatedAt: Date.now(),
      };
      await writeOnboardingState(next);
      return sendJson(res, 200, { ok: true, ...next });
    }
  }

  // ---------------------------------------------------------------- 使用说明（README）
  if (req.method === "GET" && url === "/api/readme") {
    const o = await readOnboarding().catch(() => ({}));
    const r = await loadReadme();
    return sendJson(res, 200, {
      name: APP_NAME,
      version: APP_VERSION,
      seen: Boolean(o.readmeShown),
      markdown: r.markdown,
      source: r.source,
    });
  }
  if (req.method === "GET" && url === "/api/download/catalog") {
    return sendJson(res, 200, {
      channels: [
        { id: "modelscope", label: "ModelScope（国内，推荐）", ok: true },
        { id: "manual", label: "其他通道 / 自定义链接", ok: true },
      ],
      models: DOWNLOAD_CATALOG,
      states: downloadState(),
    });
  }
  if (req.method === "GET" && url === "/api/download/state") {
    return sendJson(res, 200, downloadState());
  }
  if (req.method === "POST" && url === "/api/download/start") {
    if (req.headers["x-local-token"] !== LOCAL_TOKEN) {
      return sendJson(res, 403, { error: { message: "缺少本地令牌，拒绝下载" } });
    }
    let body;
    try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { error: { message: e?.message ?? "JSON 解析失败" } }); }
    let target = null;
    if (body.id) {
      target = DOWNLOAD_CATALOG.find((m) => m.id === String(body.id));
      if (!target) return sendJson(res, 400, { error: { message: "未知的下载项" } });
    } else if (body.url) {
      // 「其他通道」：任何 http(s) 直链，文件名从链接末尾推
      const u = String(body.url);
      if (!/^https?:\/\//i.test(u)) return sendJson(res, 400, { error: { message: "只接受 http(s) 链接" } });
      const guess = decodeURIComponent(u.split("?")[0].split("/").pop() || "download.gguf");
      const name = String(body.name ?? guess).replace(/[^A-Za-z0-9._-]+/g, "_");
      if (!/\.gguf$/i.test(name)) return sendJson(res, 400, { error: { message: "文件名必须以 .gguf 结尾" } });
      target = { id: "manual", channel: "manual", label: name, file: name, url: u, sizeMB: 0, note: "自定义链接" };
    } else {
      return sendJson(res, 400, { error: { message: "缺少 id 或 url" } });
    }
    try {
      const r = await startDownload(target);
      return sendJson(res, 200, { ok: true, file: r.file, totalMB: Number((r.total / 1048576).toFixed(1)) });
    } catch (e) {
      return sendJson(res, 409, { error: { message: String(e?.message ?? e) } });
    }
  }
  if (req.method === "POST" && url === "/api/download/cancel") {
    if (req.headers["x-local-token"] !== LOCAL_TOKEN) {
      return sendJson(res, 403, { error: { message: "缺少本地令牌" } });
    }
    const r = cancelDownload();
    return sendJson(res, 200, { ok: true, ...r });
  }
  if (url === "/api/discover/config") {
    try {
      if (req.method === "GET") {
        const d = await readDiscovery();
        return sendJson(res, 200, {
          ...d,
          modelDir: MODEL_DIR,
          home: os.homedir(),
          common: commonRoots(),
          existing: await existingRoots(),
        });
      }
      if (req.method === "POST") {
        let body = {};
        try {
          body = await readBody(req);
        } catch (e) {
          const code = e?.code === "BODY_TOO_LARGE" ? 413 : 400;
          return sendJson(res, code, { error: { message: e?.message ?? "JSON 解析失败" } });
        }
        return sendJson(res, 200, await writeDiscovery(body ?? {}));
      }
      return sendJson(res, 405, { error: { message: "不支持的方法" } });
    } catch (err) {
      return sendJson(res, 500, { error: { message: String(err?.message ?? err) } });
    }
  }

  if (req.method === "POST" && url === "/api/discover/scan") {
    let body = {};
    try {
      body = await readBody(req);
    } catch (e) {
      const code = e?.code === "BODY_TOO_LARGE" ? 413 : 400;
      return sendJson(res, code, { error: { message: e?.message ?? "JSON 解析失败" } });
    }
    try {
      const cfg = await readDiscovery();
      const dirs = Array.isArray(body.dirs) && body.dirs.length ? body.dirs : cfg.customDirs;
      const result = await scanForModels({ includeDefaults: body.includeDefaults !== false, dirs });
      return sendJson(res, 200, result);
    } catch (err) {
      return sendJson(res, 500, { error: { message: String(err?.message ?? err) } });
    }
  }

  if (req.method === "POST" && url === "/api/discover/adopt") {
    let body = {};
    try {
      body = await readBody(req);
    } catch (e) {
      const code = e?.code === "BODY_TOO_LARGE" ? 413 : 400;
      return sendJson(res, code, { error: { message: e?.message ?? "JSON 解析失败" } });
    }
    const paths = Array.isArray(body.paths) ? body.paths.slice(0, 50) : [];
    if (!paths.length) return sendJson(res, 400, { error: { message: "没有选中要收录的模型" } });
    const results = [];
    for (const p of paths) {
      try {
        results.push({ path: p, ...(await adoptModel(p)) });
      } catch (err) {
        results.push({ path: p, ok: false, error: String(err?.message ?? err) });
      }
    }
    return sendJson(res, 200, { results, models: await scanModels() });
  }

  // ---- 自动标题：让主模型起个短标题（独立 512 小 context，不碰对话的 KV） ----
  if (req.method === "POST" && url.startsWith("/api/sessions/") && url.endsWith("/auto-title")) {
    return handleAutoTitle(res, url);
  }

  // ---- 会话备份：设置 / 立即备份 / 可选的磁盘列表 ----
  if (url === "/api/backup") {
    if (req.method === "GET") {
      const config = await readBackupConfig();
      let dir = "";
      try { dir = resolveBackupDir(config.dir); } catch {}
      const sessions = (await listSessionFiles()).length;
      return sendJson(res, 200, {
        config,
        dir,
        dirError: config.dir && !dir ? "当前配置的目录不合法" : "",
        sameDrive: sameDriveAsModel(dir),
        modelRoot: path.parse(path.resolve(MODEL_DIR)).root,
        sessionDir: SESSION_DIR,
        sessions,
        running: backupState.running,
        lastRunAt: backupState.lastRunAt,
        status: backupState.lastResult,
      });
    }
    if (req.method === "POST") {
      let body;
      try { body = await readBody(req); } catch (e) {
        return sendJson(res, e?.code === "BODY_TOO_LARGE" ? 413 : 400, { error: { message: e?.message ?? "JSON 解析失败" } });
      }
      let dir = "";
      try { dir = resolveBackupDir(body.dir); } catch (e) {
        return sendJson(res, 400, { error: { message: String(e?.message ?? e) } });
      }
      if (body.enabled && !dir) return sendJson(res, 400, { error: { message: "先填一个备份目录，再打开自动备份" } });
      // 保存时就把目录建出来试写一次：盘没插/没权限当场报，而不是等半夜备份失败
      if (dir) {
        try { await ensureDirWritable(dir); } catch (e) {
          return sendJson(res, 400, { error: { message: "备份目录不可写：" + String(e?.message ?? e) } });
        }
      }
      const config = await writeBackupConfig({ enabled: Boolean(body.enabled), dir, keepDays: body.keepDays, intervalMin: body.intervalMin });
      log("会话备份设置：" + (config.enabled ? "开" : "关") + " → " + (config.dir || "（未设置）"));
      return sendJson(res, 200, { config, dir: config.dir, sameDrive: sameDriveAsModel(config.dir), sessions: (await listSessionFiles()).length });
    }
    return sendJson(res, 405, { error: { message: "不支持的方法" } });
  }
  if (url === "/api/backup/run" && req.method === "POST") {
    const r = await runBackup("manual");
    if (r.skipped === "no-dir") return sendJson(res, 400, { error: { message: "还没设置备份目录" } });
    if (r.skipped === "busy") return sendJson(res, 409, { error: { message: "上一次备份还没跑完" } });
    return sendJson(res, 200, { ...r, sameDrive: sameDriveAsModel(r.dir) });
  }
  if (url === "/api/backup/drives" && req.method === "GET") {
    return sendJson(res, 200, { drives: await listDrives(), modelRoot: path.parse(path.resolve(MODEL_DIR)).root, sessionDir: SESSION_DIR });
  }

  // ---- 从备份恢复：列出备份里的会话 / 用备份覆盖本机的那一份 ----
  if (req.method === "GET" && url === "/api/backup/sessions") {
    const cfg = await readBackupConfig();
    let dir = "";
    try { dir = resolveBackupDir(cfg.dir); } catch { dir = ""; }
    if (!dir) return sendJson(res, 400, { error: { message: "还没设置备份目录" } });
    const files = (await readdir(path.join(dir, "sessions")).catch(() => [])).filter((f) => f.toLowerCase().endsWith(".json"));
    const list = [];
    for (const f of files.slice(0, 200)) {
      const full = path.join(dir, "sessions", f);
      let st;
      try { st = await stat(full); } catch { continue; }
      let raw = null;
      try { raw = JSON.parse(await readFile(full, "utf8")); } catch {}
      const id = String(raw?.id ?? f.replace(/\.json$/i, ""));
      if (!SESSION_ID_RE.test(id)) continue;
      const messages = Array.isArray(raw?.messages) ? raw.messages : [];
      const cur = await readSession(id);
      list.push({
        id,
        title: String(raw?.title ?? "").trim() || deriveTitle(messages),
        messages: messages.length,
        turns: messages.filter((m) => m && m.role === "user").length,
        backupAt: Math.round(st.mtimeMs),
        bytes: st.size,
        inWorkspace: Boolean(cur),
        workspaceMessages: cur ? cur.messages.length : 0,
      });
    }
    list.sort((a, b) => b.backupAt - a.backupAt);
    return sendJson(res, 200, { dir, sessions: list });
  }
  if (req.method === "POST" && url === "/api/backup/restore") {
    if (req.headers["x-local-token"] !== LOCAL_TOKEN) {
      return sendJson(res, 403, { error: { message: "缺少本地令牌，拒绝从备份恢复" } });
    }
    let body;
    try { body = await readBody(req); } catch (e) {
      return sendJson(res, 400, { error: { message: e?.message ?? "JSON 解析失败" } });
    }
    const id = String(body?.id ?? "");
    if (!sessionFile(id)) return sendJson(res, 400, { error: { message: "非法的会话 id" } });
    const cfg = await readBackupConfig();
    let dir = "";
    try { dir = resolveBackupDir(cfg.dir); } catch { dir = ""; }
    if (!dir) return sendJson(res, 400, { error: { message: "还没设置备份目录" } });
    let raw = null;
    try { raw = JSON.parse(await readFile(path.join(dir, "sessions", id + ".json"), "utf8")); } catch {
      return sendJson(res, 404, { error: { message: "备份里没有这个会话" } });
    }
    // 走 writeSession：覆盖前会先留一份快照，所以恢复错了还能从「历史版本」撤回来
    const saved = await writeSession(id, {
      title: String(raw?.title ?? ""),
      messages: Array.isArray(raw?.messages) ? raw.messages : [],
      model: String(raw?.model ?? ""),
      renamed: Boolean(raw?.renamed),
    });
    log("从备份恢复会话 " + id + " ← " + dir);
    return sendJson(res, 200, { ok: true, id, messages: saved.messages?.length ?? 0, title: saved.displayTitle ?? saved.title ?? "" });
  }


  // ---- 文档检索（RAG：workspace 文档 → BM25） ----
  if (url === "/api/rag/status" && req.method === "GET") {
    await ragEnsure();
    return sendJson(res, 200, ragStatus());
  }
  if (url === "/api/rag/rebuild" && req.method === "POST") {
    const r = await ragEnsure(true);
    log("文档索引重建：" + r.files + " 个文件 / " + r.chunks + " 段");
    return sendJson(res, 200, Object.assign({ ok: true }, ragStatus(), r));
  }
  if (url.startsWith("/api/rag/search") && req.method === "GET") {
    const u = new URLSearchParams((req.url ?? "").split("?")[1] ?? "");
    const q = String(u.get("q") || "").trim();
    if (!q) return sendJson(res, 400, { error: { message: "缺少 q" } });
    await ragEnsure();
    const k = Math.min(20, Math.max(1, Number(u.get("k")) || 5));
    const hits = ragSearch(q, k);
    return sendJson(res, 200, {
      q,
      count: hits.length,
      hits: hits.map((h) => ({ file: h.file, score: Math.round(h.score * 100) / 100, text: h.text.slice(0, 600) })),
      status: ragStatus(),
    });
  }
  // ---- 工具清单（只读，给界面、终端 TUI 与探针看） ----
  // v1.7.0：多返回 args（名字/类型/是否必填/说明），终端里做补全与帮助时要显示参数；
  // 原来的 name/description/params 三个字段保持不动（老探针按它断言）。
  if (url === "/api/tools" && req.method === "GET") {
    const reg = buildToolRegistry([], null, { web: true });
    return sendJson(res, 200, {
      tools: reg.defs.map((d) => {
        const props = (d.params && d.params.properties) || {};
        const required = Array.isArray(d.params && d.params.required) ? d.params.required : [];
        return {
          name: d.name,
          description: d.description,
          params: Object.keys(props),
          args: Object.keys(props).map((k) => ({
            name: k,
            type: String((props[k] && props[k].type) || "string"),
            required: required.includes(k),
            description: String((props[k] && props[k].description) || ""),
          })),
          required,
        };
      }),
    });
  }
  // ---- 执行单个工具（v1.7.0，终端 TUI 的 /tool 用；会读写文件/跑代码，必须带令牌） ----
  if (url === "/api/tool" && req.method === "POST") {
    if (req.headers["x-local-token"] !== LOCAL_TOKEN) {
      return sendJson(res, 403, { error: { message: "缺少或错误的本地令牌（x-local-token）" } });
    }
    let body;
    try {
      body = await readBody(req);
    } catch (e) {
      return sendJson(res, e?.code === "BODY_TOO_LARGE" ? 413 : 400, { error: { message: e?.message ?? "JSON 解析失败" } });
    }
    const name = String(body?.name ?? "").trim();
    if (!name) return sendJson(res, 400, { error: { message: "缺少 name（工具名）" } });
    const args = body?.args === undefined || body?.args === null ? {} : body.args;
    if (typeof args !== "object" || Array.isArray(args)) {
      return sendJson(res, 400, { error: { message: "args 必须是对象（JSON）" } });
    }
    const reg = buildToolRegistry([], null, { web: true });
    const def = reg.defs.find((d) => d.name === name);
    if (!def) {
      return sendJson(res, 404, {
        error: { message: "没有这个工具：" + name, available: reg.defs.map((d) => d.name) },
      });
    }
    try {
      const t0 = Date.now();
      const entry = await def.run(args);
      return sendJson(res, 200, { ok: true, tool: name, ms: entry?.ms ?? Date.now() - t0, result: entry?.result ?? null });
    } catch (e) {
      // 工具自己已经 catch 成 {error} 的会走上面；这里是 run 抛出来的真异常
      return sendJson(res, 500, { error: { message: "工具执行失败：" + String(e?.message ?? e) } });
    }
  }
  // ---- 会话搜索：标题 + 正文，返回第一条命中附近的片段 ----
  if (req.method === "GET" && url.startsWith("/api/sessions/search")) {
    const u = new URLSearchParams((req.url ?? "").split("?")[1] ?? "");
    const q = String(u.get("q") || "").trim();
    if (!q) return sendJson(res, 200, { q, total: 0, sessions: [], truncated: false });
    if (q.length > 100) return sendJson(res, 400, { error: { message: "搜索词太长（最多 100 字）" } });
    const needle = q.toLowerCase();
    const all = await listSessions();
    const results = [];
    let scanned = 0;
    for (const s of all) {
      if (results.length >= 50) break;
      const full = sessionFile(s.id);
      if (!full) continue;
      let raw = null;
      try { raw = JSON.parse(await readFile(full, "utf8")); } catch { continue; }
      scanned += 1;
      const msgs = Array.isArray(raw.messages) ? raw.messages.slice(0, 400) : [];
      const title = String(raw.title ?? "").trim() || s.title;
      let hits = 0;
      let snippet = "";
      const countIn = (str) => {
        const low = String(str).toLowerCase();
        let n = 0;
        let i = 0;
        while ((i = low.indexOf(needle, i)) >= 0) { n += 1; i += needle.length || 1; }
        return n;
      };
      hits += countIn(title);
      if (String(title).toLowerCase().includes(needle)) snippet = String(title);
      for (const m of msgs) {
        const c = String(m && m.content ? m.content : "");
        if (!c) continue;
        const n = countIn(c);
        if (!n) continue;
        hits += n;
        if (!snippet) {
          const i = c.toLowerCase().indexOf(needle);
          const from = Math.max(0, i - 36);
          snippet = c.slice(from, i + needle.length + 60).replace(/\s+/g, " ").trim();
          if (from > 0) snippet = "…" + snippet;
        }
      }
      if (hits) results.push({ id: s.id, title, model: s.model, updatedAt: s.updatedAt, turns: s.turns, hits, snippet });
    }
    results.sort((a, b) => b.updatedAt - a.updatedAt);
    return sendJson(res, 200, { q, total: results.length, sessions: results, scanned });
  }

  // ---- 多会话（对话列表）：/api/sessions 与 /api/sessions/<id> ----
  // ---- 会话历史版本：列表 / 回滚。回滚前同样会留档，所以回滚本身也能撤销 ----
  if (req.method === "GET" && /^\/api\/sessions\/[^/]+\/snapshots$/.test(url)) {
    const id = decodeURIComponent(url.slice("/api/sessions/".length, -"/snapshots".length));
    if (!sessionFile(id)) return sendJson(res, 400, { error: { message: "非法" + "的会话 id" } });
    const days = await readdir(SNAPSHOT_DIR).catch(() => []);
    const list = [];
    for (const day of days.sort().reverse()) {
      const files = await readdir(path.join(SNAPSHOT_DIR, day)).catch(() => []);
      for (const f of files.sort().reverse()) {
        if (!f.startsWith(id + ".")) continue;
        const full = path.join(SNAPSHOT_DIR, day, f);
        let size = 0;
        try { size = (await stat(full)).size; } catch { continue; }
        let messages = null, title = "";
        if (size < 1024 * 1024) {
          try {
            const j = JSON.parse(await readFile(full, "utf8"));
            messages = Array.isArray(j.messages) ? j.messages.length : 0;
            title = String(j.title ?? "");
          } catch {}
        }
        list.push({ file: day + "/" + f, day, size, messages, title });
      }
    }
    return sendJson(res, 200, { snapshots: list.slice(0, 40), dir: SNAPSHOT_DIR, keepDays: SNAPSHOT_DAYS });
  }
  if (req.method === "POST" && /^\/api\/sessions\/[^/]+\/restore$/.test(url)) {
    if (req.headers["x-local-token"] !== LOCAL_TOKEN) {
      return sendJson(res, 403, { error: { message: "缺少本地令牌，拒绝回滚" } });
    }
    const id = decodeURIComponent(url.slice("/api/sessions/".length, -"/restore".length));
    if (!sessionFile(id)) return sendJson(res, 400, { error: { message: "非法" + "的会话 id" } });
    let body;
    try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { error: { message: e?.message ?? "JSON 解析失败" } }); }
    const rel = String(body.file ?? "");
    const day = path.dirname(rel);
    const base = path.basename(rel);
    // 只认 <yyyy-mm-dd>/<id>.<hh-mm-ss>.json，杜绝 path traversal
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !base.startsWith(id + ".") || !/\.json$/.test(base)) {
      return sendJson(res, 400, { error: { message: "非法" + "的快照名" } });
    }
    let snap;
    try {
      snap = JSON.parse(await readFile(path.join(SNAPSHOT_DIR, day, base), "utf8"));
    } catch {
      return sendJson(res, 404, { error: { message: "快照不存在或已损坏" } });
    }
    const saved = await writeSession(id, {
      messages: Array.isArray(snap.messages) ? snap.messages : [],
      title: String(snap.title ?? ""),
      model: String(snap.model ?? ""),
      renamed: Boolean(snap.renamed),
    });
    log("会话回滚 " + id + " ← " + rel);
    return sendJson(res, 200, {
      ok: true,
      id,
      messages: saved.messages?.length ?? 0,
      title: saved.displayTitle ?? saved.title ?? "",
    });
  }
  if (url === "/api/sessions" || url.startsWith("/api/sessions/")) {
    const seg = url.slice("/api/sessions".length).replace(/^\//, "");
    try {
      if (!seg) {
        if (req.method === "GET") return sendJson(res, 200, { dir: SESSION_DIR, sessions: await listSessions() });
        if (req.method === "POST") {
          let body = {};
          try {
            body = await readBody(req);
          } catch (e) {
            const code = e?.code === "BODY_TOO_LARGE" ? 413 : 400;
            return sendJson(res, code, { error: { message: e?.message ?? "JSON 解析失败" } });
          }
          const id = newSessionId();
          const s = await writeSession(id, {
            title: String(body.title ?? ""),
            model: state.file ?? "",
            messages: Array.isArray(body.messages) ? body.messages : [],
          });
          log(`新建会话 ${id}`);
          return sendJson(res, 200, s);
        }
        return sendJson(res, 405, { error: { message: "不支持的方法" } });
      }
      if (!sessionFile(seg)) return sendJson(res, 400, { error: { message: "非法的会话 id" } });
      if (req.method === "GET") {
        const s = await readSession(seg);
        if (!s) return sendJson(res, 404, { error: { message: "会话不存在" } });
        return sendJson(res, 200, s);
      }
      if (req.method === "PUT" || req.method === "POST") {
        let body;
        try {
          body = await readBody(req);
        } catch (e) {
          const code = e?.code === "BODY_TOO_LARGE" ? 413 : 400;
          return sendJson(res, code, { error: { message: e?.message ?? "JSON 解析失败" } });
        }
        const s = await writeSession(seg, body ?? {});
        return sendJson(res, 200, { ok: true, id: s.id, title: s.title, updatedAt: s.updatedAt });
      }
      if (req.method === "DELETE") {
        // 删除前也留档：这是最容易丢数据的动作（10-25 那次 wipe 就是连删 13 条）
        try {
          const raw = await readFile(sessionFile(seg), "utf8");
          await snapshotBeforeWrite(seg, raw);
        } catch {}
        await unlink(sessionFile(seg)).catch(() => {});
        log(`删除会话 ${seg}`);
        return sendJson(res, 200, { ok: true, id: seg });
      }
      return sendJson(res, 405, { error: { message: "不支持的方法" } });
    } catch (err) {
      return sendJson(res, 500, { error: { message: String(err?.message ?? err) } });
    }
  }

  // ---- 多回答预加载：能力核算 → 预加载 → 释放 ----
  if (req.method === "GET" && (url === "/api/capacity" || url === "/api/preload")) {
    const q = (req.url ?? "").split("?")[1] ?? "";
    const files = [];
    for (const [k, v] of new URLSearchParams(q)) {
      if (k === "files" || k === "file") {
        for (const f of String(v).split(",")) {
          const s = f.trim();
          if (s && !s.includes("/") && !s.includes("\\") && !s.includes("..")) files.push(s);
        }
      }
    }
    try {
      if (url === "/api/preload") {
        return sendJson(res, 200, { extras: extrasSummary(), context: PRELOAD_CONTEXT });
      }
      return sendJson(res, 200, await capacityReport(files));
    } catch (err) {
      return sendJson(res, 500, { error: { message: String(err?.message ?? err) } });
    }
  }

  if (req.method === "POST" && url === "/api/preload") {
    let body = {};
    try {
      body = await readBody(req);
    } catch (e) {
      const code = e?.code === "BODY_TOO_LARGE" ? 413 : 400;
      return sendJson(res, code, { error: { message: e?.message ?? "JSON 解析失败" } });
    }
    const req_files = (Array.isArray(body.files) ? body.files : [])
      .map((f) => String(f ?? "").trim())
      .filter((f) => f && !f.includes("/") && !f.includes("\\") && !f.includes(".."));
    if (!req_files.length) return sendJson(res, 400, { error: { message: "没有指定要预加载的模型" } });

    // 硬闸：内存根本不够就不装。UI 里的弹窗是提醒，这里是不让步的那道。
    if (body.force !== true) {
      const cap = await capacityReport(req_files);
      if (cap.verdict === "insufficient") {
        return sendJson(res, 409, {
          error: { message: `内存不足，拒绝预加载：${cap.advice}`, capacity: cap },
        });
      }
    }
    if (!llama) return sendJson(res, 409, { error: { message: "推理引擎尚未初始化" } });

    const results = [];
    for (const f of req_files.slice(0, 4)) {
      try {
        results.push({ ...(await preloadModel(f)) });
      } catch (err) {
        const msg = String(err?.message ?? err);
        log(`预加载失败 ${f}:`, msg);
        results.push({ file: f, ok: false, error: msg });
      }
    }
    return sendJson(res, 200, { results, extras: extrasSummary() });
  }

  if (req.method === "POST" && url === "/api/preload/clear") {
    let body = {};
    try {
      body = await readBody(req);
    } catch {}
    const only = Array.isArray(body?.files) ? body.files.map((f) => String(f)) : [];
    // 释放清单由服务端给出（谁真的被释放了、多大），前端不要再用自己的快照去猜：
    // 页面里的 preloadExtras 会被 3 秒轮询改写，靠差集算"释放了谁"会漏提示
    const beforeList = extrasSummary().files;
    const targets = only.length ? only : beforeList.map((x) => x.file);
    const cleared = [];
    for (const f of targets) {
      const meta = beforeList.find((x) => x.file === f);
      if (await disposeExtra(f)) cleared.push({ file: f, sizeGB: meta?.sizeGB ?? 0 });
    }
    return sendJson(res, 200, { ok: true, freed: cleared.length, cleared, extras: extrasSummary() });
  }

  // ---- 第二意见：临时换上被 @ 的模型作答，答完把主模型装回来 ----
  if (req.method === "POST" && url === "/api/second-opinion") {
    return handleSecondOpinion(req, res);
  }

  // ---- 代码块运行 ----
  // 从界面里拉起命令行终端：开一个新的控制台窗口跑 app\localai.cmd（里面是 localai-tui）。
  // 用 start 而不是直接 spawn，是为了让 TUI 拿到真 TTY——没有 TTY 它只能降级成逐行模式。
  if (req.method === "POST" && url === "/api/terminal/open") {
    if (req.headers["x-local-token"] !== LOCAL_TOKEN) {
      return sendJson(res, 403, { error: { message: "缺少本地令牌，拒绝打开终端" } });
    }
    const cmdFile = path.join(HERE, "localai-tui.cmd");
    if (!existsSync(cmdFile)) {
      return sendJson(res, 500, { error: { message: "找不到 localai-tui.cmd：" + cmdFile } });
    }
    try {
      const child = spawn("cmd.exe", ["/c", "start", "", "localai-tui.cmd"], {
        cwd: HERE,
        detached: true,
        stdio: "ignore",
        windowsHide: false,
      });
      child.unref();
      log("已打开终端窗口");
      return sendJson(res, 200, { ok: true, cmd: cmdFile });
    } catch (e) {
      return sendJson(res, 500, { error: { message: String(e?.message ?? e) } });
    }
  }
  if (req.method === "GET" && url === "/api/run/langs") {
    return sendJson(res, 200, { langs: runLangInfo() });
  }
  if (req.method === "POST" && url === "/api/run") {
    if (req.headers["x-local-token"] !== LOCAL_TOKEN) {
      return sendJson(res, 403, { error: { message: "缺少本地令牌，拒绝执行" } });
    }
    let body;
    try {
      body = await readBody(req);
    } catch (e) {
      const code = e?.code === "BODY_TOO_LARGE" ? 413 : 400;
      return sendJson(res, code, { error: { message: e?.message ?? "JSON 解析失败" } });
    }
    const raw = String(body.lang ?? "").toLowerCase().trim();
    const lang = RUN_ALIAS[raw];
    if (!lang) return sendJson(res, 400, { error: { message: "暂不支持 " + (raw || "该语言") } });
    const code = String(body.code ?? "");
    if (!code.trim()) return sendJson(res, 400, { error: { message: "代码为空" } });
    if (code.length > RUN_CODE_LIMIT) return sendJson(res, 413, { error: { message: "代码太长（上限 200KB）" } });
    const result = await runCode(lang, code);
    if (result.error) return sendJson(res, 400, { error: { message: result.error } });
    log("运行代码", lang, "exit=" + result.code, result.ms + "ms");
    return sendJson(res, 200, result);
  }

  // ---- 语音合成 ----
  if (req.method === "GET" && url === "/api/tts/state") {
    return sendJson(res, 200, await ttsState());
  }

  if (req.method === "POST" && url === "/api/tts") {
    let body;
    try {
      body = await readBody(req);
    } catch (e) {
      const code = e?.code === "BODY_TOO_LARGE" ? 413 : 400;
      return sendJson(res, code, { error: { message: e?.message ?? "JSON 解析失败" } });
    }
    const st = await ttsState();
    const voiceId = String(body.voice ?? st.voices[0]?.id ?? "sapi:huihui");
    const speed = Math.max(0.6, Math.min(1.8, Number(body.speed) || 1));
    try {
      const t0 = Date.now();
      const out = await synthesize(String(body.text ?? ""), voiceId, speed);
      log(`TTS ${out.engine} ${voiceId} ${speed}x ${body.text?.length ?? 0} 字 → ${(out.buf.length / 1024).toFixed(0)} KB / ${Date.now() - t0}ms`);
      pruneTtsCache(); // 不等待
      res.writeHead(200, {
        "content-type": out.mime,
        "content-length": out.buf.length,
        "cache-control": "no-store",
      });
      return res.end(out.buf);
    } catch (err) {
      log("TTS 失败:", err?.message ?? err);
      return sendJson(res, 500, { error: { message: String(err?.message ?? err) } });
    }
  }

  if (req.method === "GET" && url.startsWith("/v1/models")) {
    return sendJson(res, 200, {
      object: "list",
      data: state.file
        ? [{ id: state.file.replace(/\.gguf$/i, ""), object: "model", created: 0, owned_by: "local" }]
        : [],
    });
  }

  if (req.method === "POST" && url.startsWith("/v1/chat/completions")) {
    let payload;
    try {
      payload = await readBody(req);
    } catch (e) {
      const code = e?.code === "BODY_TOO_LARGE" ? 413 : 400;
      return sendJson(res, code, { error: { message: e?.message ?? "JSON 解析失败" } });
    }
    // 带图请求（images 数组 或 content 里的 image_url）走视觉 sidecar，无图保持原来的 nlc 路径
    const visionHit = collectVisionImages(payload);
    if (visionHit.images.length || visionHit.hasContentImage) return handleVisionChat(payload, res);
    return handleChat(payload, res);
  }

  // ---- 本地静态资源（KaTeX 等），保持断网可用 ----
  if (req.method === "GET" && url.startsWith("/vendor/")) {
    let rel;
    try {
      rel = decodeURIComponent(url.slice("/vendor/".length));
    } catch {
      return sendJson(res, 400, { error: { message: "路径编码非法" } });
    }
    const VENDOR = path.join(HERE, "vendor");
    const full = path.resolve(VENDOR, rel);
    // 只允许读 vendor 目录内部的文件
    if (!full.startsWith(path.resolve(VENDOR) + path.sep)) {
      return sendJson(res, 400, { error: { message: "非法路径" } });
    }
    const types = {
      ".js": "text/javascript; charset=utf-8",
      ".css": "text/css; charset=utf-8",
      ".woff2": "font/woff2",
      ".woff": "font/woff",
      ".ttf": "font/ttf",
      ".svg": "image/svg+xml",
      ".png": "image/png",
      ".json": "application/json; charset=utf-8",
    };
    const ct = types[path.extname(full).toLowerCase()];
    if (!ct) return sendJson(res, 404, { error: { message: "不支持的文件类型" } });
    try {
      const buf = await readFile(full);
      res.writeHead(200, {
        "content-type": ct,
        "content-length": buf.length,
        "cache-control": "public, max-age=86400",
      });
      return res.end(buf);
    } catch {
      return sendJson(res, 404, { error: { message: "文件不存在" } });
    }
  }

  sendJson(res, 404, { error: { message: `无此路由: ${req.method} ${url}` } });
}

// ---------------------------------------------------------------- 启动
// 便携版配置：契约面（环境变量）优先，其次 config.ini（开发目录没有该文件）
const CFG = await readConfigIni();
// 独显/设备选择：vkDevices = 逗号分隔的 Vulkan 设备号（空 = 全部设备）。
// GGML_VK_VISIBLE_DEVICES 必须在 llama 初始化之前进环境变量，所以放在启动段最早处读；
// 启动器（Launcher.cs）也会从同一个 config.ini 传这个值（发布包里走那条路）。
const VK_DEVICES_CFG = String(CFG.vkDevices ?? "").trim();
if (VK_DEVICES_CFG && !process.env.GGML_VK_VISIBLE_DEVICES) process.env.GGML_VK_VISIBLE_DEVICES = VK_DEVICES_CFG;
// 后端偏好：auto（默认，先试 Vulkan 再退 CPU）/ vulkan / cpu
const GPU_PREF = String(process.env.LOCALAI_GPU ?? CFG.gpu ?? "auto").toLowerCase();
/** 给界面看的后端说明：为什么是 CPU、缺什么 */
const backendNote = { text: "" };

/** 全新 Windows 最常见的坑：没有 MSVC 运行库，llama 原生模块直接加载不了 */
function hasMsvcp() {
  try {
    const sys = process.env.SystemRoot ?? "C:\\Windows";
    return existsSync(path.join(sys, "System32", "msvcp140.dll"));
  } catch {
    return false;
  }
}

log(`初始化 llama.cpp（偏好 ${GPU_PREF}）...`);
/** 崩溃记录：最近 10 分钟内崩溃两次以上，就别再赌 Vulkan 了，直接上 CPU */
const CRASH_LOG = path.join(HERE, "vulkan-crash.log");
async function recentCrashes() {
  try {
    const now = Date.now();
    const txt = await readFile(CRASH_LOG, "utf8");
    return txt
      .split("\n")
      .map((x) => Number(x.trim()))
      .filter((t) => t > 0 && now - t < 10 * 60 * 1000);
  } catch {
    return [];
  }
}
const crashes = await recentCrashes();
// build:"never" 很关键：默认的 "auto" 在找不到预编译包时会**悄悄去编译 llama.cpp**，
// 于是报出来的错误是 "spawn git ENOENT"（虚拟机里实测踩过），完全不指向真实原因。
// 禁止编译后，失败信息就是「预编译二进制加载不了」，配合下面的说明才说得通。
async function openLlama(gpu) {
  return await getLlama({ gpu, build: "never" });
}
function explain(err) {
  const msg = String(err?.message ?? err);
  if (/prebuilt|binary|addon|dlopen|LoadLibrary|module/i.test(msg) && !hasMsvcp()) {
    return msg + "\n\n最常见原因：系统缺少 Microsoft VC++ 运行库（msvcp140.dll）。" +
      "安装包目录里的 vc_redist.x64.exe（或 aka.ms/vs/17/release/vc_redist.x64.exe）后重新启动即可。";
  }
  return msg;
}

const wantVulkan = GPU_PREF !== "cpu";
const useCpu = GPU_PREF === "cpu" || crashes.length >= 2;
if (useCpu) {
  if (GPU_PREF === "cpu") {
    log("按配置强制使用 CPU 后端（config.ini 的 gpu=cpu）");
    backendNote.text = "已按配置强制使用 CPU";
  } else {
    log(`最近 10 分钟 Vulkan 崩溃 ${crashes.length} 次，改用 CPU 后端（更慢但稳定；删掉 ${CRASH_LOG} 可恢复 Vulkan）`);
    backendNote.text = "Vulkan 最近崩过两次，已自动切到 CPU";
  }
  llama = await openLlama(false);
  state.gpu = "cpu";
} else {
  try {
    llama = await openLlama("vulkan");
    state.gpu = "vulkan";
  } catch (err) {
    const why = explain(err);
    log("Vulkan 不可用，回退 CPU:", why);
    backendNote.text = "Vulkan 不可用，已回退 CPU：" + String(err?.message ?? err).slice(0, 160);
    llama = await openLlama(false);
    state.gpu = "cpu";
  }
}

/** llama 初始化后能列出的 Vulkan 设备名；数组顺序 = GGML_VK_VISIBLE_DEVICES 的编号（接口是 async） */
const gpuDeviceNames = await (async () => {
  try {
    const names = (await llama?.getGpuDeviceNames?.()) ?? [];
    return (Array.isArray(names) ? names : []).filter((n) => typeof n === "string" && n);
  } catch { return []; }
})();
if (gpuDeviceNames.length) {
  const vis = String(process.env.GGML_VK_VISIBLE_DEVICES ?? "").trim();
  log("Vulkan 设备：" + gpuDeviceNames.map((n, i) => i + "=" + n).join(" | ") + (vis ? "（只可见 " + vis + "）" : ""));
}

// ---------------------------------------------------------------- 代码块运行
/**
 * 执行页面里点「运行」的代码片段。
 * 限制：临时目录 + 10 秒超时 + 64KB 输出 + 进程树强杀；这不是安全沙箱，
 * 界面上必须写明"别运行来路不明的代码"。
 */
const RUN_TIMEOUT_MS = 10000;
/** 编译阶段单独放宽（冷机 MSVC/g++ 编译常 9–15s，和「运行 10s」混在一个超时里会误杀；见日志第三十四/五轮） */
const COMPILE_TIMEOUT_MS = 30000;
const RUN_OUT_LIMIT = 64 * 1024;
const RUN_CODE_LIMIT = 200 * 1024;
let runBusy = false;
let runLangsCache = null;
let runTools = null;

function whereExe(name) {
  try {
    const r = spawnSync("where.exe", [name], { windowsHide: true, encoding: "utf8", timeout: 4000 });
    if (r.status !== 0) return null;
    return (r.stdout || "").split(/\r?\n/).map((x) => x.trim()).filter(Boolean)[0] || null;
  } catch {
    return null;
  }
}

let vsDevCmdCache;
function findVsDevCmd() {
  if (vsDevCmdCache !== undefined) return vsDevCmdCache;
  vsDevCmdCache = null;
  const vswhere = "C:\\Program Files (x86)\\Microsoft Visual Studio\\Installer\\vswhere.exe";
  if (!existsSync(vswhere)) return null;
  try {
    const r = spawnSync(vswhere, ["-latest", "-products", "*", "-property", "installationPath"], { encoding: "utf8", windowsHide: true, timeout: 6000 });
    const root = (r.stdout || "").split(/\r?\n/).map((x) => x.trim()).filter(Boolean)[0];
    const bat = root ? path.join(root, "Common7", "Tools", "VsDevCmd.bat") : "";
    if (bat && existsSync(bat)) vsDevCmdCache = bat;
  } catch {}
  return vsDevCmdCache;
}

const RUN_ALIAS = {
  js: "javascript", javascript: "javascript", node: "javascript", mjs: "javascript",
  py: "python", python: "python", python3: "python",
  c: "c", cpp: "cpp", "c++": "cpp", cxx: "cpp", cc: "cpp",
  java: "java",
  go: "go", golang: "go",
  rust: "rust", rs: "rust",
};

function runLangInfo() {
  if (runLangsCache) return runLangsCache;
  const python = whereExe("python") || whereExe("python3") || (existsSync("C:\\Python314\\python.exe") ? "C:\\Python314\\python.exe" : null);
  const javac = whereExe("javac");
  const java = whereExe("java");
  const gpp = whereExe("g++");
  const clangpp = whereExe("clang++");
  const vc = findVsDevCmd();
  const go = whereExe("go");
  const rustc = whereExe("rustc");
  const cc = !!(gpp || clangpp || vc);
  runTools = { python, javac, java, gpp, clangpp, vc, go, rustc, node: process.execPath };
  runLangsCache = {
    javascript: { ok: true, label: "JavaScript" },
    python: { ok: !!python, label: "Python", hint: python ? "" : "未找到 python，装好后重启应用" },
    java: { ok: !!(javac && java), label: "Java", hint: javac && java ? "" : "未找到 JDK（javac/java），装好 JDK 17+ 后重启应用" },
    cpp: { ok: cc, label: "C++", hint: cc ? "" : "未找到 C++ 编译器（MSVC / g++ / clang++）" },
    c: { ok: cc, label: "C", hint: cc ? "" : "未找到 C 编译器（MSVC / g++ / clang++）" },
    go: { ok: !!go, label: "Go", hint: go ? "" : "未找到 go" },
    rust: { ok: !!rustc, label: "Rust", hint: rustc ? "" : "未找到 rustc" },
  };
  return runLangsCache;
}

function runSpawn(cmd, args, cwd, timeoutMs = RUN_TIMEOUT_MS) {
  return new Promise((resolve) => {
    const env = Object.assign({}, process.env, { PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8" });
    const child = spawn(cmd, args, { cwd, env, windowsHide: true });
    let out = "";
    let err = "";
    let truncated = false;
    let timedOut = false;
    let settled = false;
    const cap = (s, chunk) => {
      if (s.length >= RUN_OUT_LIMIT) {
        truncated = true;
        return s;
      }
      const next = s + chunk;
      if (next.length > RUN_OUT_LIMIT) {
        truncated = true;
        return next.slice(0, RUN_OUT_LIMIT);
      }
      return next;
    };
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true });
      } catch {}
    }, timeoutMs);
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    child.stdout.on("data", (b) => { out = cap(out, b.toString("utf8")); });
    child.stderr.on("data", (b) => { err = cap(err, b.toString("utf8")); });
    child.on("error", (e) => finish({ code: -1, out, err: err + String(e.message || e), timedOut, truncated }));
    child.on("close", (code) => finish({ code, out, err, timedOut, truncated }));
  });
}

function finishRun(lang, r, t0, build) {
  return {
    ok: r.code === 0 && !r.timedOut,
    lang,
    code: r.code,
    stdout: r.out,
    stderr: (build && build.out ? build.out : "") + r.err,
    ms: Date.now() - t0,
    timedOut: r.timedOut,
    truncated: r.truncated,
  };
}

async function runCode(lang, code) {
  const info = runLangInfo()[lang];
  if (!info) return { error: "暂不支持 " + lang };
  if (!info.ok) return { error: info.hint || lang + " 不可用" };
  if (runBusy) return { error: "上一次运行还没结束，稍等一下" };
  runBusy = true;
  const dir = await mkdtemp(path.join(os.tmpdir(), "localai-run-"));
  const t = runTools;
  const t0 = Date.now();
  try {
    if (lang === "javascript") {
      const file = path.join(dir, "main.js");
      await writeFile(file, code, "utf8");
      return finishRun(lang, await runSpawn(t.node, [file], dir), t0);
    }
    if (lang === "python") {
      const file = path.join(dir, "main.py");
      await writeFile(file, code, "utf8");
      return finishRun(lang, await runSpawn(t.python, ["-X", "utf8", file], dir), t0);
    }
    if (lang === "java") {
      const name = (code.match(/\bclass\s+([A-Za-z_$][\w$]*)/) || [])[1] || "Main";
      await writeFile(path.join(dir, name + ".java"), code, "utf8");
      const build = await runSpawn(t.javac, ["-encoding", "UTF-8", name + ".java"], dir);
      if (build.code !== 0) return finishRun(lang, build, t0);
      return finishRun(lang, await runSpawn(t.java, ["-Dfile.encoding=UTF-8", name], dir), t0, build);
    }
    if (lang === "go") {
      await writeFile(path.join(dir, "main.go"), code, "utf8");
      return finishRun(lang, await runSpawn(t.go, ["run", "main.go"], dir), t0);
    }
    if (lang === "rust") {
      await writeFile(path.join(dir, "main.rs"), code, "utf8");
      const build = await runSpawn(t.rustc, ["-O", "main.rs", "-o", "main.exe"], dir);
      if (build.code !== 0) return finishRun(lang, build, t0);
      return finishRun(lang, await runSpawn(path.join(dir, "main.exe"), [], dir), t0, build);
    }
    if (lang === "c" || lang === "cpp") {
      const src = lang === "c" ? "main.c" : "main.cpp";
      await writeFile(path.join(dir, src), code, "utf8");
      let build;
      if (t.gpp) {
        build = await runSpawn(t.gpp, ["-O2", "-std=" + (lang === "c" ? "c11" : "c++17"), src, "-o", "main.exe"], dir, COMPILE_TIMEOUT_MS);
      } else if (t.clangpp) {
        build = await runSpawn(t.clangpp, ["-O2", src, "-o", "main.exe"], dir, COMPILE_TIMEOUT_MS);
      } else {
        const bat = path.join(dir, "build.bat");
        const lines = [
          "@echo off",
          'call "' + t.vc + '" -arch=x64 -host_arch=x64 >nul 2>&1',
          "cl /nologo /EHsc /O2 /utf-8 " + src + " /Fe:main.exe >build.log 2>&1",
          "if errorlevel 1 (type build.log & exit /b 1)",
        ];
        await writeFile(bat, lines.join("\r\n"), "utf8");
        build = await runSpawn("cmd.exe", ["/d", "/c", bat], dir, COMPILE_TIMEOUT_MS);
        if (build.code !== 0) return finishRun(lang, build, t0);
        return finishRun(lang, await runSpawn(path.join(dir, "main.exe"), [], dir), t0, build);
      }
      if (build.code !== 0) return finishRun(lang, build, t0);
      return finishRun(lang, await runSpawn(path.join(dir, "main.exe"), [], dir), t0, build);
    }
    return { error: "暂不支持 " + lang };
  } finally {
    runBusy = false;
    rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((err) => {
    log("未捕获错误:", err);
    if (!res.headersSent) sendJson(res, 500, { error: { message: String(err?.message ?? err) } });
  });
});
server.requestTimeout = 0; // 加载大模型耗时长，禁用请求超时
server.headersTimeout = 0;
/** 进程号落盘：停止脚本/启动器在优雅退出失败时可以按它兜底 */
const PID_FILE = path.join(HERE, "server.pid");
server.listen(PORT, "127.0.0.1", () => {
  const tag = BUILD.commit
    ? ` (${BUILD.commit})`
    : BUILD.builtAt
      ? ` (打包 ${BUILD.builtAt.slice(0, 16).replace("T", " ")})`
      : "";
  log(`${APP_NAME} v${APP_VERSION}${tag} 已启动（${APP_SUB}）`);
  log(`界面 http://127.0.0.1:${PORT}/   API http://127.0.0.1:${PORT}/v1`);
  if (!existsSync(llamaServerPath())) {
    log("视觉增强包未安装：图片入口不可用（设置 → 视觉 → 安装视觉增强包；可选能力，不看图可忽略）");
  }
  writeFile(PID_FILE, String(process.pid)).catch(() => {});
  // 启动时清一次过期快照；之后每次写盘顺带跑，成本只有几次 readdir
  pruneOldSnapshotDirs().catch(() => {});
  // 会话备份：启动先补一次，之后每分钟检查是否到点
  startBackupLoop();
  // 插件：读目录 + 起文件监听，改动即热重载
  loadPlugins().then(() => watchPlugins()).catch(() => {});
});
process.on("exit", () => {
  // 别把视觉 sidecar 留成孤儿：退出时连进程树一起杀掉
  try {
    if (vision.pid) killPidTree(vision.pid);
  } catch {}
  try {
    unlinkSync(PID_FILE);
  } catch {}
});

if (AUTO_LOAD) {
  const available = await scanModels();
  const hit = available.find((m) => m.file === AUTO_LOAD) ?? available.find((m) => m.label.includes(AUTO_LOAD));
  if (hit) {
    loadModel(hit.file, DEFAULT_CONTEXT).catch((e) => log("自动加载失败:", e.message));
  } else {
    // 新机器上配置里的模型往往还不存在（用户刚下的是另一个），这时退回最小的那个，
    // 总比让界面停在「先加载一个模型」好——首次引导下载完就能直接用。
    const fallback = [...available].sort((x, y) => x.sizeGB - y.sizeGB)[0];
    if (fallback) {
      log(`AUTO_LOAD 指定的模型未找到（${AUTO_LOAD}），改用最小的 ${fallback.file}`);
      loadModel(fallback.file, DEFAULT_CONTEXT).catch((e) => log("回退加载失败:", e.message));
    } else {
      log("模型目录是空的：等首次引导里下载一个");
    }
  }
}
