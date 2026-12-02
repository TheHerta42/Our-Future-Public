# Our Future

Our Future 是在 Windows 本机运行的 AI 协作工作台。你可以把项目关联到自己的目录，在同一事项里给 Codex、Antigravity 和 DeepSeek 派发任务，查看各自的交接、回执和待审批操作。工作台也支持群聊和分阶段审查。首次打开时，项目、事项和聊天记录均为空。三个助手按客户端名称显示，工作台只给出任务和工具所需的指令。

## 启动桌面版

1. 安装 Node.js 24，并确认在 PowerShell 中运行 `node --version` 和 `npm.cmd --version` 都能看到版本号。
2. 解压源码，双击根目录的 `Start-Our-Future-Desktop.cmd`。首次启动会下载锁定的前端依赖和 Electron，并构建界面。
3. 打开左侧面板的「工作区」，添加一个已有的本地目录。再点「新建项目」，填写项目名称并选择刚添加的工作区。要让助手自动接单，先完成下面的本机接入。

关窗后工作台会留在系统托盘。从托盘菜单选择退出，可一并停止本次启动的 Hub。桌面版把数据库和日志分别写入 `%APPDATA%\our-future-public-desktop\data\` 和 `%APPDATA%\our-future-public-desktop\logs\`。

## 用浏览器打开

在仓库根目录运行以下命令。

```powershell
npm.cmd --prefix frontend ci
npm.cmd --prefix frontend run build
node backend/server.mjs
```

打开终端打印的控制台启动链接。链接带有本次启动的操作者令牌，只应在自己的电脑使用。直接运行后端时，数据库默认为 `backend/data/hub.sqlite`。桌面版与这个入口默认各用一份数据库。按 Ctrl+C 可以停止终端里的 Hub。

Hub 默认监听 `127.0.0.1:4318`。如需同时运行另一份工作台，可在 PowerShell 中先设置 `$env:OUR_FUTURE_PORT = '0'`，让系统分配空闲端口。通过 `OUR_FUTURE_DB` 可以指定另一份数据库的绝对路径。

## 接入自己的助手

先在本机安装并登录需要使用的客户端。再在 Hub 的数据库旁创建 `hub.sqlite.integrations.json`。如果改过数据库名称，配置名为完整数据库文件名加 `.integrations.json`。只写准备接入的客户端，下面以 Codex 为例，把占位文字替换为本机可执行文件的绝对路径。Windows 路径在 JSON 中可以用正斜杠。

```json
{
  "codex": {
    "executable": "<Codex CLI 可执行文件的绝对路径>"
  }
}
```

Antigravity 对应 `antigravity.executable`，填写 `agy.exe` 的路径。DeepSeek 对应 `deepseek.executable`，填写 DeepSeek Harness 桌面程序的路径。保存后重启 Hub，打开项目的连接面板，核对各客户端状态和授权目录。

若要在原生桌面应用中归组会话，Codex 还可配置 `codex.desktop.codexHome`，并按面板提示授权目录。DeepSeek 提供可选的本机桥接插件，已归组会话的桌面派发使用 Hub 默认端口 4318。[DeepSeek 原生插件安装说明](backend/runtime/deepseek-native-plugin/README.md)

## 代码目录与测试

| 目录 | 内容 |
| --- | --- |
| `backend/` | 本机 HTTP 服务、SQLite 存储、任务工作流、聊天和审批 |
| `backend/runtime/` | 客户端适配器、MCP 通信和可选桌面插件 |
| `frontend/` | React 和 TypeScript 控制台、群聊页面与 Vite 构建配置 |
| `desktop/` | Electron 主进程、预加载桥接、托盘和 Hub 进程管理 |

在仓库根目录可运行以下检查。空库测试使用临时目录，检查首次启动和重启后的项目、工作区、消息和任务数量。

```powershell
node --test backend/clean-start.test.mjs
npm.cmd --prefix desktop test
```

## 许可证

项目源码采用 [MIT 许可证](LICENSE)。客户端由使用者单独安装，各第三方依赖沿用其自身许可证。
