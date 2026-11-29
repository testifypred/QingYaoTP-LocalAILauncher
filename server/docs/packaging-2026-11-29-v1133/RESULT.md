# v1.13.3 打包与 zip 自检（2026-11-29）

> 本目录记录 **v1.13.3（多文件追踪 / 审查进度）** 的 build-portable + make-zip + zip 自检实测。
> 本轮只执行打包与自检；未跑冒烟、未做 git 写、未改源码/探针/文档。

## 一、版本（包内实测）

| 位置 | 值 |
|---|---|
| `app/app.mjs` `APP_VERSION` | **1.13.3** |
| `app/package.json` `version` | **1.13.3** |
| `app/localai-tui.mjs` `VER` | **2.0.0**（TUI 独立版本线，不变） |

## 二、打包前清单核查（老规矩，防漏 review-memory 事故复现）

- `server/build-portable.ps1` 逐个核对：`review-incremental.mjs` 两处（$need :113 / Copy-Item :196）、`review-progress.mjs` 两处（$need :115 / Copy-Item :198）；**BOM=True（EF BB BF）、PS5.1 Parser 0 错**（29,573 B）。
- **app.mjs 的 8 个本地 import 全覆盖**：doc-extract / review-memory / review-incremental / review-progress / config-recommend / diag-zip / vision-pack / code-review-multi 全部 IN build-portable（脚本化核对，无遗漏）。
- 新增模块 `server/review-progress.mjs`：**2,247 B / `12B141EE8BD96CEBF4D6A54EA616651CA071C7266DD1FEDE3B4F1BB3FB7B25B5`**。

## 三、构建（build-portable.ps1）

命令：`cd D:\LocalModels\server; powershell -NoProfile -ExecutionPolicy Bypass -File .\build-portable.ps1`

