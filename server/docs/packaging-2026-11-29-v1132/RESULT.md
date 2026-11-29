# v1.13.2 打包与 zip 自检（2026-11-29）

> 本目录记录 **v1.13.2（保存即审 / 增量审查）** 的 build-portable + make-zip + zip 自检实测。
> 本轮只执行打包与自检；未跑冒烟、未做 git 写、未改源码/探针/文档。

## 一、版本（包内实测）

| 位置 | 值 |
|---|---|
| `app/app.mjs` `APP_VERSION` | **1.13.2** |
| `app/package.json` `version` | **1.13.2** |
| `app/localai-tui.mjs` `VER` | **2.0.0**（TUI 独立版本线，不变） |

## 二、打包前清单核查（吸取 v1.13.1 漏 review-memory 的教训）

- `server/build-portable.ps1` 已含 `review-incremental.mjs` **两处**：`$need` :113、Copy-Item :194；BOM=True（EF BB BF）、PS5.1 Parser 0 错（29,292 B）。
- **app.mjs 的本地 import 全覆盖**：doc-extract / review-memory / review-incremental / config-recommend / diag-zip / vision-pack / code-review-multi 7 个全部 IN build-portable（脚本化核对，无遗漏）。
- 新增模块 `server/review-incremental.mjs`：**6,253 B / `828416013A127BDFDA8BEBA54F83E2D730F3B1E79630AEF26A4A9F225B1C8447`**。

## 三、构建（build-portable.ps1）

命令：`cd D:\LocalModels\server; powershell -NoProfile -ExecutionPolicy Bypass -File .\build-portable.ps1`

