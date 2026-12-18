# Our Future

本机多助手协作工作台 · Windows · 3.1.0

把同一项目下的讨论、分工、文件和交付记录放在一起。在项目对话里可以单独提问、连续 @ 多位助手，也可以让负责人安排后续工作。需要明确验收标准时，进入专业协作，与总策划确认目标，按岗位方案或工作流推进。

| 要做的事 | 去哪里 |
| --- | --- |
| 选一个目录，查看哪些助手能处理它 | 项目管理与目录关联 |
| 发一条消息，安排多人协作 | 项目对话或日常群聊 |
| 讨论需求，确认分工后推进 | 专业协作与岗位方案 |
| 检查连接、模型和思考强度 | 中转站与事项输入区，具体选项取决于客户端 |
| 查看协作申请、回执和受阻原因 | 我的收件箱与事项工具记录 |

## 第一次使用

准备 Windows 10 或 11、Node.js 24 和随附的 npm。在 PowerShell 中用 `node --version` 和 `npm.cmd --version` 检查安装。把源码解压到可写目录，首次准备依赖需要联网。

**先看演示**。在仓库根目录执行下面两行。演示使用独立的本机数据文件和动态端口，无需登录助手。按回车结束进程。

```powershell
node desktop/prepare.cjs
node desktop/rolesWeb.cjs --demo
```

**开始使用**。双击以下任一入口。它们共用公开版资料库，首次会安装锁文件指定的依赖并构建前端。升级前请先退出旧版并备份[本地资料](PRIVACY.md)。

| 入口 | 用途 |
| --- | --- |
| `Start-Our-Future.cmd` | 主控制台。已构建托盘时使用托盘，否则打开默认浏览器 |
| `Start-Our-Future-Chat.cmd` | 直达日常群聊 |
| `Start-Our-Future-Desktop.cmd` | 独立 Electron 窗口，首次还需下载 Electron |

浏览器控制台模式下请保留命令窗口，输入 `R` 后回车重新打开，直接回车停止。可以运行 `.\Start-Our-Future.cmd --console` 跳过托盘。工作台内的隔离网页渲染与截图也需要 Electron。浏览器版用户如需该功能，在根目录运行 `node desktop/prepare.cjs --electron` 即可准备依赖。

正式入口使用本机 `127.0.0.1:4318`。遇到端口冲突，请先查明占用进程，无需强制结束它。不要同时启动多个进程访问同一数据库。

## 接入自己的助手

源码不含账号、密钥和正式项目。请安装并登录要使用的客户端，用自己的测试目录开始。实际派发可能消耗额度，部分工具可修改已授权的文件。请先看[隐私与本地数据](PRIVACY.md)。

### 本机客户端

首次启动后退出，在 `%APPDATA%\our-future-public-desktop\data` 中创建 `hub.sqlite.integrations.json`。下面是只接入 Codex CLI 的示例，用本机实际可执行文件的绝对路径替换示例路径。请勿把此文件放进 Git。

```json
{
  "codex": {
    "executable": "C:/Tools/Codex/codex.exe"
  }
}
```

其他客户端按需增加同级配置。`antigravity.executable` 指向 `agy.exe`，`deepseek.executable` 指向 DeepSeek Harness。需要在 Codex 桌面端归组时可再配置 `codex.desktop.codexHome`。DeepSeek 也提供[可选本机插件](backend/runtime/deepseek-native-plugin/README.md)。

重启后在工作台检查连接，创建项目并选择目录，再核对项目授权。客户端登录、桌面项目关联和可执行某项任务各有条件。部分客户端仅支持默认模型或不报告实际用量。

### 其他可选功能

- **Gemini Tasks** 使用 Edge 或 Chrome 的独立浏览器资料目录。读取模型或派单时可能启动专用窗口。用自己的账号登录，若希望关闭自动拉起，可在启动前设置环境变量 `OUR_FUTURE_GEMINI_AUTO_LAUNCH` 为 `0`。不要对外开放浏览器调试端口。
- **WorkBuddy** 的国内版和国际版分别配对。需要自行安装客户端并编译下面的桌面桥。只在信任的项目中启用配对。默认不自动为新项目配对，也不自动拉起客户端。可分别设置 `OUR_FUTURE_WORKBUDDY_AUTO_CONNECT`、`OUR_FUTURE_WORKBUDDY_AUTO_LAUNCH` 为 `1` 再启动。
- **中转站** 的本机状态、用量计算和连接代码随仓库提供。独立运行的外部中转服务、特定客户端和账号没有随附。依赖它们的功能仅在本机完成配置后可用。

### 编译 Windows 扩展

安装 .NET 8 SDK 和 Windows 桌面运行时后，分别在根目录运行需要的命令。构建脚本只在本机生成运行文件，桌面桥会登记本次构建的校验值。

```powershell
.\desktop\tray-source\build.cmd
.\workbuddy-bridge\build.cmd
```

## 开发与验证

`frontend` 为 React 界面，`backend` 为 Node.js 与 SQLite 服务，`desktop` 包含启动器、托盘和 Electron 外壳，`relay-kit` 提供本机连接与计量组件，`workbuddy-bridge` 为 Windows 桌面桥源码。

如需单独运行后端，在准备依赖后执行 `node backend/server.mjs --demo`。命令行服务默认使用 `backend/data`，与公开版桌面入口分开。可以在启动命令行服务前将 `OUR_FUTURE_PORT` 设置为 `0` 来分配空闲端口。终端打印的一次性访问链接请仅在本机打开。

```powershell
node desktop/prepare.cjs --electron
npm.cmd --prefix frontend run build
npm.cmd --prefix frontend test -- --maxWorkers=2 --testTimeout=90000
node --no-warnings --test --test-concurrency=2 "backend/**/*.test.mjs" "backend/test-*.mjs" "desktop/test/*.test.mjs"
node tools/check-public.mjs
```

如需运行包含两版 WorkBuddy 的本机模拟交办测试，请先完成桌面桥构建，再运行 `dotnet build .\workbuddy-bridge\tests\WorkBuddyAutomationChecks.csproj -c Release --configfile .\workbuddy-bridge\NuGet.Config`。托盘测试也需要先完成托盘构建。部分终端测试需要单独配置 Windows 隔离环境，未配置时会跳过。发布检查需要 Git 检出目录。建议在独立的测试环境中运行回归，避免将真实账号和资料带入测试。

[贡献指南](CONTRIBUTING.md) · [安全反馈](SECURITY.md) · [MIT 许可证](LICENSE)
