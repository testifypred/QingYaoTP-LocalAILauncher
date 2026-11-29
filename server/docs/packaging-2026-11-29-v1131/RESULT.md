# v1.13.1 打包与 zip 自检（2026-11-29）

> 本目录记录 **v1.13.1（审查记忆 / 误报抑制，1.13 线补丁版）** 的 build-portable + make-zip + zip 自检实测。
> 本轮只执行打包与自检；未跑冒烟、未做 git 写、未改源码/探针/文档。

## 一、版本（包内实测）

| 位置 | 值 |
|---|---|
| `app/app.mjs` `APP_VERSION` | **1.13.1** |
| `app/package.json` `version` | **1.13.1** |
| `app/localai-tui.mjs` `VER` | **2.0.0**（TUI 独立版本线，不变） |

## 二、漏清单事故与修复（本轮关键，先说）

- **事故**：v1.13.1 新增 `server/review-memory.mjs`（审查记忆/误报抑制，`app.mjs:19` import），但 `server/build-portable.ps1` 的 `$need` 与 Copy-Item 清单都没加它。build-portable 只复制清单里的文件——漏了不会报错，build/zip 都会 exit 0，但目标机 `app.mjs` 一 import 就崩（与 doc-extract.mjs / vision-pack.mjs 历史事故同款）。
- **发现方式**：打包前静态核查「app.mjs 的本地 import 是否都在 build-portable 清单」时发现 `review-memory.mjs` grep 不到（当时 dist 也没有该文件）。按流程未直接 build，先报 Lead。
- **修复**（Lead 执行，均在本文件生成前）：`build-portable.ps1` `$need`（:111）加 `(Join-Path $Server 'review-memory.mjs'),`；Copy-Item（:190）加 `Copy-Item (Join-Path $Server 'review-memory.mjs') $AppDir -Force`；**BOM=True（EF BB BF）、PS5.1 Parser 0 错**（build-portable 28,984 B）。
- **修复后实测**：构建 **3,454 文件**（3,453+1）；zip **3,956 条目**（3,955+1 文件、目录项仍 502）；包内 `app/review-memory.mjs` **4,986 B / `B770E21B64EDD6DE73E2CD992FEE2C8C59669D096DA9446CA4712541F387C0A3`** = 源码同哈希。

## 三、构建（build-portable.ps1）

命令：`cd D:\LocalModels\server; powershell -NoProfile -ExecutionPolicy Bypass -File .\build-portable.ps1`

