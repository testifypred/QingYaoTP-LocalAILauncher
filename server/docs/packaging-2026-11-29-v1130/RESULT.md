# v1.13.0 首轮打包与 zip 自检（第一包，2026-11-29）

> **口径**：本目录记录 v1.13.0 **首轮（第一包）** 实测。README 当前已是 v1.13.0 终态（17,633 B，含 122.1 MB / 3,955 条目 / 258.9 MB / 3,453 文件 / 93 探针 / 72 条 / 1,588 断言），且**包内 app/README.md 与仓库同哈希**；若后续不再改 README，本包可直接作为候选最终包，否则重打第二包。
> 本轮只执行 build-portable + make-zip + zip 自检；未跑冒烟、未做 git 写、未改源码/探针/文档。

## 一、版本（包内实测）

| 位置 | 值 |
|---|---|
| `app/app.mjs` `APP_VERSION` | **1.13.0** |
| `app/package.json` `version` | **1.13.0** |
| `app/localai-tui.mjs` `VER` | **2.0.0**（TUI 独立版本线，不变） |

## 二、构建（build-portable.ps1）

命令：`cd D:\LocalModels\server; powershell -NoProfile -ExecutionPolicy Bypass -File .\build-portable.ps1`

- 退出码 **0**；共 **8 步**（复制服务端/界面 → node-llama-cpp → TTS 依赖 → 视觉拆分 → Node 运行时 → 编译启动器 → 编译调试工具 → 写配置与说明）。
- 产物：**258.9 MB / 3,453 个文件**（不含 `data\`；app/ 144.9 MB）；另有 `data\` 138.8 MB（运行期缓存，build 时从 TEMP 保留还原）。
- 自检：**主包无 `app\llama`**（视觉已拆分）。
- 启动器 `QingYaoTP AILauncher.exe` = **64,000 B**；`DebugTool.exe` = **42,496 B**（与 v1.12.0 一致）。
- 字体在包：`app/vendor/fonts/noto-serif-sc/noto-serif-sc-subset.woff2`（**5,680 B**）、`OFL.txt`（**5,701 B**）。
- 源码↔dist **11/11 同哈希**（app.mjs/app.html/localai.mjs/localai-tui.mjs/package.json/vision-pack.mjs/doc-extract.mjs/code-review-multi.mjs/README.md/woff2/OFL.txt）。
- 本地 dist `config.ini` 被 build 重置（`modelDir=` / `autoLoad=`，预期；本机跑 dist 要手填 modelDir）。

## 三、交付 zip（make-zip.ps1）

命令：`cd D:\LocalModels\server; powershell -NoProfile -ExecutionPolicy Bypass -File .\make-zip.ps1`

- 版本（取自 app.mjs）：**1.13.0**
- 产物：`D:\LocalModels\dist\QingYaoTP-AILauncher-v1.13.0.zip`
- **127,995,461 B / 122.1 MB / 3,955 条目 / 56.5 s**
- **SHA256 `7A88FCE3D1C1776FC26C47EBBD8907C2D5F2BA08AB0624046462AEB7001204DE`**
- 结构：3,453 文件 + 502 目录项 = 3,955；根目录 9 文件 + 6 目录（app/ data/ logs/ models/ plugins/ runtime/）。
- 脚本自检：**无 app/llama 条目**；无 data/cloud-review* 条目。
- **README 同哈希**：仓库 README.md = 包内 app/README.md = dist app/README.md = **17,633 B / `BF91F3B27C45228B1EE507A023F044D455344F77A6ED1D6754E882CBDBA04AD2`**（首轮即同哈希；README 已含 v1.13.0 终态数字）。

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
| models/ 运行数据 | 根 models/ 空；`app/vendor/models/*.png` 4 个品牌图标（既有资产，非运行数据） |
| .pid / app/*.log | **0** |
| 字体 | woff2 5,680 B + OFL.txt 5,701 B 均在包，字节与源一致 |
| 许可 | app/LICENSE、app/NOTICE、app/THIRD_PARTY_NOTICES.md **3/3** |
| config 消毒 | modelDir=/autoLoad=/vkDevices=/visionModel=/visionMmproj= 空；无 `D:\LocalModels`、无 LocalModels\mmproj；cloud 三键模板本就不含 |
| 包内版本 | app.mjs=1.13.0、package.json=1.13.0、TUI VER=2.0.0 |
| 关键文件 | 18 个关键项全部存在（含 runtime/node.exe、README、vision-pack、debug 系列） |

## 五、与 v1.12.0 / 上一版对照

| 项 | v1.12.0 终版 | v1.13.0 首轮 | 差 |
|---|---|---|---|
| zip 字节 | 127,992,763 B | **127,995,461 B** | **+2,698 B** |
| 条目 | 3,955 | **3,955** | 0 |
| 文件 | 3,453 | **3,453** | 0 |
| 目录项 | 502 | **502** | 0 |
| SHA256 | 1D519C05…F60E | **7A88FCE3…04DE** | 全变 |
| 发布目录（不含 data） | 271,458,295 B | **271,467,323 B** | **+9,028 B**（app.mjs/app.html 内容变化） |
| 包内版本 | 1.12.0 / TUI 2.0.0 | **1.13.0 / TUI 2.0.0** | 对齐 |

## 六、过程与环境

- 构建前：`dist\QingYaoTP AILauncher` 无 launcher/node 进程占用；8099 空闲。
- build → zip 之间**未运行 dist 实例**（避免 models\workspace 运行数据进包）。
- 未停/未动其它服务；未 git 写、未跑冒烟；仅写 dist/ 与本证据目录。
- 证据：本文件、`build.out.txt`、`make-zip.out.txt`、`zip-check.txt`。

## 七、备注 / 下一步

1. **README 已与包内同哈希**且含终态数字（93 探针 / 72 条 / 1,588 断言）；若无后续 README 改动，本包可直接进入冒烟，必要时再作为最终包（由 Lead 决策）。
2. **发现一处 README 小笔误（未改，禁区）**：README:191「比上一版多 2 个文件：思源宋体 woff2 子集 + OFL 许可文本」是 v1.11.2→v1.12.0 的旧口径；v1.12.0→v1.13.0 文件数同为 3,453，此括号建议下轮发版文案修正。
3. 发布包冒烟（工作区外，7 项 244 断言，PROBE_SKIP_SWITCH=1）、commit/tag/push/Release 均待。

---

## 终版（第二轮，2026-11-29）——README:191 修正后重打

> **首轮包作废**：`127,995,461 B / SHA256 7A88FCE3…04DE`（README:191 旧口径未修，包内 README 落后 29 B）。以本节终版为准。

- 触发：README:191「比上一版多 2 个文件…」→「v1.12.0 起固定的文件数——比 v1.11.1 多 2 个：思源宋体 woff2 子集 + OFL 许可文本」；README 变为 **17,662 B / `629AC5FDEA4C31473E6D65921A178711A3ABCD4919815BA3EB28684F52FD07FD`**，重跑 build-portable → make-zip。
- 构建：exit 0 / 8 步；**258.9 MB / 3,453 文件**（app/ 144.9 MB；data/ 138.8 MB 运行期缓存）；自检无 app\llama；字体 woff2 5,680B + OFL 5,701B；exe 64,000 / 42,496B；源码↔dist 11/11 同哈希（含 README）。
- 终版 zip：`dist\QingYaoTP-AILauncher-v1.13.0.zip`
  - **127,995,475 B / 122.1 MB / 3,955 条目（3,453 文件 + 502 目录）/ 43.5 s**
  - **SHA256 `76E2942CEEE58CD7778C90FD4071E6A36B0E799870D562996B1B24CFEEB5029C`**
- **README 同哈希**：仓库 = 包内 app/README = dist app/README = **17,662 B / `629AC5FDEA4C31473E6D65921A178711A3ABCD4919815BA3EB28684F52FD07FD`**。
- 自检：无前缀/反斜杠/qytp-zip-/app-llama/cloud-review 全 0；/data/ 与 /logs/ 下文件 0；根 models/ 空（app/vendor/models 4 png 品牌图标）；.pid 与 app/*.log 0；字体两件字节一致；许可 3/3；config 5 键空且无 `D:\LocalModels`、无 LocalModels\mmproj；包内版本 app.mjs=package.json=1.13.0、TUI=2.0.0。
- 与首轮差异：字节 **+14**（README 17,662 vs 17,633 = +29 B）；条目/文件/目录 不变 3,955/3,453/502；SHA 全变；发布目录（不含 data）271,467,323 → **271,467,352 B（+29）**。
- 与 v1.12.0：zip 127,992,763 → **127,995,475（+2,712）**；条目/文件不变。
- 证据：`build2.out.txt`、`make-zip2.out.txt`；本文件；`zip-check.txt`（终版追加块）。
- 下一步：发布包冒烟（工作区外，7 项 244 断言，PROBE_SKIP_SWITCH=1）→ commit/tag/push/Release（均待）。

---



## 发布（2026-11-29）

| 项 | 值 |
|---|---|
| commit | **59d832f** release: v1.13.0（审查轨迹 + 回放 + 证据链） |
| tag | annotated **v1.13.0**（对象 b9f7e5a） |
| push | main + tag（SSH over 443）；9f96144..59d832f |
| CI | success |
| Release | https://github.com/testifypred/QingYaoTP-LocalAILauncher/releases/tag/v1.13.0 |
| 主包 | 127,995,475 B · digest `sha256:76e2942ceee58cd7778c90fd4071e6a36b0e799870d562996b1b24cfeeb5029c` = 本地 ✓ |
| 视觉包 | 38,408,198 B · digest `sha256:d7924534…a11d3` = 本地 ✓ |
| 上传 | `create-release-v1.13.0.mjs`（本机需 `node --use-system-ca`） |

## 冒烟（2026-11-29 16:34–16:40，工作区外）

- 产物核对：zip **127,995,475 B / 3,955 条目 / SHA256 76E2942CEEE58CD7778C90FD4071E6A36B0E799870D562996B1B24CFEEB5029C 实测与定稿一致**；包内 app.mjs/package.json=**1.13.0**、TUI `const VER = "2.0.0"`；字体 woff2 5,680B + OFL.txt 5,701B；无 app/llama；包内 app/README.md **17,662B / 629AC5FDEA4C31473E6D65921A178711A3ABCD4919815BA3EB28684F52FD07FD** 与仓库 README 实测同哈希。
- 解压：`C:\Temp\qytp-v1130-smoke`（**工作区外**，expand 52.7s，摊平顶层 = 258.9 MB / 3,453 文件）；config.ini `modelDir=D:\LocalModels`（包内原值空）。
- 启动：launcher 以 Start-Process + -RedirectStandardOutput/-RedirectStandardError 启动；/health ok（1s 内）；/api/version：version=**1.13.0**、commit=""、builtAt=2026-11-29T08:03:22Z、buildSource=mtime、dirty=false、node=**v24.19.0**、dir=`C:\Temp\qytp-v1130-smoke\app`、pid=11488、port=8099；POST /api/load 4B ctx=16384 → 5.9s ready（gpu=vulkan）。

| # | 探针 | 结果 | 断言 | 原始输出 |
|---|---|---|---|---|
| 1 | probe-version（第二参=包内 app\\app.mjs） | **14/14 PASS** | 14 | smoke\\probe-version.out.txt |
| 2 | probe-debug | **54/54 PASS** | 54 | smoke\\probe-debug.out.txt |
| 3 | probe-code-review-stream（PROBE_SKIP_SWITCH=1） | **45/45 PASS（跳过 3）** | 45 | smoke\\probe-code-review-stream.out.txt |
| 4 | probe-readme（UI） | **21/21 PASS** | 21 | smoke\\probe-readme.out.txt |
| 5 | probe-code-window-ui（UI） | **10/10 PASS** | 10 | smoke\\probe-code-window-ui.out.txt |
| 6 | probe-code-panel-v2（UI + 4B） | **44/44 PASS**（审查 29.8s） | 44 | smoke\\probe-code-panel-v2.out.txt |
| 7 | probe-review-watchdog（UI + 临时实例） | **56/56 PASS** | 56 | smoke\\probe-review-watchdog.out.txt |
| | **合计** | **244/244 全绿** | **244** | 14+54+45+21+10+44+56 = 244（与预期一致） |

- 无 EPERM、无环境红、无需隔离复跑。
- 亮点：review-stream 的 SSE 序列出现 **progress 事件**（meta → delta… → progress → delta…；审查 27.6s / fix 7.1s）→ v1.13.0 追踪在发布包内真实生效；panel-v2 真模型审查 + 一键纠正写回；watchdog B 段用 4B 硬链接起临时实例（8198 端口）验证后端停滞看门狗并清理干净（端口/pid/临时目录复原、源模型未动）。
- 收尾：`QingYaoTP AILauncher.exe --stop` 后 **8099 立即空闲**；删除 `C:\Temp\qytp-v1130-smoke`（实测已不存在）；8099/9333 空闲、无 launcher/node 残留。
- 证据：本节 + `smoke\\`（7 个 .out.txt、launcher/stop 日志 0B、shots\\ 2 张）。
- 结论：**终版 v1.13.0 zip 冒烟通过（244/244）**，可进入 commit/tag/push/Release。

