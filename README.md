# dsh-unreal-engine

让 DeepSeek Harness 直接驱动一个**正在运行的 Unreal Engine 5.9 编辑器**：列出编辑器暴露的工具，并调用它们去读日志、检查 Actor 与资产、操作蓝图等。

本插件是纯客户端。它不修改、不重编译引擎，也不包含 C++ 插件或 Python 代码——UE 5.9 自带的 MCP 服务器本来就跑在编辑器进程里、对外提供 HTTP 端点，插件只负责把 DSH 的工具调用翻译成对该端点的请求。

> **依赖实验性功能。** 本插件依赖 UE 5.9 的 `ModelContextProtocol`（实验性插件）栈。引擎小版本之间，元工具名称、工具集清单、工具 schema 都可能变化——5.8 → 5.9 就删掉了 `describe_toolset`，本插件只保证 **5.9**。
>
> 验证环境：Unreal Engine 5.9.0（CL 61469031），DeepSeek Harness 0.2.1-rc.3（Cordis 4.0.5）。适配的插件契约与协议版本见 [§2](#2-适配的-deepseek-harness-版本与插件契约)。

---

## 1. 工作原理

```
DSH Agent ──► ue_* 工具 ──► HTTP（JSON-RPC 2.0）──► UE 编辑器进程内的 MCP 服务器
                          单跳直连，不引入 stdio 子进程或额外的转发层
```

编辑器里的工具集（`EditorToolset` 等的实现）都在编辑器进程内执行，DSH 侧只负责 HTTP 往返。连上之后，插件从 `initialize` 的 `_meta` 里读出引擎版本、进程号、工程路径，所以“连的是哪个编辑器、哪个工程”是编辑器自己说的，不是插件猜的。

---

## 2. 适配的 DeepSeek Harness 版本与插件契约

本插件按 **DeepSeek Harness 0.2.1-rc.3**（Desktop 宿主 `@deepseek-ai/dsh-desktop`，同版本）的插件契约编写，运行在 **Cordis 4.0.5** 插件运行时之上。宿主走 nightly 通道、升级较快，所以下面把实际依赖的每一项契约列清楚；这些契约若变动，插件需要跟进。

| 契约 | 本插件使用的形态 |
| --- | --- |
| 模块入口 | `export function apply(ctx, config)`，可另带 `export const name` / `export const inject` |
| 服务依赖 | `inject = ['tools']`（必需）；`ctx.get('workingDirectory')`（可选，用于取会话工作目录作为发现起点） |
| 工具注册 | `ctx.tools.register(ToolDefinition)`，返回该工具的卸载函数 |
| 工具定义字段 | `name` / `description` / `parameters` / `output.schema` / `output.render` / `execute`，可选 `isConcurrencySafe`、`presentCall`、`output.presentationMeta` |
| 生命周期 | `ctx.effect(() => disposer)`；工具注册与 `AbortController` 都放在 effect 内，卸载时清理注册、中止在途请求并 `DELETE` 掉编辑器侧的会话 |
| 参数与输出 schema | DSH 只接受受支持的 JSON Schema 子集：单个 `type`、`oneOf`、`properties`、`required`、布尔 `additionalProperties`、`items`、`enum`、`const`，外加 `description` / `title` / `default` / `examples` 注解；输出必须是 object 根 |
| Bundle 契约 | `package.json` 的 `dsh.bundle.patch` 指向 `cordis.patch.yml`，后者以 `- insert:` 声明一行 `id` / `name` / `config` |

两点需要知道：

- 插件**没有声明宿主包的 `dependencies` / `peerDependencies`**。profile 安装是链接本地目录，声明依赖会让 pnpm 去包仓库解析宿主包，反而多出一个失败面；代价是宿主契约若变动，包管理器不会提示，只能靠上面的版本对照。
- 构建需要 **Node ≥ 22.13**（用内建类型擦除，不需要 `node_modules`）；运行期只需要 ESM 与全局 `fetch`，由 DSH 自带的 Node 提供。

UE 侧使用的协议是 **MCP `2025-11-25`**（JSON-RPC 2.0 over Streamable HTTP）：握手时与编辑器协商版本，之后每个请求携带 `Mcp-Session-Id` 与 `Mcp-Protocol-Version`。5.9 新增了 `2026-07-28`，但它只用于请求元数据、不能用于 `initialize`，本插件不做切换。

## 3. 前置条件（UE 侧）

| 要求 | 说明 |
| --- | --- |
| Unreal Engine **5.9.x** 编辑器 | MCP 服务器与工具集自 5.8 起提供，本插件只面向 5.9 |
| `ModelContextProtocol` 插件 | 提供编辑器内的 MCP 服务器与 HTTP 路由（`/mcp`）。5.9 里 `EnabledByDefault: true` |
| `AllToolsets` 插件 | 一次拉起全部官方工具集（含 `EditorToolset`、`MCPClientToolset`）。同样默认开启 |
| `ToolsetRegistry` 插件 | 所有工具集背后的注册表，自身默认关闭，由 `ModelContextProtocol` 的依赖列表拉起（它再依赖 `PythonScriptPlugin`） |

也就是说：**5.9 不需要在 `.uproject` 里写任何 MCP 相关条目**，插件与服务器默认就绪。反过来，如果某个工程显式写了 `"Enabled": false`，`ue_status` 会在 `suggestions` 里点出来。

### 启动 MCP 服务器

5.9 的引擎默认配置里已经有 `bAutoStartServer=True`，所以**编辑器一启动，8000 端口上的 `/mcp` 就在监听**，不需要命令行参数。要改端口或路径，改 ini：

```ini
[/Script/ModelContextProtocol.ModelContextProtocolSettings]
bAutoStartServer=True
ServerPortNumber=8000
ServerUrlPath=/mcp
```

三处 ini 的优先级与 UE 其他设置一致，插件都会读：工程 `Saved/Config/<平台>Editor/EditorPerProjectUserSettings.ini` → 用户 `%LOCALAPPDATA%\UnrealEngine\<版本>\Saved\Config\...` → 引擎 `Engine/Config/BaseEditorPerProjectUserSettings.ini`。

> 5.8 的设置节名是 `[/Script/ModelContextProtocolEngine.ModelContextProtocolSettings]`。5.9 改成了上面的名字，旧名由 `ConfigRedirects.ini` 重定向；插件两个都认，但 `ue_status.mcpConfig.section` 会如实写出实际命中的节名。

端口与路径无需在本插件里硬编码：插件会自动发现（见 §5），`endpoint` 配置可以把它钉死。

---

## 4. 安装

1) 克隆仓库到任意目录（下文记作 `<插件目录>`）：

