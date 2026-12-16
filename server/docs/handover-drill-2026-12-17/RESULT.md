# QingYaoTP AILauncher v1.13.3 交接发版演练（2026-12-17）

> 按《交接指南》§9 做一次完整发版演练：**-OutDir 构建 → zip → zip 自检 → 工作区外解压 → 起服务/加载 4B → 7 条冒烟（244 断言）→ 停止/清理**。
> **不发布、不 push、不 commit、不运行不带 -OutDir 的 build、不碰 `D:\LocalModels\dist`。**
> 执行：drill（task-3）。除 §十 如实记录的探针副作用外，所有产物只写 `C:\Temp\qytp-handover-drill-2026-12-17\`。时间：2026-12-17 00:02–00:17（Asia/Shanghai）。
> 归档（2026-12-17）：本目录 git 入库 50 文件（RESULT.md 1 + evidence 47 + scripts 2）；磁盘共 52 文件，2 张截图 `evidence/shots/*.png` 被 `.gitignore` 的 `server/docs/**/*.png` 忽略、仅本地保留。

## 结论

- **全绿**：构建 exit 0；压包 exit 0；zip 自检 **32/32 PASS**；7 条冒烟 **244/244 PASS**（0 FAIL；跳过 3 项仅指 stream 探针的 `PROBE_SKIP_SWITCH=1` 段）；所有探针 exit 0。
- **发布物未被触碰**：`D:\LocalModels\dist\QingYaoTP-AILauncher-v1.13.3.zip` 演练前后 SHA256 均为 `712435B9…F7999` / 128,009,064 B；`dist\QingYaoTP AILauncher` 目录统计前后均 3,475 文件 / 29,206,946,005 B；未运行 dist 实例、未改 dist。
- **收尾干净**：`--stop` exit 0，8099 约 4s 内释放；本次临时 launcher 的托盘进程与 WebView2 子进程已按路径核实后清掉；8099 / 9333 / 8198–8205 全空闲，无 drill 进程、无 headless Edge 残留；大体积临时目录已清理，保留 `RESULT.md` 与 `evidence\`。
- **两个已知探针副作用（非回归，详见 §十）**：`probe-readme` 经 `POST /api/onboarding` 重写 `D:\LocalModels\workspace\onboarding.json`（仅 `updatedAt`/mtime；其余字段值不变；按 lead 指示保留现状、不恢复）；`probe-code-panel-v2` 在 `D:\LocalModels\workspace\code` 临时建 2 个文件并自行删除（跑前/跑后哈希清单 diff=0，仅目录 mtime 变）。
- `probe-review-watchdog` 按 lead 同意的方案，在工作区外隔离副本 `wd-run` 上执行（探针代码/断言不变、4B 用同盘副本硬链接），**未写** `D:\LocalModels\server\server.pid` 或 `server\docs\...\watchdog-tmp-*`。

## 一、退出码与总览

| 步骤 | 动作 | 退出码 | 耗时 | 证据 |
|---|---|---|---|---|
| 1 | 端口预检（8099/9333 空闲） | 0 | — | `evidence\pre-state.txt` |
| 2 | `build-portable.ps1 -OutDir <临时 build\dist\QingYaoTP AILauncher>` | **0** | 17s | `evidence\build.out.txt`, `build.exit.txt` |
| 3 | `make-zip.ps1 -Dist <OutDir> -Zip <临时 dist\...v1.13.3.zip>` | **0** | 74.3s（脚本内压缩 61.9s） | `evidence\make-zip.out.txt`, `make-zip.exit.txt` |
| 4 | zip 自检脚本（32 项） | **0**（32/32 PASS） | 10.1s | `evidence\zip-check.txt`, `zip-check.json`, `zip-check.exit.txt` |
| 5 | 解压 + 摊平顶层到 `install\`；改 config.ini | 0 | 15.5s（解压 14.2s） | `evidence\extract.out.txt`, `config-edit.txt` |
| 6 | Start-Process 临时 launcher → /health、/api/version | 0 | 健康 5.1s | `evidence\launch.txt`, `health.json`, `version.json` |
| 7 | POST /api/load（4B, ctx 16384）→ ready | HTTP 200 | 12.9s（请求 12.836s） | `evidence\load.txt`, `load-response.json` |
| 8 | 7 条冒烟探针 | **全部 0** | 229.5s（合计） | `evidence\probe-*.out.txt`, `probe-summary.txt/.json` |
| 9 | `QingYaoTP AILauncher.exe --stop` | **0** | 2.0s（8099 约 4s 释放） | `evidence\stop.txt`, `stop.out/err.txt` |
| 10 | 清理本次 launcher 托盘树 + 大目录 | 0（taskkill exit 0） | — | `evidence\cleanup-procs.txt`, `final-state.txt` |

说明：本机 PowerShell 为 5.1.26100.10248；Node 用 PATH 的 `node`（v24.19.0，随包 runtime 同版本）；8099 预检时与演练前均为空闲，未杀任何无关进程。

## 二、构建（-OutDir，临时目录）

命令（cwd `D:\LocalModels\server`）：
```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\build-portable.ps1 -OutDir 'C:\Temp\qytp-handover-drill-2026-12-17\build\dist\QingYaoTP AILauncher'
```

- 退出码 **0**；耗时 **17s**；构建脚本 8 步全过，自检“主包无 app\llama（视觉已拆分）”。
- OutDir：`C:\Temp\qytp-handover-drill-2026-12-17\build\dist\QingYaoTP AILauncher`（此前不存在；**未**读写 `D:\LocalModels\dist`）。
- 产物：**3,456 文件 / 271,506,250 B / 258.93 MB**（脚本打印 258.9 MB / 3,456 个文件）；其中 `app\` **3,443 文件 / 151,962,631 B / 144.92 MB**（脚本打印 144.9 MB）。
- 顶层：`app/ logs/ plugins/ runtime/` + 9 个文件：`config.ini`(1823 B)、`DebugTool.exe`(42,496 B)、`localai.ico`(31,308 B)、`Microsoft.Web.WebView2.Core.dll`(698,208 B)、`Microsoft.Web.WebView2.WinForms.dll`(38,752 B)、`QingYaoTP AILauncher.exe`(**64,000 B**)、`vc_redist.x64.exe`(25,635,768 B)、`WebView2Loader.dll`(194,912 B)、`使用说明.txt`(7,232 B)。
- 与基线一致：3,456 文件 / 271,506,250 B；launcher/DebugTool 大小同为 64,000 / 42,496 B。

## 三、压包（make-zip）

命令（cwd `D:\LocalModels\server`）：
```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\make-zip.ps1 -Dist 'C:\Temp\qytp-handover-drill-2026-12-17\build\dist\QingYaoTP AILauncher' -Zip 'C:\Temp\qytp-handover-drill-2026-12-17\dist\QingYaoTP-AILauncher-v1.13.3.zip'
```

- 退出码 **0**；耗时 **74.3s**（脚本内压缩 61.9s）。脚本自检：无 app/llama 条目、无 data/cloud-review* 条目。
- 产物：`C:\Temp\qytp-handover-drill-2026-12-17\dist\QingYaoTP-AILauncher-v1.13.3.zip`
- **128,009,063 B（122.08 MB；脚本打印 122.1 MB）/ 3,958 条目 / 3,456 文件 + 502 目录项**
- **SHA256 = `E68CF6721649F326EE323F48F228099E0F04F15217B838125A27B1B08CA4F467`**
- 根前缀：`QingYaoTP AILauncher-v1.13.3/`；根目录 6 个目录（app/ data/ logs/ models/ plugins/ runtime/）+ 9 个文件。
- 与 11-29 基线对照：条目 **3,958**、文件 **3,456**、目录 **502**、根 6 目录 + 9 文件 **完全一致**；字节数 128,009,064 → **128,009,063（-1 B）**，SHA 变化属预期（本轮构建/压包时间不同）。差异原因见 §十二。

## 四、zip 自检（32/32 PASS，exit 0，10.1s）

完整输出：`evidence\zip-check.txt`（逐项 `[PASS]`）与 `evidence\zip-check.json`。

| 检查项 | 实测 |
|---|---|
| 可读 / 条目 / 文件 / 目录 | **3,958 / 3,456 / 502**，与基线精确一致；无重复条目 |
| 前缀 / 反斜杠 / qytp 暂存前缀 | 无前缀 0；反斜杠 0；qytp-zip- 0 |
| **无 app/llama** | 0 条 |
| **无 data/cloud-review\*** | 0 条 |
| **/data/ 下无文件** | 0（仅 `data/` 空目录） |
| **/logs/ 下无文件** | 0（仅 `logs/` 空目录） |
| 根 models/ | 空目录；仅 `app/vendor/models/*.png` 4 个品牌图标 |
| .pid / .log / .tmp | 0 |
| 根目录结构 | app/ data/ logs/ models/ plugins/ runtime/；根文件 9 个且集合符合预期 |
| **config.ini 消毒** | modelDir= / autoLoad= / vkDevices= / visionModel= / visionMmproj= **均为空**；无 `D:\LocalModels`、无盘符本机路径、无 `Users\`；UTF-8 BOM 在（1,818 B）；port=8099、contextSize=16384 |
| **包内版本** | `app/app.mjs` `APP_VERSION=1.13.3`；`app/package.json` `version=1.13.3`；`app/localai-tui.mjs` `const VER="2.0.0"` |
| **README 同哈希** | 仓库 README = 包内 `app/README.md` = **18,213 B / `B3DE5E08D45B772A018A41AA12DE71E115A1117164CFA3ACDAF80826320BFD9B`**（与 11-29 基线同哈希） |
| **许可文件 3 个** | `app/LICENSE`、`app/NOTICE`、`app/THIRD_PARTY_NOTICES.md` 3/3，且 3/3 与仓库同哈希 |
| 源码↔zip 同哈希 | **29/29 SAME**（app.mjs/app.html/package.json/各 .mjs/.cmd/debug.*/README/3 许可/2 字体/3 插件） |
| review-progress.mjs | 在包：**2,247 B / `12B141EE8BD96CEBF4D6A54EA616651CA071C7266DD1FEDE3B4F1BB3FB7B25B5`** = 源码同哈希 |
| 字体 | woff2 **5,680 B** + OFL.txt **5,701 B**，与源同哈希 |
| exe | `QingYaoTP AILauncher.exe` 64,000 B；`DebugTool.exe` 42,496 B |
| 体积 | 128,009,063 B（约 128MB，122.08 MiB） |

