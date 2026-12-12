# Bot 指挥台（Bot Command Center）

**Bot 指挥台**（`bot-command-center`）是一款面向 Orca 的右侧边栏多节点 Bot 管理插件。它将本机与配对远端节点的全部 Bot 聚合到统一面板中，提供真实群组管理与一键进群聊、实时状态总览、真实头像渲染、宫格/列表视图切换以及历史会话直达能力，帮助你在一个侧边栏中高效掌控所有 Bot 的工作状态。

## 核心功能

- **真实 Bot 群组管理与一键进群聊**：自动只读识别 Orca 桌面端现有 Bot 群组、成员关系与最新群聊摘要；群组标题栏支持「左侧独立折叠按钮 + 主体区域点击直达群聊（`进群聊 ↗`）」，即便折叠成员列表也能一键进入群聊。同时支持在「群组管理」中创建、编辑和分配自定义群组，未分组 Bot 自动归入「独立 Bot」分区。
- **本机与远端多节点状态实时总览**：聚合本机与配对远端节点的全部 Bot，实时展示 `waiting`（等你处理）、`working`（工作中）、`idle`（空闲）、`paused`（已暂停）等状态；订阅 `agent.status.changed` 与 `workspace.changed` 事件自动刷新面板，并在底部状态栏同步展示状态摘要。
- **真实头像渲染**：自动读取本机 Bot 的 `avatar` / `avatarColor` 配置、自定义头像文件及 Orca 内置 mascot 资产，在面板中还原真实头像；对于远端或未配置本地头像的 Bot 自动优雅回退为图标占位。
- **宫格 / 列表视图切换与历史会话直达**：支持 2–3 列自适应宫格视图与紧凑列表视图一键切换，自动记忆视图模式与分组折叠状态；单击 Bot 卡片或列表项可直达 Home Chat，点击会话数角标可展开历史会话列表并一键跳转任意历史会话。

## 安装方式

### 方式一：通过 Orca CLI 安装（推荐）

```sh
orca plugin install Backtthefuture/orca-bot-center
```

### 方式二：通过 Orca 桌面端安装

1. 打开 Orca，进入 **Settings -> Plugins**。
2. 选择从 GitHub 仓库安装，输入 `Backtthefuture/orca-bot-center`（或完整仓库地址 `https://github.com/Backtthefuture/orca-bot-center`）。
3. 确认插件权限并启用后，即可在右侧边栏打开 **Bot 指挥台**。

## 权限说明

本插件仅声明完成核心功能所需的最小权限集合：

| 权限 | 用途说明 |
| :--- | :--- |
| `workspace:read` | 读取当前工作区与多节点 Bot 运行上下文（包含本机与配对远端节点信息、Bot 列表、头像资产与群组元数据）。 |
| `workspace:write` | 响应用户在面板中的交互操作（如打开指定 Bot 的 Home Chat、群聊会话或历史会话，以及切换右侧边栏）。 |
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