```bash
git clone https://github.com/ColdSword-Maker/dsh-unreal-engine.git
```

2) 装进 DSH profile。在 DSH 会话里：

```
plugin_manager action=install_bundle target="<插件目录的绝对路径>"
```

或在本机终端（`dsh` 已在 PATH 上）：

```
dsh plugin --profile <profile> add "<插件目录的绝对路径>"
```

注意：

- `target` 必须是**绝对路径**。
- DSH 的 profile 安装依赖 pnpm，缺失时会直接报错——这是 DSH 的要求，不是本插件的要求。
- 本插件**没有任何运行时依赖**，安装过程不需要访问包仓库。
- 安装会把 profile 链接到 `<插件目录>`，**之后不要移动或删除该目录**，否则插件会失效。
- 首次安装通常当前会话即可生效；若没看到 `ue_*` 工具，重启 DSH。更新本插件后同样需要重启才能加载新的代码。

---

## 5. 配置

全部配置项都是可选的，写在 profile 的 `cordis.patch.yml` 里，定位到 `ue5` 这一行：

```yaml
- id: ue5
  name: "@local/dsh-unreal-engine"
  config:
    endpoint: http://127.0.0.1:8000/mcp
```

| 配置项 | 默认值 | 含义 |
| --- | --- | --- |
| `endpoint` | — | 完整 URL，例如 `http://127.0.0.1:8000/mcp`。**设置后只探测这一个地址**，不再自动发现 |
| `host` | `127.0.0.1` | 自动发现时使用的主机名 |
| `port` | — | 显式端口，优先于自动发现的端口 |
| `path` | `/mcp` | URL 路径 |
| `projectPaths` | `[]` | 要检查的工程目录或 `.uproject` 文件；为空时扫描工作目录、其父目录与「文档」目录（深度 3） |
| `ports` | `[]` | 额外探测的端口 |
| `requestTimeoutMs` | `30000` | 单次请求超时；`ue_call` 的 `timeout_ms` 可按次覆盖 |
| `maxResultChars` | `8000` | `ue_call` 等原始文本的返回上限（清单与 schema 走分页，不受此限） |
| `mirrorTools` | `true` | `ue_list_tools` 之后把非元工具镜像为 `ue_tool_<名称>` |
| `mirrorLimit` | `32` | 镜像数量上限 |