- 退出码 **0**；共 **8 步**（复制服务端/界面 → node-llama-cpp → TTS 依赖 → 视觉拆分 → Node 运行时 → 编译启动器 → 编译调试工具 → 写配置与说明）。
- 产物：**258.9 MB / 3,456 个文件**（不含 `data\`；app/ 144.9 MB）；另有 `data\` 138.8 MB（运行期缓存，构建时从 TEMP 保留还原）。
- 自检：**主包无 `app\llama`**（视觉已拆分）。
- 启动器 `QingYaoTP AILauncher.exe` = **64,000 B**；`DebugTool.exe` = **42,496 B**（与 v1.13.2 一致）。
- 字体在包：`app/vendor/fonts/noto-serif-sc/noto-serif-sc-subset.woff2`（**5,680 B**）、`OFL.txt`（**5,701 B**）。
- 源码↔dist **14/14 同哈希**（10 个源码模块 + README + woff2 + OFL）。
- 本地 dist `config.ini` 被 build 重置（`modelDir=` / `autoLoad=`，预期；本机跑 dist 要手填 modelDir）。

## 四、交付 zip（make-zip.ps1）

命令：`cd D:\LocalModels\server; powershell -NoProfile -ExecutionPolicy Bypass -File .\make-zip.ps1`

- 版本（取自 app.mjs）：**1.13.3**
- 产物：`D:\LocalModels\dist\QingYaoTP-AILauncher-v1.13.3.zip`
- **128,009,064 B / 122.1 MB / 3,958 条目 / 69.6 s**
- **SHA256 `712435B906CCB89425B8F3249C09DDB2C85E27C86BB6703F7429A7D6723F7999`**
- 结构：**3,456 文件 + 502 目录项 = 3,958**；根目录 9 文件 + 6 目录（app/ data/ logs/ models/ plugins/ runtime/）。
- 脚本自检：**无 app/llama 条目**；无 data/cloud-review* 条目。

## 五、zip 手工自检（全部 PASS）

| 检查 | 实测 |
|---|---|
| 条目数 | **3,958**（3,456 文件 + 502 目录） |
| 无前缀条目 | **0** |
| 反斜杠条目 | **0** |
| qytp-zip- 前缀 | **0** |
| app/llama | **0** |
| data/cloud-review* | **0** |
| /data/ 下文件 | **0**（仅 data/ 空目录） |
| /logs/ 下文件 | **0**（仅 logs/ 空目录） |
| models/ 运行数据 | 根 models/ 空；`app/vendor/models/*.png` 4 个品牌图标（既有资产，非运行数据） |
| .pid / app/*.log | **0** |
| review-progress.mjs | **在包内**：2,247 B，SHA256 与源码一致（`12B141EE…25B5`） |
| 字体 | woff2 5,680 B + OFL.txt 5,701 B 均在包，字节与源一致 |
| 许可 | app/LICENSE、app/NOTICE、app/THIRD_PARTY_NOTICES.md **3/3** |
| config 消毒 | modelDir=/autoLoad=/vkDevices=/visionModel=/visionMmproj= 空；无 `D:\LocalModels`、无 LocalModels\mmproj；cloud 三键模板本就不含 |
| 包内版本 | app.mjs=1.13.3、package.json=1.13.3、TUI VER=2.0.0 |
| README 同哈希 | 仓库 = 包内 = dist = **18,213 B / `B3DE5E08D45B772A018A41AA12DE71E115A1117164CFA3ACDAF80826320BFD9B`** |

## 六、与 v1.13.2 对照

| 项 | v1.13.2 | v1.13.3 | 差 |
|---|---|---|---|
| zip 字节 | 128,007,346 B | **128,009,064 B** | **+1,718 B** |
| 条目 | 3,957 | **3,958** | **+1**（review-progress.mjs） |
| 文件 | 3,455 | **3,456** | **+1** |
| 目录项 | 502 | **502** | 0 |
| SHA256 | C9B51C1F…836E | **712435B9…7999** | 全变 |
| 发布目录（不含 data） | 271,502,630 B / 3,455 文件 | **271,506,250 B / 3,456 文件** | **+3,620 B / +1** |
| 包内版本 | 1.13.2 / TUI 2.0.0 | **1.13.3 / TUI 2.0.0** | 对齐 |

## 七、过程与环境

- 构建前：`dist\QingYaoTP AILauncher` 无 launcher/node 进程占用；8099 空闲；脚本化核对 build-portable 两处清单与 app.mjs 全部本地 import。
- build → zip 之间**未运行 dist 实例**（避免 models\workspace 运行数据进包）。
- 未 git 写、未跑冒烟、未改源码/探针/文档；仅写 dist/ 与本证据目录。
- 证据：本文件、`build.out.txt`、`make-zip.out.txt`、`zip-check.txt`。

## 八、下一步

1. 发布包冒烟（工作区外，7 项 244 断言，PROBE_SKIP_SWITCH=1）；
2. commit/tag v1.13.3/push/Release（均待用户批准）。

---


## 发布（2026-11-29）

| 项 | 值 |
|---|---|
| commit | **99557a6** release: v1.13.3（多文件/整工作区审查驱动追踪框） |
| tag | annotated **v1.13.3**（对象 6db2513） |
| push | main + tag（SSH over 443） |
| CI | success |
| Release | https://github.com/testifypred/QingYaoTP-LocalAILauncher/releases/tag/v1.13.3 |
| 主包 | 128,009,064 B · digest `sha256:712435b906ccb89425b8f3249c09ddb2c85e27c86bb6703f7429a7d6723f7999` = 本地 ✓ |
| 视觉包 | 38,408,198 B · digest `sha256:d7924534…a11d3` = 本地 ✓ |
| 上传 | `create-release-v1.13.3.mjs`（本机需 `node --use-system-ca`；128MB 上传用后台 job） |

## 冒烟（2026-11-29 19:18–19:24，工作区外）

- 产物核对：zip **128,009,064 B / 3,958 条目 / SHA256 712435B906CCB89425B8F3249C09DDB2C85E27C86BB6703F7429A7D6723F7999 实测与定稿一致**。
- **本版重点（新模块漏打包验证）**：包内 `app\review-progress.mjs` **存在，2,247 B / SHA256 12B141EE8BD96CEBF4D6A54EA616651CA071C7266DD1FEDE3B4F1BB3FB7B25B5（与源码同哈希）**；
  - 包内实例 `GET /api/code/watch` = **HTTP 200** `{"ok":true,"enabled":false,"intervalMs":4000,"lastTickAt":0,"lastError":"","busy":false,"watched":0,"inbox":[]}`；
  - `GET /api/code/review/memory` = **HTTP 200** `{"ok":true,"version":1,"file":"C:\\Temp\\qytp-v1133-smoke\\data\\review-memory.json","count":0,"entries":[]}` → 新模块 import 未崩、接口可用。
- 包内 app.mjs/package.json=**1.13.3**、TUI `const VER="2.0.0"`；包内 README **18,213B / B3DE5E08D45B772A018A41AA12DE71E115A1117164CFA3ACDAF80826320BFD9B** 与仓库 README 实测同哈希。
- 解压：`C:\Temp\qytp-v1133-smoke`（工作区外，expand 77.7s，摊平顶层 = 258.9 MB / 3,456 文件）；config.ini `modelDir=D:\LocalModels`。
- 启动：launcher 以 Start-Process + -RedirectStandardOutput/-RedirectStandardError 启动；/health ok（1s 内）；/api/version：version=**1.13.3**、commit=""、builtAt=2026-11-29T10:32:52Z、buildSource=mtime、dirty=false、node=**v24.19.0**、dir=`C:\Temp\qytp-v1133-smoke\app`、pid=4656、port=8099；POST /api/load 4B ctx=16384 → 9.1s ready。

| # | 探针 | 结果 | 断言 | 原始输出 |
|---|---|---|---|---|
| 1 | probe-version（第二参=包内 app\\app.mjs） | **14/14 PASS**（1.13.3） | 14 | smoke\\probe-version.out.txt |
| 2 | probe-debug | **54/54 PASS** | 54 | smoke\\probe-debug.out.txt |
| 3 | probe-code-review-stream（PROBE_SKIP_SWITCH=1） | **45/45 PASS（跳过 3）**（审查 37.9s / fix 8.7s） | 45 | smoke\\probe-code-review-stream.out.txt |
| 4 | probe-readme（UI） | **21/21 PASS** | 21 | smoke\\probe-readme.out.txt |
| 5 | probe-code-window-ui（UI） | **10/10 PASS** | 10 | smoke\\probe-code-window-ui.out.txt |
| 6 | probe-code-panel-v2（UI + 4B） | **44/44 PASS**（审查 38.4s） | 44 | smoke\\probe-code-panel-v2.out.txt |
| 7 | probe-review-watchdog（UI + 临时实例） | **56/56 PASS** | 56 | smoke\\probe-review-watchdog.out.txt |
| | **合计** | **244/244 全绿** | **244** | 14+54+45+21+10+44+56 = 244（与预期一致） |

- 无 EPERM、无环境红、无需隔离复跑。
- 收尾：`QingYaoTP AILauncher.exe --stop` 后 **8099 立即空闲**；删除 `C:\Temp\qytp-v1133-smoke`（实测不存在）；8099/9333/8299 空闲、无 launcher/node/headless Edge 残留。
- 证据：本节 + `smoke\\`（7 个 .out.txt、launcher/stop 日志 0B、shots\\ 2 张）。
- 结论：**终版 v1.13.3 zip 冒烟通过（244/244）**；包内 review-progress.mjs 在包且同哈希，watch/memory 接口 200，可进入 commit/tag/push/Release。
