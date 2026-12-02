# DeepSeek Harness 原生项目关联插件

插件通过 DeepSeek Harness Host 的工作区服务创建或查找本机工作区，并把同一目录下已有的 ACP 会话归入工作区。启用桌面派发后，工作台可通过已打开的原会话投递追问。工作区归组和桌面派发会保留原会话编号。

## 安装和启用

1. 在插件目录创建 `our-future-native.local.json`。目录填写已经存在的真实项目路径。令牌可用 `node -p "require('node:crypto').randomBytes(32).toString('base64url')"` 单独生成。

   ```json
   {
     "enabled": true,
     "port": 19389,
     "token": "替换为刚生成的随机令牌",
     "directories": ["<已存在的本机项目绝对路径>"],
     "allowDirectoryGrants": false
   }
   ```

2. 在 DeepSeek Harness 桌面端打开「插件」→「添加插件」，输入此插件目录的绝对路径，选择启用并按提示重新启动桌面端。可在退出桌面端后使用其自带的 `dsh.cmd plugin --profile desktop add <插件目录绝对路径>`。使用本地目录安装，便于插件读取同目录的私有配置文件。
3. 在正式 Hub 的 `hub.sqlite.integrations.json` 中为现有 `deepseek` 对象添加 `bridgeConfig`，指向同一配置文件的绝对路径。保留已有执行器设置并重启 Hub。若现有启动环境同时配置 `OUR_FUTURE_DEEPSEEK_BRIDGE_URL` 和 `OUR_FUTURE_DEEPSEEK_BRIDGE_TOKEN`，Hub 优先使用这组值。
4. 在 Our Future 的「三助手项目关联」中更新关联，然后从该项目创建并启动日常事项。工作区匹配实际路径。只有这次会话的编号和实际目录都得到原生 Host 确认，才会记录归组结果。

如需直接在 Our Future 工作台逐个授权新项目，把 `allowDirectoryGrants` 设为 `true`，再重启 DeepSeek Harness。工作台显示「授权此目录并关联」时，核对路径后确认。插件为这一个已存在的规范路径保存授权，父目录、子目录和其他项目各自需要授权。工作台授权保存在同目录的 `our-future-native.grants.local.json`，重启后继续生效。关闭这个选项后，插件继续使用 `directories` 中配置的独立目录。

私有配置文件应留在这台电脑上。插件包的文件清单排除了私有配置。将 `enabled` 改为 `false` 后重启 DeepSeek Harness 即可关闭监听。也可通过原生插件管理界面停用插件。

将同一份本机配置中的 `allowDesktopDispatch` 设为 `true`，在 DeepSeek Harness 重新载入插件、Our Future 重新启动本机 Hub 后启用桌面派发。Hub 使用 `http://127.0.0.1:4318/mcp`。工作台会在项目目录、工作区和已有会话编号一致时复用桌面会话。正在运行的桌面对话释放后，工作台会续接同一交办。本轮工具权限限于这次交办，随本轮结束撤销。首次开会话继续使用 ACP。

插件 0.2.0 支持工作台的工作区终端、本地网页预览、外部写入请求与工具受阻反馈。重新加载插件后，`GET /capabilities` 的 `value.capabilities.turns.workspaceToolsVersion` 返回 `1`。旧版桌面插件缺少此字段时，工作台会通过 ACP 续接同一会话。

## 接口和验证

插件仅监听 `127.0.0.1`。基址为 `http://127.0.0.1:<port>/our-future-dsh`，各请求使用配置中的 Bearer 令牌。

| 方法和路径 | 操作 |
| --- | --- |
| `GET /capabilities` | 返回本插件的工作区登记、会话归组和归组后设置会话标题的能力 |
| `GET /workspaces` | 列出允许目录下已登记的工作区 |
| `POST /directories/grant` | 仅在安装时开启授权选项后接受 `requestId` 和已核对的规范 `path`，保存一个目录 |
| `POST /workspaces/create` | 通过 `requestId`、`path`、可选 `title` 登记或查找工作区 |
| `POST /workspaces/attach-session` | 通过 `requestId`、`path`、`sessionId` 将同目录会话归组。传入可选 `title` 时，在确认归组后设置原生会话标题，并返回 `sessionTitleSynced`。`sessionListNotified` 记录原生会话列表的通知结果 |
| `POST /turns/start` | 用当前运行编号向已打开的同目录原会话投递本轮交办 |
| `POST /turns/status` | 核对同一运行编号和会话的投递或执行状态 |
| `POST /turns/cancel` | 停止同一运行编号在这个会话里的本轮交办 |

