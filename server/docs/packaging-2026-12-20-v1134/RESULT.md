# v1.13.4 打包 / 自检 / 冒烟（2026-12-20）

> 构建到临时 OutDir（不触碰 `D:\LocalModels\dist\QingYaoTP AILauncher` 活安装），make-zip 输出到 `dist`；zip 解压到工作区外做 7 项冒烟。

## 一、版本与构建

- 版本：`server/app.mjs` `APP_VERSION=1.13.4`、`server/package.json=1.13.4`、`server/localai.mjs` `VERSION=1.13.4`、`localai-tui.mjs` `--main-ver` 默认 1.13.4、`probe-tui-tools.mjs` 3 处 1.13.4；TUI `VER=2.0.0` 独立不变。
- build-portable.ps1 `-OutDir C:\Temp\qytp-release-v1134\build\dist\QingYaoTP AILauncher`：exit 0；产物 **3,456 文件 / 271,527,895 B**；`QingYaoTP AILauncher.exe` 64,000 B、`DebugTool.exe` 42,496 B；自检“主包无 app\llama”。
- 构建源：`main` @ `b9156af` 之后、发布提交前的工作树（功能提交 `eb2df94` + 修复提交 `a7dac06`/`f4ad18e`/`f0fe1a8` + README `b9156af`；文档与证据在发布提交里）。

## 二、交付 zip

- 文件：`D:\LocalModels\dist\QingYaoTP-AILauncher-v1.13.4.zip`
- **128,013,999 B / 3,958 条目（3,456 文件 + 502 目录）/ SHA256 `0AA76D8198D84E0716DC2DD1546E830E8A17B683775AD480AB560C7B39405DE9`**
- make-zip.ps1：exit 0，脚本内自检无 `app/llama`、无 `data/cloud-review*`。
- zip 自检（`zip-check.txt`/`.json`，32/32 PASS）：无前缀/反斜杠/重复项；无 `app/llama`、无 `data/cloud-review*`；`data/`、`logs/` 无文件；根 `models/` 空、仅 4 个 vendor 品牌 PNG；`.pid/.log/.tmp` 0；`config.ini` 5 个空键（modelDir/autoLoad/vkDevices/visionModel/visionMmproj），无本机路径，UTF-8 BOM、port=8099、contextSize=16384；包内版本 1.13.4 / TUI 2.0.0；包内 README 18,823 B / SHA256 `C6C6F48E0BB6785BF75AA1AD85EC6579914FE875DCBDDE9A77B35DFE4433A8BF` 与仓库同哈希；许可 3/3；源码↔zip **29/29 同哈希**；体积 122.08 MiB。

## 三、发布包冒烟（工作区外）

- 解压：`C:\Temp\qytp-release-v1134\smoke\install`（脚本展开摊平顶层），`config.ini` 的 `modelDir` 改为 `D:\LocalModels`（BOM 保留）。
- 启动：`QingYaoTP AILauncher.exe`，`/health` OK；`/api/version`：**version=1.13.4**、`dir=C:\Temp\qytp-release-v1134\smoke\install\app`、node v24.19.0；`POST /api/load` 4B ctx 16384 → HTTP 200（seconds 7.2），ready `loaded=qwen3-5-4B-Q4_K_M.gguf`、context=16384、modelDir=`D:\LocalModels`。

| # | 探针 | 结果 | 断言 |
|---|---|---|---|
| 1 | probe-version（包内 app.mjs 路径） | **14/14** | 14 |
| 2 | probe-debug | **54/54** | 54 |
| 3 | probe-code-review-stream（`PROBE_SKIP_SWITCH=1`） | **45/45（跳过 3 项）** | 45 |
| 4 | probe-readme（Edge） | **21/21** | 21 |
| 5 | probe-code-window-ui（Edge） | **10/10** | 10 |
| 6 | probe-code-panel-v2（Edge，含 2 张截图） | **44/44** | 44 |
| 7 | probe-review-watchdog（Edge，隔离副本 `wd-run`；探针源码复制到安装 app 副本 + 真实 4B 逐字节副本） | **56/56** | 56 |
| | **合计** | **244/244** | 244 |

- 收尾：`--stop` 后清理本次临时 launcher 托盘树；8099/9333/8198–8205 均空闲；无临时 node/WebView2/Edge 残留；大体积临时目录（build/smoke/wd-run）已删除；`D:\LocalModels\dist\QingYaoTP AILauncher` 活安装未运行/未改动。
- 副作用：冒烟期间 `probe-readme` 通过 `/api/onboarding` 可能刷新 `D:\LocalModels\workspace\onboarding.json` 的 updatedAt（运行期文件）；`probe-code-panel-v2` 在临时安装的 workspace 内建删 probe 文件，跑完清理。

## 四、结论

- zip 自检 32/32 PASS；发布包冒烟 7 项 **244/244**；v1.13.4 可发布。

## 证据索引

- `build.out.txt`、`make-zip.out.txt`、`zip-check.txt`、`zip-check.json`
- `smoke\probe-*.out.txt`（7 个）、`smoke\version.json`、`smoke\state.txt`、`smoke\probe-code-panel-v2-*.png`（截图按 .gitignore 仅本地保留）
- `create-release-v1.13.4.mjs`（GitHub Release 上传脚本模板）

## GitHub Release

- **已发布**（2026-12-20）：https://github.com/testifypred/QingYaoTP-LocalAILauncher/releases/tag/v1.13.4
- 上传脚本：`create-release-v1.13.4.mjs`（`node --use-system-ca`，读 `GH_TOKEN`）；两个 zip 均 **201 uploaded**，服务端 digest 与本地一致：
  - `QingYaoTP-AILauncher-v1.13.4.zip` 128,013,999 B / `sha256:0aa76d8198d84e0716dc2dd1546e830e8a17b683775ad480ab560c7b39405de9`
  - `QingYaoTP-AILauncher-v1.6.0-vision-pack.zip` 38,408,198 B / `sha256:d7924534b30143f3791d26c143b95656306ae1ffa08d52557ee25d56699a11d3`
- 安全：本次发布用过的聊天内 PAT 请在发布后立即在 GitHub 撤销。
