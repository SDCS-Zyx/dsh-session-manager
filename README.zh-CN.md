# dsh-session-manager

<p align="center">
  <a href="README.md"><img src="https://img.shields.io/badge/English-4C8DFF?style=for-the-badge" alt="English"></a>
  <img src="https://img.shields.io/badge/%E7%AE%80%E4%BD%93%E4%B8%AD%E6%96%87-FF6B6B?style=for-the-badge" alt="简体中文">
</p>

DeepSeek Harness（DSH）的非官方 [Cordis](https://github.com/cordiverse/cordis) 插件：一个只读的**实时会话管理面板**，显示当前 DSH 进程里每个存活 Session 的预设、权限、模型、思考链和最近动作。

与 DeepSeek 官方无关。

- 显示存活 Session（以及刚结束约 5 分钟内的 Session）：预设、权限、模型路由、token/上下文用量、父子/子智能体关系、实时思考链和最近动作时间线。
- 只读：不写 Session、不追加事件、不改预设或权限；唯一的会话导航动作是点「打开会话」，走 DSH 自己的 workspace 接口打开已有 Session。
- 三条只读 GET 路由挂在 DSH Connection 的认证 `/api` 桥上，只有本机 owner 窗口能访问。
- 可选服务缺失不会拖垮启动；没有 `permissionPresets` 服务时，权限档由沙箱和审批策略推导，并在卡片上标注「推导」。
- 没有第三方运行依赖，不访问外网。

![会话管理面板](screenshot.png)

截图里是演示用的假数据；面板界面目前只有中文。

## 界面

- 侧栏入口「会话管理」，和「插件」「自动化任务」并排。
- 顶部统计：活跃会话 / 运行中 / 空闲 / 子会话。
- 左侧列表：每个存活（或刚结束）的 Session 一行，显示标题、预设、权限档、工作区路径、状态和思考摘要；支持搜索和「全部 / 运行中 / 空闲 / 子会话 / 刚结束」筛选。
- 右侧详情：
  - **当前思考链**：运行中显示实时 reasoning 流，空闲时显示最近的思考块。
  - **预设**：从 `agentPresets` 读取 id、名称、描述，可展开查看预设全文。
  - **权限**：权限档、实际沙箱模式、审批策略、工作根和额外可写根。
  - **模型**：provider / model / reasoningEffort、回合 / 步、token 用量和上下文压力。
  - **关系**：主会话 / Subagent、父会话、正在运行的子会话。
  - **最近动作**：turn / step / tool / reply / message 时间线。

## 数据来源

宿主半边（`index.js`）在 Connection 桥上注册三条只读 GET 路由：

| 路由 | 内容 |
| --- | --- |
| `GET /api/session-manager/sessions` | 存活 Session 和精简预览，以及刚结束的 Session |
| `GET /api/session-manager/session?id=…` | 单个 Session 的完整思考链和时间线 |
| `GET /api/session-manager/preset?name=…` | 一个 Agent preset 的声明文档（只读） |

宿主读取下面这些 DSH 服务和事件；每一项都按可选处理，缺失时返回空值或推导值：

- `agents.list()`：存活 Agent 列表。
- `agentPresets.presetForSession()` / `list()` / `readDocument()`：预设。
- `permissionPresets.current()` / `optionOf()` / `resolve()`：权限档。
- `sandboxPolicy.resolve({ session })`：实际沙箱模式、工作根、额外可写根。
- `sessionProjections.checkpoint()`：标题、模型选择、token 用量、上下文压力、子智能体身份、列表元数据。
- `agent/assistant-stream`：运行中的 reasoning / text / tool-call 增量。
- `session/event`：已提交的 turn / step / tool / reply 事件，用来还原时间线和最近思考。
- `agent/status`、`agent/created`、`agent/disposed`：运行状态和存活列表。

为了不让轮询变大，宿主只保留最近的思考块和动作，并对文本设上限（单段思考约 24k 字符、历史最多 10 段、时间线最多 60 条、列表预览 240 字符）。列表只返回思考摘要，完整内容在详情路由里。

## 只读保证

- 不调用任何写 Session 的 API，不追加事件，不改预设或权限。
- 面板不会在后台新建、恢复或关闭 Session：宿主只读 `ctx.agents.list()` 和投影/事件；唯一会打开 Session 的入口是详情页的「打开会话」按钮，它调用 DSH 自己的 `uiWorkspace.openSession(id)`。
- 路由只挂在本机 Connection 桥上；非 owner Peer 由 DSH 返回 403，和其它本地插件路由同一套鉴权。

## 环境要求

| 部分 | 必须 | 说明 |
| --- | --- | --- |
| DSH | 必须 | 0.2.x，需要有 Connection `/api` 桥和 UI layout/sidebar 插槽；在 DSH 0.2.2-rc.1 上测试 |
| Node.js | 必须 | 22 或更新；宿主半边在 DSH 里运行 |
| 运行依赖 | 不需要 | 没有第三方依赖 |

## 安装

### 1. 获取代码

```sh
git clone https://github.com/SDCS-Zyx/dsh-session-manager.git
```

放磁盘任意位置都行。**不要**把它拷进 DSH 应用目录：这是用户层的 profile bundle。

### 2. 在 profile 里登记 bundle

改 profile 的 package.json，例如 `~/.dsh/profiles/desktop/package.json`
（Windows 上是 `%USERPROFILE%\.dsh\profiles\desktop\package.json`）：

```json
{
  "dsh": {
    "profile": {
      "bundles": [
        "@deepseek-ai/dsh-base",
        "@deepseek-ai/dsh-web-app",
        "dsh-session-manager"
      ]
    }
  },
  "dependencies": {
    "dsh-session-manager": "link:/absolute/path/to/dsh-session-manager"
  }
}
```

保留原有的 bundles，把上面两处加进去。bundle patch 会自动插入 `session-manager` 配置行；想手动加 patch 行就照 `cordis.patch.example.yml` 抄。

### 3. 重启 DSH

侧栏会出现「会话管理」。如果一直不出现，说明 bundle 没挂上：检查 `dependencies`、`dsh.profile.bundles` 和 patch 里的包名是不是同一个字符串，然后再重启一次 DSH。

## 权限推导

如果这个部署没有挂 `permissionPresets` 服务——例如 shell 执行器没有沙箱、导致 permission-presets 插件拒绝注册——面板会按 `sandboxPolicy.resolve()` 加审批策略推导权限档（`read-only`、`workspace-write`、`danger-full-access` 或 `custom`），并在卡片上标注这是推导值。正常的 DSH 执行器配置下会显示真实的权限档。

## 隐私与安全

面板会显示本机敏感内容：Session 标题、工作区路径、思考链、用户消息预览、模型回答、工具名和工具参数。插件不发起任何外网请求，只在 DSH 认证的 Connection 桥上响应 GET 请求；请把它当作仅本机 owner 使用的面板。

## 已知限制

- 只列**存活 Session**（加刚结束约 5 分钟内的）。归档/历史 Session 仍在 DSH 自带的会话列表里看。
- 在 GUI 里打开过的 Session 没有空闲超时：会一直留在进程的 Agent 注册表里，直到 DSH 重启，面板也就一直显示；「刚结束」只对真正 disposed 的 Session 生效。
- 跑在其它 DSH 进程里的会话（某些网关/无头车道）不会出现在面板里。在本进程里运行的短生命周期会话，活着时显示，结束后再保留约 5 分钟。
- 只有模型返回 reasoning 块时才有思考链；DSH 重启后，空闲 Session 的最近思考来自日志尾部最近约 500 条事件，不会重建完整历史。
- 文本字段有上限以控制轮询体积；过长的思考会被截断并标注。
- 面板界面目前只有中文。
- 插件依赖 DSH 内部的 Session 服务和事件（包括 `agent/assistant-stream`、`session/event` 和 `sessionProjections`），DSH 后续版本改动这些结构时可能需要跟着更新。

## 开发与测试

```sh
npm test                  # node test-host.mjs
node test-host.mjs        # 宿主路由、事件折叠、权限推导、结束会话保留
node --check index.js     # 语法检查
node --check client.js    # 语法检查
```

测试脚本是纯 Node、无依赖。CI 会在 Node 22 和 24 上运行。

## 相关链接

| 部分 | 链接 |
| --- | --- |
| DSH / Cordis | [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) · [Cordis](https://github.com/cordiverse/cordis) |

## 许可证

MIT。
