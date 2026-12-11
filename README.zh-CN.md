# agy-family-usage

[English](README.md) | 简体中文

面向 Google AI Ultra 家庭组拼车的用量统计插件，注重隐私保护。支持 **Antigravity 桌面端**、**Antigravity IDE** 与 **`agy` CLI**，可在 macOS / Windows / Linux 上运行，用量数据上报到群主自建的排行榜服务（[agy-family-usage-server](https://github.com/sprooc/agy-family-usage-server)）。

## 功能

- **体积小，不用额外安装**：发布包是一个约 25KB 的 zip，所有平台通用，由 GitHub Actions 用 `bun build` 打包。它直接使用 Antigravity 桌面端自带的 Node.js（`agy-node`）运行，装了 Node.js 22.5+ 时优先用它。不依赖任何 npm 包。
- **只统计安装之后的用量**：插件首次运行的时刻写入 `install_cutoff_ms`，之后永不重置。在这之前的记录（包括安装当天更早的用量）一律不计。
- **行级游标与离线补报**：插件为每个会话 `.db` 记录 `last_rowid`。中途停用几天也没关系，重新启用后，缺失的记录会按**实际发生的日期和小时**补记，再分批上报。
- **小时级明细**（v1.1）：每天的用量还会按小时拆分，用于看板的 1 小时 / 5 小时图表和分时段统计。
- **周额度 / 5 小时额度快照**（**默认关闭**）：只需一位成员开启，每 30 分钟采集一次，空闲时也能更新。采集不调用模型、不消耗 Token，只在 CLI 登录家庭组账号时上传。设置方法见下文「额度快照」。
- **多账号隔离**：各客户端当前登录的 Google 邮箱**只在本地**与 `init` 识别出的家庭组账号比对，私人账号以及 `GEMINI_API_KEY` / `GOOGLE_API_KEY` 模式的用量都不会计入。如果停用插件期间用过私人账号，可以用 `skip-offline` 跳过这部分积压记录。
- **多设备合并**：`device_hash` 取主机名 + 系统平台的 SHA-256 前 8 位，看板会把同一名称下所有设备的用量相加，所以每台设备要登录同一个家庭组账号（或使用相同的 `--name`）。
- **不阻塞 IDE / CLI**：Stop 钩子无论如何都以退出码 `0` 结束并输出 `{}`，HTTP 请求超时不超过 2.5 秒。上报默认每 3 分钟最多一次；新增用量超过 $0.50 或有往日数据待上报时会立即上报。

## 安装

### 1. 安装插件

从 [最新 Release](https://github.com/sprooc/agy-family-usage/releases/latest) 下载 `agy-family-usage.zip`（所有平台用同一个文件，约 25KB），直接解压到 agy 的插件目录即可。agy 会自动识别，不需要再执行安装命令。

macOS / Linux：

```bash
curl -fLO https://github.com/sprooc/agy-family-usage/releases/latest/download/agy-family-usage.zip
rm -rf ~/.gemini/config/plugins/agy-family-usage   # 仅升级时需要
unzip -o agy-family-usage.zip -d ~/.gemini/config/plugins
agy plugin list                                    # 应显示 agy-family-usage（1 skill, 1 hook）
```

Windows（PowerShell）：

```powershell
Invoke-WebRequest https://github.com/sprooc/agy-family-usage/releases/latest/download/agy-family-usage.zip -OutFile agy-family-usage.zip
Remove-Item -Recurse -Force "$env:USERPROFILE\.gemini\config\plugins\agy-family-usage" -ErrorAction SilentlyContinue   # 仅升级时需要
Expand-Archive agy-family-usage.zip -DestinationPath "$env:USERPROFILE\.gemini\config\plugins" -Force
agy plugin list
```

Windows 上请用这种方式，不要用 `agy plugin install`：agy 1.5.27 在 Windows 上安装任何带子目录的插件都会报 `rename ... Access is denied`。macOS / Linux 上也可以解压到任意位置后用 `agy plugin install ./agy-family-usage` 安装。

下面的命令在插件目录下运行：`~/.gemini/config/plugins/agy-family-usage`（Windows 为 `%USERPROFILE%\.gemini\config\plugins\agy-family-usage`）。

插件需要一个 JavaScript 运行时，会自动查找：先找 `PATH` 里的 `node`（建议 22.5 及以上），找不到就用 Antigravity 桌面端自带的 Node.js。如果机器上只装了 `agy` CLI、没装 Antigravity 桌面端，需要自行安装 [Node.js](https://nodejs.org) 22.5+。

### 2. 初始化配置

先用家庭组的 Google 账号登录 agy / Antigravity。然后在对话中输入 `/family-usage` 让 Agent 帮你配置，或者在插件目录下运行：

```bash
sh bin/agy-family-usage init --url "https://<看板域名>/agy-board" --token "群共享口令"
# Windows：.\bin\agy-family-usage.cmd init --url ... --token ...
```

看板地址和口令向搭建看板的群主索取。想自己搭建，见 [agy-family-usage-server](https://github.com/sprooc/agy-family-usage-server)。

`init` 会读取当前登录的账号，作为家庭组账号，不需要填写邮箱或昵称。看板上显示邮箱 `@` 前面的部分，完整邮箱只保存在本机。

可选参数：

- `--name <显示名>`：在看板上显示别的名字
- `--account <序号>`：agy 和 Antigravity 登录了不同账号时，`init` 会列出所有账号，用序号选出家庭组账号
- `--quota on|off`：额度快照，默认关闭
- `--agy-bin <路径>`：`agy` 不在 `PATH` 中时指定路径

`init` 可能出现的情况：

- 提示没有登录账号：先登录家庭组账号，再重新运行。
- 登录了多个账号：在终端里运行会让你选择。由 Agent 运行（非交互）时会报错并列出账号，Agent 应询问用户哪个是家庭组账号，再加上 `--account <序号>` 重新运行。

### 3. 验证

依次运行 `status`、`sync`、`board`（见下表），确认配置正确、能连上看板。之后**新开一个 agy 会话**，Stop 钩子才会生效，此后每次对话结束都会自动统计和上报。

Agent 代为安装时，不要在输出里显示群共享口令或任何 OAuth 令牌文件的内容。

### 4. 常用命令（可通过 `/family-usage` 调用，也可以直接在命令行运行）

在插件目录下运行 `sh bin/agy-family-usage <命令>`（Windows：`.\bin\agy-family-usage.cmd <命令>`）：

| 命令 | 作用 |
|---|---|
| `status` | 查看配置、安装起点、待上报日期和额度采集状态 |
| `sync` | 立即扫描，并上报所有待上报的日期 |
| `quota` | 立即采集并上报一次额度快照 |
| `board` | 在终端查看今日和近 7 天排行 |
| `audit` | 查看识别到的账号、本地账本和最近上传的数据 |
| `skip-offline` | 将游标快进到最新位置，积压记录不计入账本 |
| `--version` | 查看插件版本 |

### 5. 额度快照（需手动开启）

额度快照默认关闭。周额度和 5 小时额度是整个家庭组共享的，只需要**一位**成员上报。由这位成员编辑 `~/.gemini/agy-family-usage/config.json`（Windows 为 `%USERPROFILE%\.gemini\agy-family-usage\config.json`），加入或修改：

```json
{
  "QUOTA_TRACKING": true
}
```

其他字段保持不变。也可以用 `init --quota on` 达到同样效果。改完后运行一次 `quota` 命令确认能正常上报。默认由 Stop 钩子在对话结束时采集，间隔至少 30 分钟。

负责上报的成员，其 `agy` CLI 必须登录家庭组账号。是否开启额度快照不影响用量统计。

#### 空闲时每 30 分钟更新

在上报设备上，用登录 `agy` 的同一系统账号建立定时任务，每 30 分钟运行一次插件的 `quota` 命令。验证任务能上报后，在同一个配置文件中加入 `"QUOTA_SCHEDULED": true`，额度采集就由定时任务负责。设备需保持唤醒和联网。停用任务并删除 `QUOTA_SCHEDULED` 即可恢复 Stop 钩子采集。

- Linux 使用用户级 systemd timer，参照 [定时器配置](README.md#update-every-30-minutes-while-idle)。
- macOS 使用用户 LaunchAgent，将 `StartInterval` 设为 `1800`，用启动脚本的绝对路径运行 `quota`。
- Windows 使用任务计划程序，每 30 分钟运行一次 `bin\agy-family-usage.cmd` 的完整路径，参数为 `quota`。

## 隐私承诺

**绝不上传：**

- 对话内容、Prompt、工具参数或代码
- 工作区路径、项目名、文件名
- `conversation_id` / `session_id`
- 完整的 Google 邮箱、任何 OAuth 令牌或 API Key（看板名称是 `--name` 指定的名字，或邮箱 `@` 前面的部分）

所有状态都保存在本地 `~/.gemini/agy-family-usage/` 目录。你随时可以核对实际上传的内容：

- `last_uploaded_payload.json`：最近一次用量上报
- `last_uploaded_quota.json`：最近一次额度快照
- 或运行 `audit` 命令

上报 JSON 的格式示例见 [README.md](README.md#example-usage-report)。

## Web 看板

地址为群主部署的 `https://<看板域名>/agy-board/`，首次打开时输入群共享口令即可。看板包括：

- 时间范围：今天 / 近 7 天 / 近 30 天 / 近 90 天，或自定义起止日期；统计口径可选金额或 Token
- 用量图：
  - 按成员或按模型分层堆叠的柱状图，粒度可选 1 小时 / 5 小时 / 1 天，也可切换为表格
  - 有额度快照时，上方另有一条全组共享的周剩余额度折线（多人上报时取平均值）
- 排行：鼠标悬停可查看 Token 明细、模型占比、设备数和最近同步时间
- 额度：周额度与 5 小时额度剩余，以及距离重置的时间
- 时段：凌晨 / 上午 / 下午 / 晚上四个时段的用量，以及成员 × 24 小时热力图
- 中英文界面一键切换

## 新模型

插件按 Antigravity 每次生成时记录的模型标签识别模型，也就是模型选择器里显示的名字，例如 `Gemini 4 Neon (XHigh)` → `gemini-4-neon`。同一模型的各个档位价格相同，会归到一起。用量记录里只有数字模型编号，而 Google 会随时调整编号对应的模型和档位，所以固定的编号表只作为兜底。既没有标签、也不在编号表里的记录，上报为 `model-<编号>`。

模型单价，以及少见标签或编号的别名，由服务端的 `models_catalog.json` 维护，修改后自动生效。新模型发布时只需更新这个文件，不需要更新插件，看板会立即按新价格重新计价已存的数据。

## 开发

也可以直接在克隆的源码目录里用 Node.js 22.5+ 运行（`node scripts/manage.mjs <命令>`；源码里的 `hooks.json` 执行 `node scripts/on-stop.mjs`）。发布包用 [Bun](https://bun.sh) 打包：

```bash
bun tools/build.mjs --zip                       # 生成 dist/agy-family-usage/ 和 dist/agy-family-usage.zip
node tools/smoke.mjs dist/agy-family-usage      # 在当前系统上冒烟测试发布包
```

GitHub Actions（`.github/workflows/build.yml`）每次推送都会打包，并在 Linux、macOS、Windows 上做冒烟测试。推送与 `plugin.json` 版本一致的 `v*` tag 时，会把 zip 发布到 GitHub Release。

## 测试

```bash
node tests/verify.mjs   # 需要 Python 3，以及克隆到本仓库同级目录下的 agy-family-usage-server
AGY_FAMILY_PKG=dist/agy-family-usage node tests/verify.mjs   # 同上，但通过打好的发布包运行
```
