# Bot 指挥台（Bot Command Center）

**Bot 指挥台**（`bot-command-center`）在 Orca 右侧边栏集中显示本机与配对节点的 Bot。你可以查看实时状态和头像、管理分组、进入群聊、打开 Bot 主工作区或选择历史会话。

## 核心功能

- **真实 Bot 群组管理与一键进群聊**：自动只读识别 Orca 桌面端现有 Bot 群组、成员关系与最新群聊摘要；群组标题栏支持「左侧独立折叠按钮 + 主体区域点击直达群聊（`进群聊 ↗`）」，即便折叠成员列表也能一键进入群聊。同时支持在「群组管理」中创建、编辑和分配自定义群组，未分组 Bot 自动归入「独立 Bot」分区。
- **本机与远端多节点状态实时总览**：聚合本机与配对远端节点的全部 Bot，实时展示 `waiting`（等你处理）、`working`（工作中）、`idle`（空闲）、`paused`（已暂停）等状态；订阅 `agent.status.changed` 与 `workspace.changed` 事件自动刷新面板，并在底部状态栏同步展示状态摘要。
- **真实头像渲染**：自动读取本机 Bot 的 `avatar` / `avatarColor` 配置、自定义头像文件及 Orca 内置 mascot 资产，在面板中还原真实头像；对于远端或未配置本地头像的 Bot 自动优雅回退为图标占位。
- **宫格与列表视图**支持在 2–3 列自适应宫格和紧凑列表之间切换，自动记住视图和群组折叠状态。点击本机 Bot 时优先打开 Home Chat。点击配对节点上的 Bot 时，本机 Orca 会打开该 Bot 已同步的主工作区。点击会话数可查看历史会话。

## 1.0.3 更新

修复读取 Bot 列表较慢时，点击本机 Bot 卡片或历史会话可能提示「无法核实节点 本机 的 Bot 列表」的问题。本机名单核验的等待上限从 2 秒延长到 8 秒。超时或身份不符时仍会停止跳转，远端节点的等待上限保持不变。

## 1.0.2 更新

修复 macOS 首次安装后可能读不到 Bot 的问题。插件可直接使用当前 Orca 应用内置的命令行工具，无需手动创建快捷方式。

面板和状态栏会区分读取失败与确实没有 Bot 的情况。单个节点离线时，其他节点的 Bot 仍可查看。

## 1.0.1 更新

修复远端 Bot 卡片的跨机跳转。打开前会重新核对节点、Bot 身份和主工作区。节点离线、工作区未同步或目标不唯一时，面板会提示原因并停止跳转。

选择远端历史会话时，插件会请求**远端节点的 Orca 窗口**聚焦指定会话。只有远端确认聚焦才会显示成功。本机窗口不会自动切换到该会话。若未收到确认，可点击 Bot 卡片进入主工作区，再手动选择会话。

## 安装方式

### 方式一：通过 Orca CLI 安装（推荐）

```sh
orca plugin install Backtthefuture/orca-bot-center
```

### 方式二：通过 Orca 桌面端安装

1. 打开 Orca，进入 **Settings -> Plugins**。
2. 选择从 GitHub 仓库安装，输入 `Backtthefuture/orca-bot-center`（或完整仓库地址 `https://github.com/Backtthefuture/orca-bot-center`）。
3. 确认插件权限并启用后，即可在右侧边栏打开 **Bot 指挥台**。

### macOS 首次使用

从桌面端安装后，无需给 `orca` 创建全局快捷方式或修改 `PATH`。插件会先使用宿主明确指定的可用命令，再查找当前运行的 Orca 内置 CLI，最后才查找 `PATH` 中的命令。应用改名或安装在带空格的路径下也可使用。

如果面板提示未找到 CLI，请检查 Orca 是否安装完整。如果提示读取失败，请点击右上角刷新。节点离线时仍可查看其他节点的 Bot。

## 权限说明

本插件仅声明完成核心功能所需的最小权限集合：

| 权限 | 用途说明 |
| :--- | :--- |
| `workspace:read` | 读取当前工作区与多节点 Bot 运行上下文（包含本机与配对远端节点信息、Bot 列表、头像资产与群组元数据）。 |
| `workspace:write` | 响应面板操作，打开本机 Bot 会话、已同步的远端 Bot 主工作区或群聊工作区，以及切换右侧边栏。 |
| `agent:read` | 读取各 Bot / Agent 的实时运行状态并订阅 `agent.status.changed` 事件，以驱动面板与状态栏实时更新。 |
| `storage:own` | 在插件专属隔离存储中持久化用户偏好，包括自定义群组配置、宫格/列表视图选择以及群组折叠状态。 |
| `settings:own` | 读取与响应插件自身设置项（默认视图 `defaultView` 与自动刷新间隔 `refreshIntervalSec`）。 |

## 开发与校验

在插件目录内可运行以下命令完成结构校验、测试、静态检查与元信息审查：

```sh
orca plugin validate .
orca plugin test .
orca plugin check .
orca plugin inspect .
```

## License

[MIT](./LICENSE) © 2026 [Backtthefuture](https://github.com/Backtthefuture)
