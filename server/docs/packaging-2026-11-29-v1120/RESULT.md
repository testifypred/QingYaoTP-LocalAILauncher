# v1.12.0 首轮打包与 zip 自检（第一包，2026-11-29）

> **口径**：本目录记录 v1.12.0 **首轮（第一包）** 实测。README / Release 回填后若要重打，zip 字节与 SHA256 会变；本包是否作为最终包由 Lead 决策。
> 本轮只执行 build-portable + make-zip + zip 自检；未跑冒烟、未做 git 写、未改源码/探针/文档。

## 一、版本（包内实测）

| 位置 | 值 |
|---|---|
| `app/app.mjs` `APP_VERSION` | **1.12.0** |
| `app/package.json` `version` | **1.12.0** |
| `app/localai-tui.mjs` `VER` | **2.0.0**（TUI 独立版本线，不变） |

## 二、构建（build-portable.ps1）

命令：`cd D:\LocalModels\server; powershell -NoProfile -ExecutionPolicy Bypass -File .\build-portable.ps1`

- 退出码 **0**；共 **8 步**（复制服务端/界面 → node-llama-cpp → TTS 依赖 → 视觉拆分 → Node 运行时 → 编译启动器 → 编译调试工具 → 写配置与说明）。
- 产物：**258.9 MB / 3,453 个文件**（不含 `data\`；app/ 144.9 MB）；另有 `data\` 138.8 MB（运行期缓存，build 时从 TEMP 保留还原）。
- 自检：**主包无 `app\llama`**（视觉已拆分）。
- 启动器 `QingYaoTP AILauncher.exe` = **64,000 B**；`DebugTool.exe` = **42,496 B**（与 v1.11.2 一致）。
- 字体在包：`app/vendor/fonts/noto-serif-sc/noto-serif-sc-subset.woff2`（**5,680 B**）、`OFL.txt`（**5,701 B**）。
- 源码↔dist **11/11 同哈希**（app.mjs/app.html/localai.mjs/localai-tui.mjs/package.json/vision-pack.mjs/doc-extract.mjs/code-review-multi.mjs/README.md/woff2/OFL.txt）。
- 本地 dist `config.ini` 被 build 重置（`modelDir=` / `autoLoad=`，预期；本机跑 dist 要手填 modelDir）。

## 三、交付 zip（make-zip.ps1）

命令：`cd D:\LocalModels\server; powershell -NoProfile -ExecutionPolicy Bypass -File .\make-zip.ps1`

- 版本（取自 app.mjs）：**1.12.0**
- 产物：`D:\LocalModels\dist\QingYaoTP-AILauncher-v1.12.0.zip`
- **127,992,723 B / 122.1 MB / 3,955 条目 / 67.1 s**
- **SHA256 `433BCF4BE98949053B1BD9186AF42020145F60E95D02453CECE635AF879ECA34`**
- 结构：3,453 文件 + 502 目录项 = 3,955；根目录 9 文件 + 6 目录（app/ data/ logs/ models/ plugins/ runtime/）。
- 脚本自检：**无 app/llama 条目**；无 data/cloud-review* 条目。

## 四、zip 手工自检（全部 PASS）

| 检查 | 实测 |
|---|---|
| 条目数 | **3,955**（3,453 文件 + 502 目录） |
| 无前缀条目 | **0** |
| 反斜杠条目 | **0** |
| qytp-zip- 前缀 | **0** |
| app/llama | **0** |
| data/cloud-review* | **0** |
| /data/ 下文件 | **0**（仅 data/ 空目录） |
| /logs/ 下文件 | **0**（仅 logs/ 空目录） |
| models/ 运行数据 | 根 models/ 空；`app/vendor/models/*.png` 4 个是品牌图标（既有资产，非运行数据） |
| .pid / app/*.log | **0** |
| 字体 | woff2 5,680 B + OFL.txt 5,701 B 均在包，字节与源一致 |
| 许可 | app/LICENSE、app/NOTICE、app/THIRD_PARTY_NOTICES.md **3/3** |
| config 消毒 | modelDir=/autoLoad=/vkDevices=/visionModel=/visionMmproj= 空；无 `D:\LocalModels`、无 LocalModels\mmproj；cloud 三键模板本就不含 |
| 包内版本 | app.mjs=1.12.0、package.json=1.12.0、TUI VER=2.0.0 |
| 关键文件 | 18 个关键项全部存在（含 runtime/node.exe、README、vision-pack、debug 系列） |

## 五、与 v1.11.2 对照

| 项 | v1.11.2 | v1.12.0 首轮 | 差 |
|---|---|---|---|
| zip 字节 | 127,986,879 B | **127,992,723 B** | **+5,844 B** |
| 条目 | 3,955 | **3,955** | 0 |
| 文件 | 3,453 | **3,453** | 0 |
| 目录项 | 502 | **502** | 0 |
| SHA256 | 646E6B58…48DB0 | **433BCF4B…ECA34** | 全变 |
| 发布目录（不含 data） | 271,439,360 B / 3,453 文件 | **271,458,244 B / 3,453 文件** | **+18,884 B**（app.mjs/app.html 内容变化） |
| 包内版本 | 1.11.2 / TUI 2.0.0 | **1.12.0 / TUI 2.0.0** | 对齐 |

## 六、过程与环境

- 构建前：`dist\QingYaoTP AILauncher` 无 launcher/node 进程占用；8099 空闲；dist 有 data 缓存（build 保留还原）。
- build → zip 之间**未运行 dist 实例**（避免 models\workspace 运行数据进包）。
- 未停/未动其它服务；未 git 写、未打包之外的发布动作；仅写 dist/ 与本证据目录。
- 证据：本文件、`build.out.txt`、`make-zip.out.txt`、`zip-check.txt`。

## 七、下一步（待 Lead / 第二包）

1. README / `.github/RELEASE-v1.12.0.md` 数字回填（zip 名、字节、条目、解压文件数、断言 1,559 等）；
2. 若 README 有改动（包内 `app/README.md` 会变），需重打第二包并复跑 zip 自检；若只改仓库侧 Release 文案、不动 README，本包可直接进入冒烟/发布；
3. 发布包冒烟（工作区外，7 项 244 断言，`PROBE_SKIP_SWITCH=1`）、commit/tag/push/Release 均待。

---

## 终版（第二轮，2026-11-29）——README 回填后重打

> **首轮包作废**：`127,992,723 B / SHA256 433BCF4B…ECA34`（README 回填前，包内 app/README 落后 51 B）。以本节终版为准。

- 触发：README 已回填 v1.12.0（17,649 B / SHA256 `6843F7A2795AC64C7B14E82F2AE1EE767A5AF9F90E527E99AABB935560FA27C4`），重跑 build-portable → make-zip，保证包内 `app/README.md` = 仓库 README。
- 构建：exit 0 / 8 步；**258.9 MB / 3,453 文件**（app/ 144.9 MB；data/ 138.8 MB 运行期缓存）；自检无 app\llama；字体 woff2 5,680B + OFL 5,701B；exe 64,000 / 42,496B；源码↔dist 11/11 同哈希（含 README）。
- 终版 zip：`dist\QingYaoTP-AILauncher-v1.12.0.zip`
  - **127,992,763 B / 122.1 MB / 3,955 条目（3,453 文件 + 502 目录）/ 52.0 s**
  - **SHA256 `1D519C05A8F308D71CB82EAEE73354DBC47F4780BE59784A65C08CBDE407F60E`**
- **README 同哈希**：仓库 = 包内 app/README = dist app/README = **17,649 B / `6843F7A2795AC64C7B14E82F2AE1EE767A5AF9F90E527E99AABB935560FA27C4`**。
- 自检：无前缀/反斜杠/qytp-zip-/app-llama/cloud-review 全 0；/data/ 与 /logs/ 下文件 0；根 models/ 空（app/vendor/models 4 png 为品牌图标）；.pid 与 app/*.log 0；字体两件字节一致；许可 3/3；config 5 键空且无 `D:\LocalModels`、无 LocalModels\mmproj；包内版本 app.mjs=package.json=1.12.0、TUI=2.0.0。
- 与首轮差异：字节 **+40**（README 17,649 vs 17,598，+51 B）；条目/文件/目录 不变 3,955/3,453/502；SHA 全变；发布目录（不含 data）271,458,244 → **271,458,295 B（+51）**。
- 与 v1.11.2：zip 127,986,879 → **127,992,763（+5,884）**；条目/文件不变。
- 证据：`build2.out.txt`、`make-zip2.out.txt`；本文件；`zip-check.txt`（终版追加块）。
- 下一步：发布包冒烟（工作区外，7 项 244 断言，PROBE_SKIP_SWITCH=1）→ commit/tag/push/Release（均待）。

---



## 发布（2026-11-29）

| 项 | 值 |
|---|---|
| commit | **ed558fb** release: v1.12.0（审查过程可视化 + 阶段2 心跳修复） |
| tag | annotated **v1.12.0**（对象 01db98a） |
| push | main + tag 走 SSH over 443；67d8be6..ed558fb |
| CI | success（run 46220414682） |
| Release | https://github.com/testifypred/QingYaoTP-LocalAILauncher/releases/tag/v1.12.0 |
| 主包 asset | 127,992,763 B · GitHub digest `sha256:1d519c05a8f308d71cb82eaee73354dbc47f4780be59784a65c08cbde407f60e` = 本地 SHA256 ✓ |
| 视觉包 asset | 38,408,198 B · `sha256:d7924534b30143f3791d26c143b95656306ae1ffa08d52557ee25d56699a11d3` = 本地 SHA256 ✓ |
| 上传方式 | `create-release-v1.12.0.mjs`（幂等；本机需 `node --use-system-ca` 绕开加速器 TLS 中间人） |

## 冒烟（2026-11-29 11:20–11:26，工作区外）

- 产物核对：zip **127,992,763 B / 3,955 条目 / SHA256 1D519C05A8F308D71CB82EAEE73354DBC47F4780BE59784A65C08CBDE407F60E 实测与定稿一致**；包内无 `app/llama`、无 `data/cloud-review`；包内字体 `vendor/fonts/noto-serif-sc/`（woff2 5,680B + OFL.txt 5,701B）；包内 `app/localai-tui.mjs` 有 `const VER = "2.0.0"`；包内 app.mjs `APP_VERSION="1.12.0"`、package.json `"version":"1.12.0"`；包内 `app/README.md` **17,649B / 6843F7A2795AC64C7B14E82F2AE1EE767A5AF9F90E527E99AABB935560FA27C4**，与仓库 README 实测同哈希。
- 解压：`C:\Temp\qytp-v1120-smoke`（**工作区外**，expand 58s，摊平顶层到根 = 258.9 MB / 3,453 文件）；config.ini `modelDir=D:\LocalModels`（包内原值为空；仅本地运行时改）。
- 启动：`Start-Process "QingYaoTP AILauncher.exe" -RedirectStandardOutput/-RedirectStandardError`；`/health` ok（1s 内）；`/api/version`：version=**1.12.0**、commit=""、builtAt=2026-11-29T02:44:14Z、buildSource=mtime、dirty=false、node=**v24.19.0**、dir=`C:\Temp\qytp-v1120-smoke\app`、pid=28708、port=8099；`POST /api/load` 4B ctx=16384 → 11.1s ready，gpu=vulkan。

| # | 探针 | 结果 | 断言 | 原始输出 |
|---|---|---|---|---|
| 1 | probe-version（第二参=包内 app\app.mjs） | **14/14 PASS** | 14 | smoke\probe-version.out.txt |
| 2 | probe-debug | **54/54 PASS** | 54 | smoke\probe-debug.out.txt |
| 3 | probe-code-review-stream（PROBE_SKIP_SWITCH=1） | **45/45 PASS（跳过 3）** | 45 | smoke\probe-code-review-stream.out.txt |
| 4 | probe-readme（UI） | **21/21 PASS** | 21 | smoke\probe-readme.out.txt |
| 5 | probe-code-window-ui（UI） | **10/10 PASS** | 10 | smoke\probe-code-window-ui.out.txt |
| 6 | probe-code-panel-v2（UI + 4B） | **44/44 PASS** | 44 | smoke\probe-code-panel-v2.out.txt |
| 7 | probe-review-watchdog（UI + 临时实例） | **56/56 PASS** | 56 | smoke\probe-review-watchdog.out.txt |
| | **合计** | **244/244 全绿** | **244** | 14+54+45+21+10+44+56 = 244（与预期一致） |

- 无 EPERM、无环境红、无需隔离复跑（工作区外运行正常）。
- 亮点证据：review-stream 的 SSE 序列里出现了 **progress 事件**（meta → delta… → progress → delta…；审查 32.5s / fix 8.2s）→ v1.12.0 进度追踪在发布包内真实生效；panel-v2 真模型审查 38.7s + 一键纠正写回；watchdog 的 B 段用 4B 硬链接起临时实例（8198 端口）验证后端停滞看门狗并清理干净。
- 收尾：`QingYaoTP AILauncher.exe --stop` 后 **8099 立即空闲**；删除 `C:\Temp\qytp-v1120-smoke`（实测已不存在）；8099/9333 空闲、无 launcher/node 残留。
- 证据：本节 + `smoke\`（7 个 .out.txt、launcher.out/err.txt 与 stop.out/err.txt 均 0B、shots\ 2 张）。
- 结论：**终版 v1.12.0 zip 冒烟通过（244/244）**，可进入 commit/tag/push/Release。