也可以用环境变量覆盖端点：`DSH_UE5_ENDPOINT` 或 `UE5_MCP_ENDPOINT`。

### 端口是怎么找到的

端口不是固定契约，插件按以下顺序依次探测，第一个能完成 MCP 握手的即为目标：

1. 配置里的 `endpoint`（设置后就是唯一目标）或 `port`
2. 环境变量
3. 工程日志 `Saved/Logs/*.log` 中的 `Starting MCP server on port N at URL path '/mcp'`（唯一能反映**当前运行**编辑器实际端口与路径的来源）
4. 工程 ini
5. 引擎用户目录下的 ini
6. 引擎默认端口 8000

---

## 6. 工具

| 工具 | 用途 |
| --- | --- |
| `ue_status` | 有没有连上、连的是哪个端点、哪个引擎实例与工程。含引擎版本、CL、`instanceId` / `processId`、工具集总数与命名空间分布；`refresh: true` 用于编辑器重启后强制重新发现 |
| `ue_list_tools` | 端点的 `tools/list`。开启工具搜索时（5.9 默认）只有四个元工具；`include_schemas: true` 才回传参数 schema |
| `ue_list_toolsets` | 工具集清单（5.9 本机 120 个）。支持 `filter` 过滤、`offset`/`limit` 分页，并按命名空间给出计数 |
| `ue_describe_toolsets` | 1-20 个工具集的工具列表，带 `accessMode`（`read` / `write`）。默认每页 20 个 |
| `ue_describe_tools` | 1-10 个工具的**完整**输入/输出 schema，不截断 |
| `ue_call` | 兜底调用。只给 `tool_name` 调顶层工具；加 `toolset_name` 走 `call_tool` 分发到工具集；`timeout_ms` 按次调超时 |

典型顺序：`ue_status` → `ue_list_toolsets`（`filter`）→ `ue_describe_toolsets` → `ue_describe_tools` → `ue_call`。

例（5.9 的日志工具集叫 `Engine.LogSubsystem`，不再是 5.8 的 `EditorToolset.LogsToolset`）：

```json
{ "toolset_name": "Engine.LogSubsystem", "tool_name": "GetLogEntries",
  "arguments": { "logCategory": "LogModelContextProtocol", "maxEntries": 20 } }
```

### 为什么要分这六个

UE 5.9 默认 `bEnableToolSearch = true`，此时引擎只注册 `list_toolsets`、`describe_toolsets`、`describe_tools`、`call_tool` 四个元工具，不会把任何工具集工具注册成原生 MCP 工具。而它的工具集目录相当大：本机 120 个工具集横跨 65 个命名空间，`list_toolsets` 原文 45 KB，单个工具集最多近百个工具。

所以主界面按“发现 → 描述 → 调用”拆开，且每一层都有上下文预算：

| 工具 | 默认返回 | 上限 |
| --- | --- | --- |
| `ue_list_toolsets` | 30 个工具集，描述截断到 160 字符 | `limit` ≤ 120 |
| `ue_describe_toolsets` | 20 个工具名，描述截断到 300 字符 | `limit` ≤ 100 |
| `ue_describe_tools` | 完整 schema | 每次 ≤ 10 个工具 |
| `ue_call` | 原始文本 | `maxResultChars`（默认 8000） |