## 五、解压到工作区外 + config.ini

- zip 顶层唯一目录 `QingYaoTP AILauncher-v1.13.3`；解压后摊平顶层到 `C:\Temp\qytp-handover-drill-2026-12-17\install\`（exe 在安装目录根）。
- 解压后：**3,456 文件 / 501 目录 / 271,506,245 B**；解压 14.2s，摊平+清理 15.5s；`QingYaoTP AILauncher.exe` 在根。
- 文件数/字节与 build 的 5 B 差：make-zip 消毒 5 个空键时去掉了 5 个 CR（CRLF→LF），属脚本现有行为（基线 likewise 的 271,506,250 是 build 目录数字）；解压后 3,456 文件不变。
- `install\config.ini`：跑前 1,818 B / 跑后 1,832 B，**前后均带 UTF-8 BOM**；仅第 20 行 `modelDir=` → `modelDir=D:\LocalModels`（changed lines=1）；其余内容不变。跑前/跑后原文：`evidence\config.before.ini` / `config.after.ini`；摘要：`evidence\config-edit.txt`。

## 六、启动、/health、/api/version、加载 4B

- 启动：`Start-Process '...\install\QingYaoTP AILauncher.exe' -WorkingDirectory ...\install -RedirectStandardOutput evidence\launcher.out.txt -RedirectStandardError evidence\launcher.err.txt`；launcher PID **29996**，子 node PID **1052**；stdout/stderr 重定向文件均 0 B（服务日志在 `install\logs\app.log` / `launcher.log`）。
- `/health`（5.1s 就绪）：`{"status":"ok","model":null,"context":0,"gpu":"vulkan"}`（`evidence\health.json`）。
- `/api/version`（`evidence\version.json`，原文 267 B）：
  - **version = 1.13.3**；**dir = `C:\Temp\qytp-handover-drill-2026-12-17\install\app`**（与期望临时安装目录一致，DIR_MATCH=true）
  - pid = 1052；port = 8099；node = v24.19.0；commit = ""；commitAt = ""；builtAt = **2026-11-29T10:32:52.000Z**；buildSource = mtime；dirty = false；startedAt = 2026-12-16T16:07:38.184Z（本地 00:07:38）
- 用 `/api/state` 取 `localToken`（长度 36，**未打印/未落盘**；脱敏状态在 `evidence\state-loaded.redacted.json`）；`POST /api/load` body `{"file":"qwen3-5-4B-Q4_K_M.gguf","contextSize":16384}`：
  - **HTTP 200**，请求耗时 **12,836 ms**；响应 `{"ok":true,"seconds":12.6,"context":16384,"layers":33}`（`evidence\load-response.json`）
  - ready **12.9s**：`loaded=qwen3-5-4B-Q4_K_M.gguf`、`context=16384`、`layers=33`、`gpu=vulkan`、`modelDir=D:\LocalModels`、`version=1.13.3`、`loading=false`、`error=""`
  - 加载前模型库扫描到 5 个 gguf（DeepSeek-R1-0528-Qwen3-8B、gpt-oss-20b-MXFP4、Phi-4-mini-instruct、qwen3-5-4B、Qwen3.5-9B），未做任何删除/切换。

## 七、7 条冒烟探针（合计 244/244，0 FAIL）

全部在 cwd `D:\LocalModels\server` 下运行；`TEMP/TMP` 指向 drill `tmp\`；UI 探针经 `docs\feature-review-watchdog-2026-11-22\run-probe-with-edge.ps1` 起停 headless Edge（9333，每条 `[probe] exit=0`）。原始输出均为 UTF-8：`evidence\probe-*.out.txt`；汇总：`evidence\probe-summary.txt` / `probe-summary.json`。

| # | 探针 | 方式/参数 | 断言 | 结果 | 耗时 | 原始输出 |
|---|---|---|---|---|---|---|
| 1 | probe-version | `node server\probe-version.mjs http://127.0.0.1:8099 <install>\app\app.mjs` | 14 | **14/14 PASS**（exit 0） | 0.3s | `evidence\probe-version.out.txt` |
| 2 | probe-debug | `node server\probe-debug.mjs http://127.0.0.1:8099` | 54 | **54/54 PASS**（exit 0） | 4.2s | `evidence\probe-debug.out.txt` |
| 3 | probe-code-review-stream | `PROBE_SKIP_SWITCH=1 node server\probe-code-review-stream.mjs http://127.0.0.1:8099` | 45 | **45/45 PASS（跳过 3 项）**（exit 0） | 52.6s | `evidence\probe-code-review-stream.out.txt` |
| 4 | probe-readme | edge runner：`-Probe server\probe-readme.mjs -ProbeArgs @('http://127.0.0.1:9333','http://127.0.0.1:8099')` | 21 | **21/21 PASS**（exit 0） | 20.4s | `evidence\probe-readme.out.txt` |
| 5 | probe-code-window-ui | edge runner：同上参数 | 10 | **10/10 PASS**（exit 0） | 9.8s | `evidence\probe-code-window-ui.out.txt` |
| 6 | probe-code-panel-v2 | edge runner：`-ProbeArgs @('http://127.0.0.1:8099','http://127.0.0.1:9333','C:\Temp\qytp-handover-drill-2026-12-17\evidence\shots')` | 44 | **44/44 PASS**（exit 0） | 75.7s | `evidence\probe-code-panel-v2.out.txt`；2 张截图在 `evidence\shots\` |
| 7 | probe-review-watchdog | edge runner：`-Probe C:\Temp\qytp-handover-drill-2026-12-17\wd-run\server\probe-review-watchdog.mjs -ProbeArgs @('http://127.0.0.1:9333','http://127.0.0.1:8099')`（隔离副本） | 56 | **56/56 PASS**（exit 0） | 66.5s | `evidence\probe-review-watchdog.out.txt` |
| | **合计** | 7 条 | **244** | **244/244 PASS，0 FAIL**（仅 stream 3 项按设计跳过） | **229.5s** | `evidence\probe-summary.json` |

补充核对：7 个输出中 `ok` 行数 = PASS 数（14/54/45/21/10/44/56），`^FAIL` 行数全为 0；3 个跳过仅来自 `PROBE_SKIP_SWITCH=1`（Phi 切换/切回）。无 EPERM、无环境红、无需隔离复跑。

- probe-code-review-stream：审查 42s（日志 `代码审查(流式) probe-review.js ... 42s`）、fix 9.4s；45 通过 / 0 失败（跳过 3）。
- probe-code-panel-v2：UI 审查 38.7s、fix 9.5s、single 6.1s；44/44；G 段“探针创建的文件已全部删除 [clean]”；截图 `probe-code-panel-v2-colors.png`（138,395 B）、`probe-code-panel-v2-review.png`（169,853 B）。
- probe-review-watchdog：B 段独立实例在 **8198** 加载 4B（硬链接），`meta -> error（5.3s）`；收尾“临时实例已退出 / 端口 8198 已释放 / server.pid 已恢复 / 临时目录（含 4B 硬链接）已删除”；56/56。
- 过程备注：probe-readme 前两次 wrapper 调用在 PowerShell 解析阶段报错（命令引号/括号笔误），探针未启动、未生成探针输出；修正后一次通过（20.4s，21/21），证据为最终那次原始输出；不计探针失败。

## 八、收尾：--stop、进程与端口

- `Start-Process '...\install\QingYaoTP AILauncher.exe' -ArgumentList '--stop' -Wait`：**exit 0**，2,037 ms；8099 约 4s 后空闲；node PID 1052 退出；`install\logs\app.log` 末尾 `收到退出指令，正在关闭 ...`；`launcher.log` 记录 `[watchdog] skip reason=user-stopped`。`stop.out/err.txt` 均 0 B（`evidence\stop.txt`）。
- **注意**：`--stop` 只停服务，本次临时 launcher 托盘进程（PID 29996）与 6 个 WebView2 子进程仍在（父 29996、`user-data-dir` 指向 drill install\data\webview2）。核实可执行路径/命令行属于本次临时实例后，仅对其执行 `taskkill /PID 29996 /T /F`（exit 0）停掉；未动任何其他 msedge/msedgewebview2（含用户既有 Edge、其它 WebView2 应用）。
- 清理后核对（`evidence\cleanup-procs.txt`、`final-state.txt`）：
  - **8099 空闲=True；9333 空闲=True；8198–8205 无监听**；`TARGET_PORTS_LISTENING=0`
  - `HEADLESS_EDGE_9333=0`；`DRILL_EXE_PATH_PROCESSES=0`；`DRILL_WEBVIEW2_PROCESSES=0`；launcher/node PID 均已不在
  - `wd-run\server\docs\...\watchdog-tmp-*` 不存在（探针自删）；真实 D:\ 的 `server\docs\...` 未被写（见 §十）
- **大体积临时目录清理**（`build/` 258.9MB、`dist/` 122.1MB、`install/` 302.1MB、`wd-run/` 2,727.1MB、`tmp/` 484MB 等，共约 3.9GB，15.7s）：均删除，`BIG_DIRS_PRESENT=` 空。
- 保留：`C:\Temp\qytp-handover-drill-2026-12-17\RESULT.md`、`evidence\`（49 文件 / 382,079 B，含 2 张截图）、`scripts\`（自检/汇总小脚本，18.5KB）。
- 清理后最终状态（00:16:47）：`ROOT_ENTRIES=evidence; logs; scripts; RESULT.md`（logs 空目录），端口/进程同上；D:\LocalModels\dist 发布 zip 仍 `712435B9…F7999` / 128,009,064 B。

## 九、D:\LocalModels 只读核对（发布物与基线）

- **从未**运行不带 `-OutDir` 的 build-portable.ps1；构建只写 `build\dist\QingYaoTP AILauncher`，压包只写临时 `dist\`，未运行 dist 实例。
- 发布 zip：演练前后 `D:\LocalModels\dist\QingYaoTP-AILauncher-v1.13.3.zip` 均 **128,009,064 B / SHA256 `712435B906CCB89425B8F3249C09DDB2C85E27C86BB6703F7429A7D6723F7999`**（`pre-state.txt`、`dm-manifest-before/after.txt`、`final-state.txt`）。
- `D:\LocalModels\dist\QingYaoTP AILauncher`（不含 data）演练前后均 **3,475 文件 / 29,206,946,005 B**；未变。`git HEAD` 演练前 `632a9d49…`。
- 00:07 后对 `workspace\code`、`data`、`server\docs\feature-review-watchdog-2026-11-22`、`server\server.pid`、dist zip 做前后哈希清单（`dm-manifest-before.txt` / `dm-manifest-after.txt`）：**29 行，diff=0**。真实 `server\server.pid` 仍为 5 B / mtime 2026-12-02 23:52:46（内容 37232），watchdog 未碰它；`server\docs\...` 无 watchdog-tmp 目录。
- 历史 dist 副本 `dist\QingYaoTP AILauncher\data\webview2` 等未被本次演练使用/写入（dist 实例从未启动）。

### 观察到的外部并发动作（已由 lead 确认属计划内，不是异常、不是 drill 所为）

- `git HEAD`：`632a9d49…` → `64d213b…`（commit amend；只改 `.gitignore`，中间 `3de4268`）；未影响包内容（源码↔zip 29/29 同哈希、README 同哈希）。
- `D:\LocalModels\data\cloud-review.json`：00:04 预快照存在（173 B / SHA `D7E4…`），到 00:07:45 快照已不存在；`data` 目录 mtime 00:06:56。lead 确认为其按计划清理。`dm-manifest-before/after` 均在该清理之后采集，因此两者 diff=0（不是演练改的）。
- `D:\LocalModels\dist\QingYaoTP AILauncher\data` 目录 mtime 同为 00:06:56（lead 清理所致）；本演练只读统计未含 data，未改其内容。

## 十、已知探针副作用（如实记录）

1. **probe-readme → 重写 `D:\LocalModels\workspace\onboarding.json`**（经 `POST /api/onboarding`，探针 A 段置未读/置已读与末尾复位）：
   - 跑前（00:04 初始快照）：**89 B**，mtime **2026-11-29 19:21:35**（该 mtime 本身来自 11-29 基线冒烟；此文件是运行期引导状态，不属包内/仓库跟踪文件；跑前未读内容/未取哈希）。
   - 跑后：**89 B**，mtime **2026-12-17T00:10:14.2074293+08:00**；内容：
     ```json
     {
       "done": true,
       "scannedAt": 0,
       "updatedAt": 1797437414206,
       "readmeShown": true
     }
     ```
   - 变化：handler 以 `{...原对象, done/readmeShown/scannedAt 保持, updatedAt: Date.now()}` 写回，**仅 `updatedAt` 变为 1797437414206（2026-12-17T00:10:14.206+08）与 mtime 变化**；`done=true`、`scannedAt=0`、`readmeShown=true` 与跑前语义一致（基线 11-29 同样把 mtime 改到 19:21:35）。
   - 按 lead 指示：**保持现状，不尝试用 dist 副本/近似 updatedAt 恢复**（dist 副本 `models\workspace\onboarding.json` 的 updatedAt=19:38:42、键序不同，非原样）；由 lead 在最终汇报说明。
2. **probe-code-panel-v2 → 临时写 `D:\LocalModels\workspace\code`**：B/C 段新建 `probe-lang-*.py`、`probe-rev-*.js` 并落盘，G 段经 `/api/workspace/delete` 删除。
   - 跑前快照 4 文件（`code-135301-1.txt`、`python-115523-1.py`、`python-210407-1.py`、`tracker-demo.js`）已存 `evidence\workspace-code-before-panel.txt`；跑后 `workspace-code-after-panel.txt`：**4 行完全一致，DIFF_COUNT=0**（名称/大小/SHA256 均同）；`probe-code-panel-v2.out.txt` 也断言 `探针创建的文件已全部删除 [clean]`。
   - 残留：**0 个文件**；仅 `workspace\code` 目录 mtime 变为 00:12:20（增删文件的目录元数据，无文件级残留）。
3. **probe-review-watchdog（隔离执行）**：未从 `D:\LocalModels\server` 原路径直接跑（原探针会在 `server\docs\feature-review-watchdog-2026-11-22\watchdog-tmp-*` 建硬链接目录并读写 `D:\LocalModels\server\server.pid`）。改为在 `C:\Temp\...\wd-run\server\` 的安装 app 副本上跑：
   - `wd-run\server` 来自 `install\app` 副本（3,444 文件；移除副本内的 server.pid）；探针源码原样复制；`wd-run\qwen3-5-4B-Q4_K_M.gguf` 为真实 4B 的逐字节副本（2,707,514,144 B，SHA256 `DE8E96CD…E78C` 与 `D:\LocalModels\qwen3-5-4B-Q4_K_M.gguf` 实测相同）；同盘 `fs.link` 语义不变。
   - 探针临时目录 `wd-run\server\docs\...\watchdog-tmp-RBKaC4`（含 4B 硬链接）已由探针删除；隔离副本的 `wd-run\server\server.pid` 由探针备份/恢复（原副本未放 pid，最终无残留）；B 段临时实例在 8198 已退出并释放端口。`wd-run` 已在清理阶段删除。
   - 真实 D:\ 的 `server\docs\...` 目录、`server\server.pid`、`data` 与 `workspace\code` 均未因 watchdog 改变（manifest diff=0；dm-forensics 仅见 onboarding.json 与目录 mtime）。
4. **forensics 复核**（`evidence\dm-forensics.txt`，扫 `D:\LocalModels` 下 00:02:30 后修改的文件，排除 `.git`）：仅 `D:\LocalModels\.gitignore`（lead 提交，00:06:50）与 `D:\LocalModels\workspace\onboarding.json`（probe-readme，00:10:14）。目录 mtime 变化：data/dist data（lead 清理，00:06:56）、workspace\code（panel-v2 建删，00:12:20）。无其它 D: 文件被改。

## 十一、未解决 / 可疑 / 备注

- **未解决阻断项：无。** 244/244 全绿、自检 32/32。
- zip 字节比 11-29 基线少 1 B（128,009,063 vs 128,009,064）：条目/文件/目录/关键文件哈希均与基线一致；来源是当前 make-zip 消毒 5 个空键时把 5 个 CRLF 变 LF（build config 1,823 B → zip 1,818 B），且压缩输出随之少 1 B。不影响自检与冒烟；SHA 不同属预期。
- `--stop` 后 launcher 托盘仍常驻，是当前 launcher 设计（托盘保活）；本次按“只停本次临时实例”原则核实路径后清了 launcher+WebView2 树。若期望 `--stop` 后 launcher 自动退出，这是可另行评估的产品行为，不是本次探针/包失败。
- onboarding.json 与 workspace\code 目录 mtime 为必须如实报告的两处 probe 副作用（见 §十）；onboarding 未恢复（lead 指示）。
- 构建/压包/冒烟期间观察到 lead 的并发 git 提交与 cloud-review 清理，已按 lead 确认属计划内；不影响本轮产物（源↔zip 29/29 同哈希、zip 自检与冒烟全绿）。
- 未打印/未落盘任何 API Key 或 localToken 值（仅长度 36；`state-loaded.redacted.json` 已脱敏）。

## 十二、证据索引（`C:\Temp\qytp-handover-drill-2026-12-17\evidence\`）

- 包/自检：`build.out.txt`、`build.exit.txt`、`make-zip.out.txt`、`make-zip.exit.txt`、`zip-check.txt`、`zip-check.json`、`zip-check.exit.txt`、`extract.out.txt`、`config.before.ini`、`config.after.ini`、`config-edit.txt`
- 运行：`launch.txt`、`health.json`、`version.json`、`load.txt`、`load-response.json`、`state-loaded.redacted.json`、`launcher.out.txt`、`launcher.err.txt`、`launcher.pid.txt`
- 探针：`probe-version.out.txt`、`probe-debug.out.txt`、`probe-code-review-stream.out.txt`、`probe-readme.out.txt`、`probe-code-window-ui.out.txt`、`probe-code-panel-v2.out.txt`、`probe-review-watchdog.out.txt`、`probe-summary.txt`、`probe-summary.json`、`shots\*.png`
- 收尾/审计：`stop.txt`、`stop.out.txt`、`stop.err.txt`、`cleanup-procs.txt`、`final-state.txt`、`pre-state.txt`、`dm-manifest-before.txt`、`dm-manifest-after.txt`、`dm-forensics.txt`、`post-smoke-state.txt`、`workspace-code-before-panel.txt`、`workspace-code-after-panel.txt`、`workspace-code-diff-panel.txt`、`watchdog-isolation-prep.txt`、`probes-stage1..4.txt`

---
演练执行：drill（task-3）；按 lead 指示完成，不发布。