- 退出码 **0**；共 **8 步**（复制服务端/界面 → node-llama-cpp → TTS 依赖 → 视觉拆分 → Node 运行时 → 编译启动器 → 编译调试工具 → 写配置与说明）。
- 产物：**258.9 MB / 3,455 个文件**（不含 `data\`；app/ 144.9 MB）；另有 `data\` 138.8 MB（运行期缓存，构建时从 TEMP 保留还原）。
- 自检：**主包无 `app\llama`**（视觉已拆分）。
- 启动器 `QingYaoTP AILauncher.exe` = **64,000 B**；`DebugTool.exe` = **42,496 B**（与 v1.13.1 一致）。
- 字体在包：`app/vendor/fonts/noto-serif-sc/noto-serif-sc-subset.woff2`（**5,680 B**）、`OFL.txt`（**5,701 B**）。
- 源码↔dist **13/13 同哈希**（9 个源码模块 + README + woff2 + OFL；9 模块含 review-memory 与 review-incremental）。
- 本地 dist `config.ini` 被 build 重置（`modelDir=` / `autoLoad=`，预期；本机跑 dist 要手填 modelDir）。

## 四、交付 zip（make-zip.ps1）

命令：`cd D:\LocalModels\server; powershell -NoProfile -ExecutionPolicy Bypass -File .\make-zip.ps1`

- 版本（取自 app.mjs）：**1.13.2**
- 产物：`D:\LocalModels\dist\QingYaoTP-AILauncher-v1.13.2.zip`
- **128,007,346 B / 122.1 MB / 3,957 条目 / 71.1 s**
- **SHA256 `C9B51C1F580D29224132E1F84543D02226EC162F4ECB0EF18D470F75FA87836E`**
- 结构：**3,455 文件 + 502 目录项 = 3,957**；根目录 9 文件 + 6 目录（app/ data/ logs/ models/ plugins/ runtime/）。
- 脚本自检：**无 app/llama 条目**；无 data/cloud-review* 条目。

## 五、zip 手工自检（全部 PASS）

| 检查 | 实测 |
|---|---|
| 条目数 | **3,957**（3,455 文件 + 502 目录） |
| 无前缀条目 | **0** |
| 反斜杠条目 | **0** |
| qytp-zip- 前缀 | **0** |
| app/llama | **0** |
| data/cloud-review* | **0** |
| /data/ 下文件 | **0**（仅 data/ 空目录） |
| /logs/ 下文件 | **0**（仅 logs/ 空目录） |
| models/ 运行数据 | 根 models/ 空；`app/vendor/models/*.png` 4 个品牌图标（既有资产，非运行数据） |
| .pid / app/*.log | **0** |
| review-incremental.mjs | **在包内**：6,253 B，SHA256 与源码一致（`82841601…8447`） |
| 字体 | woff2 5,680 B + OFL.txt 5,701 B 均在包，字节与源一致 |
| 许可 | app/LICENSE、app/NOTICE、app/THIRD_PARTY_NOTICES.md **3/3** |
| config 消毒 | modelDir=/autoLoad=/vkDevices=/visionModel=/visionMmproj= 空；无 `D:\LocalModels`、无 LocalModels\mmproj；cloud 三键模板本就不含 |
| 包内版本 | app.mjs=1.13.2、package.json=1.13.2、TUI VER=2.0.0 |
| README 同哈希 | 仓库 = 包内 = dist = **17,995 B / `48E7C6EB0C318191CC165AD0ADCDC08A74C67CE6CF34EA58B24D33004F7F77D1`** |

## 六、与 v1.13.1 对照

| 项 | v1.13.1 | v1.13.2 | 差 |
|---|---|---|---|
| zip 字节 | 128,000,038 B | **128,007,346 B** | **+7,308 B** |
| 条目 | 3,956 | **3,957** | **+1**（review-incremental.mjs） |
| 文件 | 3,454 | **3,455** | **+1** |
| 目录项 | 502 | **502** | 0 |
| SHA256 | 35FAB702…884DE9 | **C9B51C1F…7836E** | 全变 |
| 发布目录（不含 data） | 271,479,569 B / 3,454 文件 | **271,502,630 B / 3,455 文件** | **+23,061 B / +1** |
| 包内版本 | 1.13.1 / TUI 2.0.0 | **1.13.2 / TUI 2.0.0** | 对齐 |

## 七、过程与环境

- 构建前：`dist\QingYaoTP AILauncher` 无 launcher/node 进程占用；8099 空闲；脚本化核对 build-portable 两处清单与 app.mjs 全部本地 import。
- build → zip 之间**未运行 dist 实例**（避免 models\workspace 运行数据进包）。
- 未 git 写、未跑冒烟、未改源码/探针/文档；仅写 dist/ 与本证据目录。
- 证据：本文件、`build.out.txt`、`make-zip.out.txt`、`zip-check.txt`。

## 八、下一步

1. 发布包冒烟（工作区外，7 项 244 断言，PROBE_SKIP_SWITCH=1）；
2. commit/tag v1.13.2/push/Release（均待用户批准）。

---


## 发布（2026-11-29）

| 项 | 值 |
|---|---|
| commit | **658d8a8** release: v1.13.2（保存即审 / 增量审查 + 审查收件箱） |
| tag | annotated **v1.13.2**（对象 ff05b0c） |
| push | main + tag（SSH over 443） |
| CI | success |
| Release | https://github.com/testifypred/QingYaoTP-LocalAILauncher/releases/tag/v1.13.2 |
| 主包 | 128,007,346 B · digest `sha256:c9b51c1f580d29224132e1f84543d02226ec162f4ecb0ef18d470f75fa87836e` = 本地 ✓ |
| 视觉包 | 38,408,198 B · digest `sha256:d7924534…a11d3` = 本地 ✓ |
| 上传 | `create-release-v1.13.2.mjs`（本机需 `node --use-system-ca`） |

## 冒烟（2026-11-29 18:23–18:29，工作区外）

- 产物核对：zip **128,007,346 B / 3,957 条目 / SHA256 C9B51C1F580D29224132E1F84543D02226EC162F4ECB0EF18D470F75FA87836E 实测与定稿一致**。
- **本版重点（新模块漏打包验证）**：包内 `app\review-incremental.mjs` **存在，6,253 B / SHA256 828416013A127BDFDA8BEBA54F83E2D730F3B1E79630AEF26A4A9F225B1C8447（与源码同哈希）**；
  - 包内实例 `GET /api/code/watch` = **HTTP 200** `{"ok":true,"enabled":false,"intervalMs":4000,"lastTickAt":0,"lastError":"","busy":false,"watched":0,"inbox":[]}`（默认 4000；未带 LOCALAI_REVIEW_WATCH_MS，形状正确）；
  - `GET /api/code/review/memory` = **HTTP 200** `{"ok":true,"version":1,"file":"C:\\Temp\\qytp-v1132-smoke\\data\\review-memory.json","count":0,"entries":[]}`；
  - **`POST /api/code/review/incremental/plan` = HTTP 200**，带 code/baseline（7 行、改第 3 行 `<=`→`<`）→ `hunks:[{"from":3,"to":3,"oldFrom":3,"oldTo":3,"added":1,"removed":1,"type":"modify","context":3}]`、`summary="1 处变更（+1 / −1）"`、lineCount=7、prompt 含全文行号与 `>>` 行 → 增量计划链路在包内可用（无需模型）。
- 包内 app.mjs/package.json=**1.13.2**；包内 README 17,995B / 48E7C6EB0C318191CC165AD0ADCDC08A74C67CE6CF34EA58B24D33004F7F77D1 与仓库 README 实测同哈希；TUI 2.0.0。
- 解压：`C:\Temp\qytp-v1132-smoke`（工作区外，expand 63.2s，摊平顶层 = 258.9 MB / 3,455 文件）；config.ini `modelDir=D:\LocalModels`。
- 启动：launcher 以 Start-Process + -RedirectStandardOutput/-RedirectStandardError 启动；/health ok（1s 内）；/api/version：version=**1.13.2**、commit=""、builtAt=2026-11-29T09:32:30Z、buildSource=mtime、dirty=false、node=**v24.19.0**、dir=`C:\Temp\qytp-v1132-smoke\app`、pid=4816、port=8099；POST /api/load 4B ctx=16384 → 10.4s ready。

| # | 探针 | 结果 | 断言 | 原始输出 |
|---|---|---|---|---|
| 1 | probe-version（第二参=包内 app\\app.mjs） | **14/14 PASS**（1.13.2） | 14 | smoke\\probe-version.out.txt |
| 2 | probe-debug | **54/54 PASS** | 54 | smoke\\probe-debug.out.txt |
| 3 | probe-code-review-stream（PROBE_SKIP_SWITCH=1） | **45/45 PASS（跳过 3）**（审查 34.1s / fix 8.8s） | 45 | smoke\\probe-code-review-stream.out.txt |
| 4 | probe-readme（UI） | **21/21 PASS** | 21 | smoke\\probe-readme.out.txt |
| 5 | probe-code-window-ui（UI） | **10/10 PASS** | 10 | smoke\\probe-code-window-ui.out.txt |
| 6 | probe-code-panel-v2（UI + 4B） | **44/44 PASS**（审查 35.3s） | 44 | smoke\\probe-code-panel-v2.out.txt |
| 7 | probe-review-watchdog（UI + 临时实例） | **56/56 PASS** | 56 | smoke\\probe-review-watchdog.out.txt |
| | **合计** | **244/244 全绿** | **244** | 14+54+45+21+10+44+56 = 244（与预期一致） |

- 无 EPERM、无环境红、无需隔离复跑。
- 收尾：`QingYaoTP AILauncher.exe --stop` 后 **8099 立即空闲**；删除 `C:\Temp\qytp-v1132-smoke`（实测不存在）；8099/9333/8299 空闲、无 launcher/node/headless Edge 残留。
- 证据：本节 + `smoke\\`（7 个 .out.txt、launcher/stop 日志 0B、shots\\ 2 张）。
- 结论：**终版 v1.13.2 zip 冒烟通过（244/244）**；包内 review-incremental.mjs 在包且同哈希，watch/memory/incremental-plan 三个新接口均 200，可进入 commit/tag/push/Release。