`ue_describe_toolsets` 的“未找到”错误尤其需要收敛：引擎会把**全部**工具集名列进消息（本机 4.8 KB），插件在 `Available toolsets:` 处截断，只保留问题本身和可用工具集数量。

只有确实返回了非元工具时（关闭工具搜索），才会额外镜像 `ue_tool_*`（受 `mirrorTools` / `mirrorLimit` 控制）。

### 读懂 `ue_status`

`project` 是**被验证过的归属**：优先用编辑器自报的 `_meta.projectFile` 匹配工程（分隔符统一、大小写不敏感），匹配不到再退回端口匹配，最后才去读 `projectFile` 指向的工程。连不上时退回“被发现的第一个工程”，并在 `notes` 里说明依据。

`project` 下的三个字段只是**对 `.uproject` 的陈述**，不是对插件状态的推断：

| 字段 | 含义 | 是否需要处理 |
| --- | --- | --- |
| `declared` | 文件里写了 `"Enabled": true` | — |
| `explicitlyDisabled` | 文件里写了 `"Enabled": false`，**唯一能证明被关掉的状态** | 是：改为 true 并重启编辑器 |
| `notDeclared` | 文件里没写。**不等于被禁用** | 否 |

`notDeclared` 之所以不代表禁用：UE 的 `FProjectManager` 会先取插件描述符的默认值，只有 `.uproject` 显式写了条目才覆盖，而 5.9 的 `ModelContextProtocol` 与 `AllToolsets` 默认就是开的。

判断“编辑器工具到底能不能用”，看 `live.hasEditorToolset` 与 `live.toolsetCount`（实测值），不要看 `.uproject`。

`suggestions` 只写可执行的事实，共四类：`.uproject` 显式禁用某插件、ini 里显式 `bAutoStartServer=False`、连上了但工具集为 0、连上了但没有 `EditorToolset.*`（同时列出实际命名空间）。**不会**因为 `.uproject` 没提到某个插件就建议启用它。

`mcpConfig` 会说明配置来自哪一层：`source`（`project-ini` / `user-ini` / `engine-default`）、实际命中的 `section`，以及 `autoStart` 的有效值与 `autoStartSource`——工程没写时取引擎默认（5.9 是 `true`），拿不到就保持 `undefined`，不猜。

---

## 7. 错误处理

失败会被分类，而不是笼统地报“调用失败”：

| 错误码 | 含义 | 处理方式 |
| --- | --- | --- |
| `editor_not_running` | 所有候选端点都没完成握手 | 启动工程编辑器；查看 `ue_status.suggestions` |
| `ue_timeout` | 端口有人监听，但请求超时 | 编辑器忙；重试，或用 `ue_call.timeout_ms` / `requestTimeoutMs` 加预算 |
| `editor_blocked` | 编辑器正在跑慢任务或弹了模态框，**调用未执行** | 等它结束（模态框需人工关掉）后重试；`reason` 为 `slowTaskInProgress` 或 `modalDialogOpen` |
| `ue_rpc_error` | 编辑器返回 JSON-RPC 错误（如 `Unknown tool: foo`） | 消息即编辑器原文 |
| `session_expired` | 编辑器不认识当前会话（通常是编辑器重启过，端口没变） | 自动重新握手并重放一次，无需干预 |
| `ue_http_error` | 非 2xx 且无 JSON-RPC 响应（如 Origin 被拒） | 看 `problem.detail`，内含引擎原文 |
| `endpoint_stale` | 端口还在监听但 MCP 路由已被解绑 | 自动重新发现并重试一次 |
| `endpoint_unreachable` | 连上了 TCP 但请求失败 | 看 `detail` |
| `bad_config` | `endpoint` 不是合法 URL | 修正配置 |

工具级失败（`isError: true`）不算插件错误：`ue_call` 会返回 `ok: true, isError: true, text: <编辑器原文>`，例如工具集的 Python 报错栈会原样透出。如果编辑器明确说“没跑”（`Not run: the Unreal Editor is …`），`ue_call` 还会置 `blocked: true` 与 `blockReason`，表示**没有副作用、可以直接重试**。