- 退出码 **0**；共 **8 步**（复制服务端/界面 → node-llama-cpp → TTS 依赖 → 视觉拆分 → Node 运行时 → 编译启动器 → 编译调试工具 → 写配置与说明）。
- 产物：**258.9 MB / 3,454 个文件**（不含 `data\`；app/ 144.9 MB）；另有 `data\` 138.8 MB（运行期缓存，build 时从 TEMP 保留还原）。
- 自检：**主包无 `app\llama`**（视觉已拆分）。
- 启动器 `QingYaoTP AILauncher.exe` = **64,000 B**；`DebugTool.exe` = **42,496 B**（与 v1.13.0 一致）。
- 字体在包：`app/vendor/fonts/noto-serif-sc/noto-serif-sc-subset.woff2`（**5,680 B**）、`OFL.txt`（**5,701 B**）。
- 源码↔dist **12/12 同哈希**（8 个源码 + review-memory.mjs + README.md + woff2 + OFL.txt）。
- 本地 dist `config.ini` 被 build 重置（`modelDir=` / `autoLoad=`，预期；本机跑 dist 要手填 modelDir）。

## 四、交付 zip（make-zip.ps1）

命令：`cd D:\LocalModels\server; powershell -NoProfile -ExecutionPolicy Bypass -File .\make-zip.ps1`

- 版本（取自 app.mjs）：**1.13.1**
- 产物：`D:\LocalModels\dist\QingYaoTP-AILauncher-v1.13.1.zip`
- **128,000,038 B / 122.1 MB / 3,956 条目 / 66.4 s**
- **SHA256 `35FAB702916851FB1D7DA71E77499A13E3D28070A735F54A664C5FA4E5884DE9`**
- 结构：**3,454 文件 + 502 目录项 = 3,956**；根目录 9 文件 + 6 目录（app/ data/ logs/ models/ plugins/ runtime/）。
- 脚本自检：**无 app/llama 条目**；无 data/cloud-review* 条目。

## 五、zip 手工自检（全部 PASS）

| 检查 | 实测 |
|---|---|
| 条目数 | **3,956**（3,454 文件 + 502 目录） |
| 无前缀条目 | **0** |
| 反斜杠条目 | **0** |
| qytp-zip- 前缀 | **0** |
| app/llama | **0** |
| data/cloud-review* | **0** |
| /data/ 下文件 | **0**（仅 data/ 空目录） |
| /logs/ 下文件 | **0**（仅 logs/ 空目录） |
| models/ 运行数据 | 根 models/ 空；`app/vendor/models/*.png` 4 个品牌图标（既有资产，非运行数据） |
| .pid / app/*.log | **0** |
| review-memory.mjs | **在包内**：4,986 B，SHA256 与源码一致（`B770E21B…C0A3`） |
| 字体 | woff2 5,680 B + OFL.txt 5,701 B 均在包，字节与源一致 |
| 许可 | app/LICENSE、app/NOTICE、app/THIRD_PARTY_NOTICES.md **3/3** |
| config 消毒 | modelDir=/autoLoad=/vkDevices=/visionModel=/visionMmproj= 空；无 `D:\LocalModels`、无 LocalModels\mmproj；cloud 三键模板本就不含 |
| 包内版本 | app.mjs=1.13.1、package.json=1.13.1、TUI VER=2.0.0 |
| README 同哈希 | 仓库 = 包内 = dist = **17,755 B / `4253B5E90A1AEA83ACB14EFF612DD03AD2D596A26108A5B5B92217F5CC2BAFDD`** |

## 六、与 v1.13.0 对照

| 项 | v1.13.0 终版 | v1.13.1 | 差 |
|---|---|---|---|
| zip 字节 | 127,995,475 B | **128,000,038 B** | **+4,563 B** |
| 条目 | 3,955 | **3,956** | **+1**（review-memory.mjs） |
| 文件 | 3,453 | **3,454** | **+1** |
| 目录项 | 502 | **502** | 0 |
| SHA256 | 76E2942C…B5029C | **35FAB702…884DE9** | 全变 |
| 发布目录（不含 data） | 271,467,352 B / 3,453 文件 | **271,479,569 B / 3,454 文件** | **+12,217 B / +1**（review-memory 4,986 + README +93 + app 其它改动） |
| 包内版本 | 1.13.0 / TUI 2.0.0 | **1.13.1 / TUI 2.0.0** | 对齐 |

## 七、过程与环境

- 构建前：`dist\QingYaoTP AILauncher` 无 launcher/node 进程占用；8099 空闲。
- build → zip 之间**未运行 dist 实例**（避免 models\workspace 运行数据进包）。
- 本轮先静态核查 build-portable 清单（发现 review-memory 漏项→报 Lead→Lead 修复并复核 BOM/Parser），再执行 build/zip；未 git 写、未跑冒烟。
- 证据：本文件、`build.out.txt`、`make-zip.out.txt`、`zip-check.txt`。

## 八、下一步

1. 发布包冒烟（工作区外，7 项 244 断言，PROBE_SKIP_SWITCH=1）；
2. commit/tag v1.13.1/push/Release（均待用户批准）。

---


## 发布（2026-11-29）

| 项 | 值 |
|---|---|
| commit | **9310e1a** release: v1.13.1（审查记忆 / 误报抑制） |
| tag | annotated **v1.13.1**（对象 9573cdd） |
| push | main + tag（SSH over 443） |
| CI | success |
| Release | https://github.com/testifypred/QingYaoTP-LocalAILauncher/releases/tag/v1.13.1 |
| 主包 | 128,000,038 B · digest `sha256:35fab702916851fb1d7da71e77499a13e3d28070a735f54a664c5fa4e5884de9` = 本地 ✓ |
| 视觉包 | 38,408,198 B · digest `sha256:d7924534…a11d3` = 本地 ✓ |
| 上传 | `create-release-v1.13.1.mjs`（本机需 `node --use-system-ca`） |

## 冒烟（2026-11-29 17:21–17:27，工作区外）

- 产物核对：zip **128,000,038 B / 3,956 条目 / SHA256 35FAB702916851FB1D7DA71E77499A13E3D28070A735F54A664C5FA4E5884DE9 实测与定稿一致**。
- **本版重点（漏打包清单验证）**：包内 `app\review-memory.mjs` **存在，4,986 B / SHA256 B770E21B64EDD6DE73E2CD992FEE2C8C59669D096DA9446CA4712541F387C0A3（与源码同哈希）**；包内实例 `GET /api/code/review/memory` = **HTTP 200** `{"ok":true,"version":1,"file":"C:\\Temp\\qytp-v1131-smoke\\data\\review-memory.json","count":0,"entries":[]}` → import 未崩、接口可用。
- 包内 app.mjs/package.json=**1.13.1**、localai-tui.mjs `const VER="2.0.0"`；包内 app/README.md **17,755B / 4253B5E90A1AEA83ACB14EFF612DD03AD2D596A26108A5B5B92217F5CC2BAFDD** 与仓库 README 实测同哈希。
- 解压：`C:\Temp\qytp-v1131-smoke`（**工作区外**，expand 62.4s，摊平顶层 = 258.9 MB / 3,454 文件）；config.ini `modelDir=D:\LocalModels`。
- 启动：launcher 以 Start-Process + -RedirectStandardOutput/-RedirectStandardError 启动；/health ok（1s 内）；/api/version：version=**1.13.1**、commit=""、builtAt=2026-11-29T09:02:28Z、buildSource=mtime、dirty=false、node=**v24.19.0**、dir=`C:\Temp\qytp-v1131-smoke\app`、pid=33548、port=8099；POST /api/load 4B ctx=16384 → 11.3s ready（gpu=vulkan）。

| # | 探针 | 结果 | 断言 | 原始输出 |
|---|---|---|---|---|
| 1 | probe-version（第二参=包内 app\\app.mjs） | **14/14 PASS** | 14 | smoke\\probe-version.out.txt |
| 2 | probe-debug | **54/54 PASS** | 54 | smoke\\probe-debug.out.txt |
| 3 | probe-code-review-stream（PROBE_SKIP_SWITCH=1） | **45/45 PASS（跳过 3）**（审查 37.5s / fix 9.5s） | 45 | smoke\\probe-code-review-stream.out.txt |
| 4 | probe-readme（UI） | **21/21 PASS** | 21 | smoke\\probe-readme.out.txt |
| 5 | probe-code-window-ui（UI） | **10/10 PASS** | 10 | smoke\\probe-code-window-ui.out.txt |
| 6 | probe-code-panel-v2（UI + 4B） | **44/44 PASS**（审查 37.3s） | 44 | smoke\\probe-code-panel-v2.out.txt |
| 7 | probe-review-watchdog（UI + 临时实例） | **56/56 PASS** | 56 | smoke\\probe-review-watchdog.out.txt |
| | **合计** | **244/244 全绿** | **244** | 14+54+45+21+10+44+56 = 244（与预期一致） |

- 无 EPERM、无环境红、无需隔离复跑。
- 亮点：review-stream 的 SSE 序列出现 **progress 事件**（meta → delta… → progress → delta…）→ v1.13.x 追踪在包内生效；watchdog B 段用 4B 硬链接临时实例（8198）验证后端停滞看门狗后端口/pid/临时目录全部复原、源模型未动。
- 收尾：`QingYaoTP AILauncher.exe --stop` 后 **8099 立即空闲**；删除 `C:\Temp\qytp-v1131-smoke`（实测不存在）；8099/9333/8299 空闲、无 launcher/node/headless Edge 残留。
- 证据：本节 + `smoke\\`（7 个 .out.txt、launcher/stop 日志 0B、shots\\ 2 张）。
- 结论：**终版 v1.13.1 zip 冒烟通过（244/244）**；包内 review-memory.mjs 漏项已证实修复（文件在包 + 记忆接口 200），可进入 commit/tag/push/Release。