图片/音频等非文本内容块只报告类型、MIME 与字节数（`contentBlocks`），**不会内联 base64**。

---

## 8. 自检

克隆后可用仓库自带的脚本，对着**当前正在运行**的编辑器跑一遍：

```bash
node scripts/verify-ue.mjs --endpoint http://127.0.0.1:8000/mcp
```

它跑的是插件真实的代码路径（`dist/` 的发现、传输与六个工具定义），共 13 项检查：握手拿会话、`tools/list` 恰好四个元工具、工具集清单解析（名称合规、描述连续、≥100 个）、单工具集的工具数与读写注解、单个工具的完整 schema 与默认值、缺失工具集的错误收敛、一次真实的只读编辑器调用、未知工具的报错原文、`ue_status` 的引擎身份字段、以及默认清单的上下文字符数。

退出码：`0` 全通过、`1` 有检查失败、`2` 连不上编辑器（`editor_not_running`）。失败时会打印编辑器自己的原文，不会被包装。

一次真实的端到端往返记录（含工具输出与踩到的坑）见 [docs/verification.md](docs/verification.md)。

---

## 9. 已知限制

- **仅支持 UE 5.9**。5.8 的元工具集合不同（没有 `describe_tools` / `describe_toolsets`，且 `describe_toolset` 在 5.9 已不存在），本插件不保留 5.8 兼容路径。
- **工具搜索模式会隐藏工具**。`tools/list` 只返回四个元工具是 5.9 的正常行为，不是装坏了；请用 `ue_list_toolsets` + `ue_call`。
- **同一时刻只对接一个编辑器**。第一个可达的候选胜出；同时开两个编辑器时请用 `endpoint` 钉住一个（钉住后只探测它）。连上后可用 `instanceId` / `processId` 区分实例。
- **只支持本机**。引擎会拒绝非本机 `Origin`，本插件也只面向 `127.0.0.1` / `localhost`，不支持远程编辑。
- **发现依赖文件**。5.9 的 MCP 栈没有 beacon 文件，插件读的是工程 ini 与编辑器日志；工程不在默认搜索范围内、又没监听默认端口时，需要配 `projectPaths` 或 `endpoint`。
- **不会自动启动编辑器**。是否启动、何时启动由你决定。
- **未覆盖的资源与通知**。5.9 还提供 `resources/list`（本机只有 `unreal://editor/selection/actors`）、`resources/read` 与 `tasks/*`，本插件本轮不暴露；`progressToken` / SSE 进度流也未实现，请求一律走单次 JSON 响应。
- **协议固定 `2025-11-25`**。5.9 的 `2026-07-28` 只用于请求元数据，不用于 `initialize`，插件不做协商切换。
- **媒体不内联**。图片/音频块只给元信息；需要文件本身时，请在编辑器侧开启 `bDumpMediaToDisk`，文件会写到工程的 `Saved/ModelContextProtocol`。
- **镜像只是便利功能**。镜像工具要等一次成功的 `ue_list_tools` 后才出现；`ue_call` 始终是权威入口。

---

## 10. 仓库结构

```
package.json        # dsh.bundle 声明、构建与自检脚本，零运行时依赖
cordis.patch.yml    # 插入 ue5 这一行并给出带注释的配置
src/                # TypeScript 源码（index / ue-endpoint / mcp-client / tools）
dist/               # 已构建的 ESM 产物，随仓库提交，clone 后无需构建即可安装
scripts/build.mjs   # src → dist（Node 内建类型擦除），并强制零裸依赖
scripts/verify-ue.mjs
docs/verification.md
locale/             # 插件在 DSH 界面中的中英文名称与描述
icon.svg
```

`dist/` 是提交进仓库的：包入口就是 `dist/index.js`，这样克隆下来可以直接安装。若你改动了 `src/`，需要重新构建并让产物跟进：

```bash
pnpm build
```

---

## 许可

MIT。
