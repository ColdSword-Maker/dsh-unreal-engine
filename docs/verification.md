# Verification — real UE round trips through DSH

This document records real end-to-end passes: a **DeepSeek Harness agent** calling **`ue_*` tools**,
which issue **JSON-RPC over HTTP** to a **UE editor process**, and the editor's own toolset code
producing the answer. Nothing below is simulated; the outputs are the tool results as the agent
received them.

Two rounds are recorded:

- **§1-§10 — UE 5.8.4, plugin 0.1.x.** The original build-out. Kept verbatim as history: it is what
  the 5.8 engine did, and several defects fixed there are referenced from the code.
- **§11 — UE 5.9.0, plugin 0.2.0.** The 5.9 upgrade: new meta-tools, a 120-toolset catalogue, the
  instance block in `initialize._meta`, and the session/blocked-call semantics that changed.

The 5.8 transcripts below use tool names that no longer exist in 0.2.0 (`ue_describe_toolset`,
`EditorToolset.LogsToolset`, the `category` argument). They are history, not current behaviour —
§11 is the current shape.

- Date: 2026-10-25 (Asia/Shanghai)
- DSH: Desktop build, profile `desktop` (`C:\Users\Dojho\.dsh\profiles\desktop`)
- Plugin: `@local/dsh-unreal-engine` 0.1.x, installed with `plugin_manager install_bundle`
  (`application: applied`, tools live in the same session). The plugin directory and package were
  named `dsh-plugin-ue5` / `@local/dsh-plugin-ue5` while the runs in §1-§10 were recorded; they were
  renamed afterwards to `dsh-unreal-engine` / `@local/dsh-unreal-engine`. The row id (`ue5`), tool
  names (`ue_*`), and behaviour are unchanged by the rename.
- Engine: Unreal Engine **5.8.4** (`++UE5+Release-5.8`, CL 58902052) at `D:\Unreal Engine\UE_5.8`
- Editor process: `UnrealEditor.exe "D:\Vibe Coding\ue-fixture\UE5BridgeFixture.uproject"`
- Probe tool: DSH's own `ue_status` / `ue_list_tools` / `ue_list_toolsets` / `ue_describe_toolset` /
  `ue_call`

## 0. UE-side setup used

`ue-fixture\UE5BridgeFixture.uproject` — a Blueprint-only fixture project (no C++ module, no engine
change):

```json
"Plugins": [
  { "Name": "ModelContextProtocol", "Enabled": true },
  { "Name": "ToolsetRegistry",      "Enabled": true },
  { "Name": "MCPClientToolset",     "Enabled": true },
  { "Name": "PythonScriptPlugin",   "Enabled": true },
  { "Name": "EditorToolset",        "Enabled": true }
]
```

`ue-fixture\Saved\Config\WindowsEditor\EditorPerProjectUserSettings.ini`:

```ini
[/Script/ModelContextProtocolEngine.ModelContextProtocolSettings]
ServerUrlPath=/mcp
ServerPortNumber=8765
bAutoStartServer=True
```

The editor was started with no MCP command-line flags at all, so the server had to come up from that
ini — which is what makes the port non-default (8765, not the engine default 8000).

## 1. `ue_status` — discovery + handshake

```json
{
  "connected": true,
  "pluginVersion": "0.1.3",
  "endpoint": "http://127.0.0.1:8765/mcp",
  "port": 8765,
  "path": "/mcp",
  "source": "editor-log",
  "protocolVersion": "2025-11-25",
  "sessionId": "29def5fe48c358d3c58c6193b9150646",
  "toolCount": 3,
  "tools": ["list_toolsets", "describe_toolset", "call_tool"],
  "project": {
    "uprojectPath": "D:\\Vibe Coding\\ue-fixture\\UE5BridgeFixture.uproject",
    "projectDir": "D:\\Vibe Coding\\ue-fixture",
    "missingRequired": [],
    "missingRecommended": []
  },
  "mcpConfig": {
    "file": "D:\\Vibe Coding\\ue-fixture\\Saved\\Config\\WindowsEditor\\EditorPerProjectUserSettings.ini",
    "autoStart": true, "port": 8765, "urlPath": "/mcp"
  },
  "editorLog": {
    "file": "D:\\Vibe Coding\\ue-fixture\\Saved\\Logs\\UE5BridgeFixture.log",
    "port": 8765,
    "mcpPortLine": "Starting MCP server on port 8765",
    "pluginMounted": true
  },
  "attempts": [{ "url": "http://127.0.0.1:8765/mcp", "source": "editor-log", "ok": true }],
  "notes": [],
  "suggestions": []
}
```

`source: "editor-log"` is the important field: the endpoint was recovered from the editor's own log
line (`Starting MCP server on port 8765`), not from a hardcoded port, and the first probe returned
`ok: true`.

> Field note: this transcript is from plugin 0.1.3. `project.missingRequired` /
> `project.missingRecommended` were replaced in 0.1.4/0.1.5 by `declared` / `explicitlyDisabled` /
> `notDeclared`, and `live` was added — see §10, which is the current shape.

## 2. `ue_list_tools` — what the endpoint advertises

```
editor advertises 3 tool(s)
toolSearchMode: true
tools: list_toolsets, describe_toolset, call_tool
note: Only the tool-search meta-tools are advertised. Use ue_list_toolsets / ue_describe_toolset /
      ue_call, or set bEnableToolSearch=False in the engine project settings to advertise every
      toolset tool.
```

This matches the engine source: `bEnableToolSearch` defaults to `true`, and
`FToolsetRegistryToolAdapterManager::RegisterTools` then registers exactly three meta-tools.

## 3. `ue_list_toolsets` — 19 toolsets from EditorToolset

```
UE toolsets (19):
- ToolsetRegistry.AgentSkillToolset
- EditorToolset.EditorAppToolset: 用于查询和修改虚幻编辑器状态的工具：控制台变量、资产成像、Actor和资产选择、视口摄像机、内容浏览器导航和PIE会话控制。
- EditorToolset.LogsToolset: 提供用于读取虚幻引擎输出日志和控制日志类别详细程度的工具。
- editor_toolset.toolsets.actor.ActorTools
- editor_toolset.toolsets.asset.AssetTools
- editor_toolset.toolsets.blueprint.BlueprintTools
- editor_toolset.toolsets.scene.SceneTools
- editor_toolset.toolsets.programmatic.ProgrammaticToolset
… (19 total, all from EditorToolset except AgentSkillToolset)
```

## 4. `ue_describe_toolset` — the schema `ue_call` needs

`EditorToolset.LogsToolset` (abridged from the returned JSON):

```json
{
  "name": "EditorToolset.LogsToolset",
  "version": "1.0",
  "tools": [
    { "name": "EditorToolset.LogsToolset.GetLogEntries",
      "inputSchema": { "type": "object", "properties": {
        "category":   { "type": "string", "description": "…", "default": "LogsToolset" },
        "pattern":    { "type": "string" },
        "maxEntries": { "type": "integer", "default": 1000 } },
        "required": ["pattern"] } },
    { "name": "EditorToolset.LogsToolset.GetLogCategories", … },
    { "name": "EditorToolset.LogsToolset.GetVerbosity", … },
    { "name": "EditorToolset.LogsToolset.SetVerbosity", … }
  ]
}
```

Two engine quirks worth knowing (both handled, see §7):

- tool names are **fully qualified**; `call_tool` wants the bare trailing name;
- the generated `category` schema carries the bogus default `"LogsToolset"`, so omitting it makes
  the call fail with `Log category 'LogsToolset' not found.` — pass `category: ""` for all categories.

## 5. `ue_call` — a real, read-only editor operation

Request:

```json
{ "toolset_name": "EditorToolset.LogsToolset", "tool_name": "GetLogEntries",
  "arguments": { "category": "LogModelContextProtocol", "pattern": "MCP server", "maxEntries": 3 } }
```

Result (the editor's own text, unchanged):

```
GetLogEntries succeeded
{"returnValue":["[2026.10.25-02.52.30:676][  0]LogModelContextProtocol: Starting MCP server on port 8765 (override with -ModelContextProtocolPort=N)."]}
```

That single JSON line proves the whole chain: DSH tool → HTTP → in-editor MCP router →
`ToolsetRegistry` → `ULogsToolset::GetLogEntries` → back through the bridge with no rewriting.

## 6. Error passthrough — the editor's failure text is preserved

Request: `ue_call` with `toolset_name: EditorToolset.LogsToolset`, `tool_name: NoSuchTool`.

```
NoSuchTool returned an editor error
Unknown tool NoSuchTool
```

`Unknown tool NoSuchTool` is the engine's own message (`MakeErrorResult`), returned with
`isError: true` and not wrapped in bridge-specific wording. A Python traceback from a Python toolset
travels the same way.

## 7. Repeatable acceptance script

```
> pnpm verify:ue -- --project "D:\Vibe Coding\ue-fixture"

== discovery ==
  candidate http://127.0.0.1:8765/mcp  [editor-log] …UE5BridgeFixture.log: "Starting MCP server on port 8765"
  candidate http://127.0.0.1:8000/mcp  [engine-default] UE 5.8 DefaultServerPort
  project   D:\Vibe Coding\ue-fixture\UE5BridgeFixture.uproject
            required missing: none
            recommended missing: none
            mcp ini: …\EditorPerProjectUserSettings.ini  autoStart=true port=8765
            log: …\UE5BridgeFixture.log  mcpPort=8765

== connected ==
  http://127.0.0.1:8765/mcp [editor-log] protocol=2025-11-25 session=e175183a46378937b0f55b8716abea28
  PASS  initialize handshake returned a session id
  PASS  tools/list is non-empty — 3 tool(s)
  PASS  list_toolsets reports at least one toolset — 19 toolset(s)
  PASS  describe_toolset(EditorToolset.LogsToolset) returned a tool schema
  PASS  editor tool GetLogEntries returned a result
  PASS  editor tool GetLogEntries did not fail

== summary ==
  6/6 checks passed        (exit code 0)
```

## 8. What broke during verification, and what changed because of it

Recorded because these are the failures a user will hit, not incidental noise.

1. **`Start-Process -ArgumentList` does not quote paths.** The first three editor launches received
   `D:\Vibe` as the project argument; UE logged `LogInit: Display: Running engine without a game`,
   ignored the `.uproject` plugin list, and never loaded `ModelContextProtocol`. Fix: quote the
   project path in the argument list. (A launcher-side mistake, not a plugin bug — but it produced
   exactly the "plugins enabled yet no endpoint" symptom `ue_status` is meant to diagnose.)
2. **Default project scan was empty.** `discoverEndpoints` passed the list of search roots to a
   function expecting one root, so the scan always returned nothing and only port 8000 was probed.
   Fixed, plus discovery now takes the calling Session's working directory
   (`ctx.get('workingDirectory')`) as its first search root.
3. **Stale log line picked the wrong port.** The regex took the *first* `Starting MCP server on
   port N` in the log; after the editor restarted its server the first line was obsolete. Now the
   **last** occurrence wins.
4. **Endpoint moved while connected.** Someone ran `ModelContextProtocol.StartServer` in the editor,
   which unbound the routes and rebound them on another port. Requests then hit
   `{"errorCode":"errors.com.epicgames.httpserver.route_handler_not_found"}` (HTTP 404 with the
   socket still open). The client now classifies that as `endpoint_stale`, and every tool retries
   once through a fresh discovery (`EditorBridge.call`).
5. **Unbounded tool output.** `GetLogCategories` returned ~26 KB (≈1500 categories) and flooded the
   turn. Results are now capped at 8000 characters with an explicit truncation marker, and
   `ue_call`’s renderer no longer prints the payload twice.
6. **Two editors at once.** A second editor (started outside the session) was listening on the
   engine default 8000 and served **only** `ToolsetRegistry.AgentSkillToolset` — a project with
   `ModelContextProtocol` enabled but no `EditorToolset`. The bridge happily connected to it and
   reported the truth: `toolCount 3`, one toolset, no editor tools. That is the documented
   "MCP enabled, EditorToolset missing" case, observed live rather than hypothesised. Pin
   `endpoint` when two editors run.

## 9. Verification limits

- **No Git repository and no GitHub release.** `git` and `gh` are not installed in this environment
  (searched `Program Files`, `Program Files (x86)`, `D:\`, scoop and choco), and the user chose to
  skip publishing for this run. README §9 lists the exact `git init` / `gh release create` commands,
  including the `<plugin>-v<X.Y.Z>` tag format.
- Only **one** editor binary was exercised (`UnrealEditor.exe`). `UnrealEditor-Cmd.exe` was tried
  first for sandbox friendliness and must **not** be used: with a project argument it enters
  "running engine without a game" and never loads the project's plugins.
- The GUI editor ran under the session sandbox with DDC redirected into the project
  (`UE-LocalDataCachePath`), so a few editor-internal writes outside the workspace were denied by
  policy rather than by the plugin.
- `tools/list` in tool-search mode returns only meta-tools; the 19-toolset inventory above is
  reached through `list_toolsets`, not through enumeration of native MCP tools.
- Live reload: replacing `dist/` requires `plugin_manager remove_bundle` + `install_bundle` (or a
  DSH restart) to load a new JavaScript generation; `ue_status.pluginVersion` is the marker used to
  confirm which generation is running.

## 10. Revision round — two read-layer defects (plugin 0.1.4 / 0.1.5)

Both defects the user reported live in the layer that *interprets a result*, not in discovery,
transport, session handling, or dispatch. The connection, write-path, and self-healing evidence in
§1-§8 is therefore unaffected by this round.

### 10.1 `ue_status` reported plugins as missing when they were not

**What it did.** `missingRequired` was computed as "not written in the `.uproject`", so any project
that relies on a plugin's default or on a dependency was told it was broken.

**Why that is wrong (engine source, not opinion).** `ProjectManager.cpp`, in *"Check whether the
setting for any default plugin has been changed"*:

```cpp
const bool bEnabledByDefault = Plugin->IsEnabledByDefault(bAllowEnginePluginsEnabledByDefault);
bool bEnabled = bEnabledByDefault;                       // absent from .uproject ⇒ descriptor default
bool* EnabledPtr = ConfiguredPlugins.Find(Plugin->GetName());
if (EnabledPtr != nullptr) { bEnabled = *EnabledPtr; }    // only a written entry overrides it
```

and `PluginDescriptor.h` defines `EPluginEnabledByDefault { Unspecified, Enabled, Disabled }`, which
`PluginDescriptor.cpp` only overwrites when the `.uplugin` actually contains the field. On top of
that, `ModelContextProtocol.uplugin` lists `ToolsetRegistry` in its own `Plugins` array, so that
plugin loads whether or not the project mentions it.

**What it does now.** The report only states what the file proves:

| field | meaning | actionable |
| --- | --- | --- |
| `declared` | written `"Enabled": true` | no |
| `explicitlyDisabled` | written `"Enabled": false` — the only provable "off" | yes |
| `notDeclared` | absent; enabled by descriptor default or dependency | no |

Plugin *behaviour* is now observed instead of inferred: `ue_status` asks the live endpoint for
`list_toolsets` and reports `live.toolsetCount` / `live.hasEditorToolset`. The "MCP on but no editor
tools" suggestion now fires only from that observation.

### 10.2 `ue_describe_toolset` cut schemas at 8 KB

**What it did.** It returned the raw `describe_toolset` text and truncated it at the global cap, so a
large toolset's later tools simply did not exist for the agent.

**What it does now.** The toolset JSON is parsed, and completeness no longer depends on a byte cap:

- default: every tool **name + description**, paged with `offset`/`limit` (default 20) and a
  `nextOffset` hint;
- `tool_name`: that one tool's **complete** `inputSchema`/`outputSchema`, never truncated;
- the raw-text path remains only as a fallback for an unparsable answer, and it says so.

Measured on the live editor:

```
> ue_describe_toolset { toolset_name: "EditorToolset.EditorAppToolset", limit: 8 }
EditorToolset.EditorAppToolset — 21 tool(s), showing 0-7
- …WorldPosToScreenCoords / StopPIE / StartPIE / SetContentBrowserPath / SetCameraTransform /
  SelectAssets / SelectActors / SearchCVars
Names only. Call again with tool_name to read one tool's complete input and output schema.
Next page: offset=8.

> ue_describe_toolset { toolset_name: "EditorToolset.EditorAppToolset", tool_name: "StartPIE" }
# full schema returned: 21-line description, nested PIESessionOptions with enums, required lists,
# ToolsetTransform {location, rotation, scale}, outputSchema — no truncation marker
```

### 10.3 Two further defects found while re-verifying (same layer)

1. **Wrong project attributed to a connected endpoint.** With the fixture editor stopped, discovery
   connected to a *second* editor on the engine default port 8000, and `ue_status` still printed the
   fixture's `.uproject` as `project` — one project's configuration describing another editor.
   Fixed: `project`, `mcpConfig`, and `editorLog` are only emitted when the connected endpoint came
   from that project's own log or ini. Otherwise they are omitted and `notes` explains why.
   Observed after the fix, against the 8000 editor:

   ```json
   "live": { "toolsetCount": 52, "hasEditorToolset": true, "toolsetsSample": ["ToolsetRegistry.AgentSkillToolset", "…"] },
   "notes": ["No discovered project produced http://127.0.0.1:8000/mcp (source: engine-default), so no
              project-level configuration is attributed to this connection. Set projectPaths (or
              endpoint) to target one project."],
   "suggestions": []
   ```

   (No `project` key at all — correct, and no false plugin claims.)

2. **Bullets inside a description were parsed as toolsets.** That editor's `list_toolsets` text
   contains descriptions with `- ` bullet lines at column 0, so the naive parser invented toolsets
   named `枚举值查找` and `Actor上的Niagara组件` and inflated the count from 52 to 67. A bullet now
   starts a new toolset only when its leading token is a dotted identifier
   (`^[A-Za-z_]\w*(\.[A-Za-z_]\w*)+$`); anything else continues the previous description.

### 10.4 Regression status after the round

- `ue_status` on the fixture editor (0.1.4): `live.toolsetCount 19`, `hasEditorToolset true`,
  `declared` = the five plugins, `explicitlyDisabled []`, `notDeclared []`, `suggestions []`.
- `ue_status` on the foreign 8000 editor (0.1.5): `live.toolsetCount 52`, `hasEditorToolset true`,
  no `project`, the attribution note, `suggestions []`.
- `ue_list_toolsets` on the same editor: 52 structured entries, zero non-identifier names, Niagara
  bullet lists folded into their descriptions.
- `ue_describe_toolset`: paging and `tool_name` as shown in §10.2.
- Unchanged by this round: endpoint discovery, JSON-RPC session handling, timeout/error
  classification, `endpoint_stale` self-healing, and `ue_call` passthrough (§1-§8 still hold).

---

## 11. UE 5.9 upgrade round (plugin 0.2.0)

- Date: 2026-12-13 (Asia/Shanghai)
- Engine: Unreal Engine **5.9.0-61469031**, branch `//UE5/Release-5.9`, at `D:\Unreal Engine\UE_5.9`
- Editor process: `UnrealEditor.exe "D:\Unreal Engine\Unreal Engine Project\Test01\Test01.uproject"`
  (PID 9224), started with **no MCP command-line flags** — the server came up from the engine's own
  `bAutoStartServer=True`
- Endpoint: `http://127.0.0.1:8000/mcp` (engine default port), discovered through the per-user ini
- Plugin: `@local/dsh-unreal-engine` 0.2.0, reinstalled with `plugin_manager remove_bundle` +
  `install_bundle`; each generation confirmed through `ue_status.pluginVersion`
- Note: a 5.8.4 install and its fixture project still exist on this machine. This round did not
  touch them; the 5.8 fixture editor was not running, so the only live endpoint was 5.9.

### 11.1 What 5.9 changed on the wire (measured, not assumed)

`initialize` result, `_meta` included (one-off probe script, not part of the repo):

```json
{
  "protocolVersion": "2025-11-25",
  "serverInfo": { "name": "unreal-mcp", "title": "", "version": "5.9.0-61469031" },
  "_meta": {
    "com.epicgames.unrealengine/instance": {
      "instanceId": "5a3a9dbe-4af2-bc9e-aac6-28809172d108",
      "processId": 9224,
      "engineVersion": "5.9.0-61469031",
      "engineBranch": "//UE5/Release-5.9",
      "engineChangelist": 61469031,
      "projectName": "Test01",
      "engineDirectory": "D:/Unreal Engine/UE_5.9/Engine/",
      "projectDirectory": "D:/Unreal Engine/Unreal Engine Project/Test01/",
      "projectFile": "D:/Unreal Engine/Unreal Engine Project/Test01/Test01.uproject"
    }
  }
}
```

`tools/list` advertises exactly four meta-tools — `call_tool`, `describe_tools`,
`describe_toolsets`, `list_toolsets`. 5.8's `describe_toolset` is gone: calling it directly answers
HTTP 400 `{"code":-32602,"message":"Unknown tool: describe_toolset"}`.

`list_toolsets` returned **45,135 characters / 578 lines / 120 toolsets across 65 namespaces**
(`EditorToolset` = 20). 144 lines start with `- `, but only **120** of them are dotted identifiers:
the other 24 are bullets inside descriptions (`- Pin: "NodeName.PinName", …`, `- Graph: …`), and 367
continuation lines start at **column 0**, which the 5.8 parser dropped.

### 11.2 Transport self-check (`node scripts/verify-ue.mjs`)

```
== discovery ==
  candidate http://127.0.0.1:8000/mcp  [config.endpoint] plugin config `endpoint`
  candidate http://127.0.0.1:8765/mcp  [editor-log] …UE5BridgeFixture.log: "Starting MCP server on port 8765"
  project   D:\Vibe Coding\ue-fixture\UE5BridgeFixture.uproject
            declared in .uproject: ModelContextProtocol, EditorToolset
            explicitly disabled: none
            not written in .uproject: none (absence is not "disabled")
            mcp ini: …\EditorPerProjectUserSettings.ini  section=/Script/ModelContextProtocolEngine.ModelContextProtocolSettings autoStart=true port=8765
            log: …\UE5BridgeFixture.log  mcpPort=8765 toolSearch=enabled toolsets=19
  user ini  C:\Users\…\UnrealEngine\5.9\Saved\Config\WindowsEditor\EditorPerProjectUserSettings.ini  engine=5.9 section=/Script/ModelContextProtocol.ModelContextProtocolSettings autoStart=unset port=8000
  user ini  C:\Users\…\UnrealEngine\5.8\Saved\Config\WindowsEditor\EditorPerProjectUserSettings.ini  engine=5.8 section=/Script/ModelContextProtocolEngine.ModelContextProtocolSettings autoStart=true port=8000

== connected ==
  http://127.0.0.1:8000/mcp [config.endpoint] protocol=2025-11-25 server=unreal-mcp 5.9.0-61469031 sessionChars=32
  engine=5.9.0-61469031 cl=61469031 pid=9224 project=Test01

  PASS  initialize handshake returned a session id — 32 chars
  PASS  tools/list is exactly call_tool, describe_tools, describe_toolsets, list_toolsets — call_tool, describe_tools, describe_toolsets, list_toolsets
  PASS  list_toolsets parses at least 100 toolsets — 120 toolset(s), 45135 chars of editor text
  PASS  every parsed toolset name is a dotted identifier — 120 unique names
  PASS  every parsed toolset has a description (column-0 continuations folded) — 0 without description, longest 3622 chars
  PASS  ue_describe_toolsets(Engine.LogSubsystem) returns 4 tools — toolCount=4 page=4
  PASS  GetLogEntries is annotated read and SetVerbosity write — GetLogEntries=read SetVerbosity=write
  PASS  ue_describe_tools returns the complete GetLogEntries schema — args=logCategory,pattern,maxEntries,logFilePath,maxCharsPerEntry returnValue=array annotations={"accessMode":"read","readOnlyHint":true}
  PASS  ue_describe_toolsets(Nope.Nope) fails with a bounded, catalogue-free message — 153 chars, availableToolsetCount=120: Toolset 'Nope.Nope' not found. 120 toolsets are registered; use ue_list_toolsets (filter/offset/limit) to page through them instead of copying them here.
  PASS  ue_call(Engine.LogSubsystem, GetLogEntries, maxEntries:2) returns 2 entries — isError=false structured.returnValue.length=2
  PASS  ue_call(NoSuchTool) returns the editor's own error text — "Tool 'NoSuchTool' not found"
  PASS  ue_status reports engine 5.9 identity, project file and live toolsets — serverVersion=5.9.0-61469031 cl=61469031 instanceId=5a3a9dbe-4af2-bc9e-aac6-28809172d108 pid=9224 projectFile=D:/Unreal Engine/Unreal Engine Project/Test01/Test01.uproject live.toolsetCount=120 hasEditorToolset=true
  PASS  ue_list_toolsets default payload is under 12000 characters — 8186 chars, toolsetCount=120, returned=30, namespaces=40

== summary ==
  13/13 checks passed
  120 toolset(s), 30 in the default page, 4 meta-tools, protocol 2025-11-25
```

Exit code `0`. The two `user ini` lines are this machine's real 5.8 **and** 5.9 installs: 5.9 is
listed first and carries the new section name.

Negative cases:

```
> node scripts/verify-ue.mjs --endpoint http://127.0.0.1:9/mcp
NO EDITOR: editor_not_running: No running UE editor MCP endpoint answered the initialize handshake
hint: The configured endpoint http://127.0.0.1:9/mcp did not answer. Start that editor, or remove `endpoint`
      from the plugin config so the bridge can discover the port instead.
detail: http://127.0.0.1:9/mcp [config.endpoint] endpoint_unreachable: … is not accepting MCP requests (network error)
exit code 2

> node scripts/verify-ue.mjs --endpoint http://127.0.0.1:8123/mcp
NO EDITOR: editor_not_running: No running UE editor MCP endpoint answered the initialize handshake
detail: http://127.0.0.1:8123/mcp [config.endpoint] editor_not_running: … is not accepting MCP requests (ECONNREFUSED)
exit code 2
```

Port 9 is on the Fetch specification's blocked-port list, so `fetch` rejects it as `bad port` before
any socket work and the candidate is classified `endpoint_unreachable`; port 8123 is a genuinely
closed port and yields `ECONNREFUSED` → `editor_not_running`. Both fail the run overall with
`editor_not_running` and exit `2`.

### 11.3 DSH round trip (agent → tool → editor → agent)

`ue_status` (abridged: live namespaces and samples are cut, the rest is verbatim):

```json
{
  "connected": true,
  "pluginVersion": "0.2.0",
  "endpoint": "http://127.0.0.1:8000/mcp",
  "port": 8000,
  "source": "user-ini",
  "protocolVersion": "2025-11-25",
  "serverName": "unreal-mcp",
  "serverVersion": "5.9.0-61469031",
  "sessionId": "878485e94af76015e54c2f820b05d4b9",
  "engineVersion": "5.9.0-61469031",
  "engineBranch": "//UE5/Release-5.9",
  "engineChangelist": 61469031,
  "instanceId": "5a3a9dbe-4af2-bc9e-aac6-28809172d108",
  "processId": 9224,
  "projectName": "Test01",
  "projectFile": "D:/Unreal Engine/Unreal Engine Project/Test01/Test01.uproject",
  "toolCount": 4,
  "tools": ["call_tool", "describe_tools", "describe_toolsets", "list_toolsets"],
  "live": { "toolsetCount": 120, "hasEditorToolset": true, "namespacesTruncated": true,
            "namespaces": [{ "name": "EditorToolset", "count": 20 }, { "name": "SequencerScripting", "count": 13 }, "…"] },
  "project": { "uprojectPath": "D:\\Unreal Engine\\Unreal Engine Project\\Test01\\Test01.uproject",
               "declared": [], "explicitlyDisabled": [],
               "notDeclared": ["ModelContextProtocol", "EditorToolset"] },
  "mcpConfig": {
    "file": "C:\\Users\\…\\UnrealEngine\\5.9\\Saved\\Config\\WindowsEditor\\EditorPerProjectUserSettings.ini",
    "section": "/Script/ModelContextProtocol.ModelContextProtocolSettings",
    "source": "user-ini",
    "autoStart": true, "autoStartSource": "engine-default",
    "port": 8000, "urlPath": "/mcp",
    "engineDefaults": { "file": "D:\\Unreal Engine\\UE_5.9\\Engine\\Config\\BaseEditorPerProjectUserSettings.ini", "autoStart": true }
  },
  "editorLog": { "port": 8000, "urlPath": "/mcp",
                 "mcpPortLine": "Starting MCP server on port 8000 at URL path '/mcp'",
                 "pluginMounted": true, "toolSearchMode": "enabled",
                 "metaToolCount": 4, "toolsetCount": 120 },
  "attempts": [
    { "url": "http://127.0.0.1:8765/mcp", "source": "editor-log", "ok": false, "errorCode": "editor_not_running",
      "message": "http://127.0.0.1:8765/mcp is not accepting MCP requests (ECONNREFUSED)" },
    { "url": "http://127.0.0.1:8000/mcp", "source": "user-ini", "ok": true }
  ],
  "notes": [],
  "suggestions": []
}
```

Three details worth reading carefully:

- `source: "user-ini"` and the `attempts` list: the endpoint was discovered (8765 from the old
  fixture log tried first, then 8000 from the per-user ini), so this run covers discovery, not just a
  pinned URL.
- `notDeclared: ["ModelContextProtocol", "EditorToolset"]` with `declared: []` and
  `suggestions: []`: the project writes neither plugin, 5.9 enables both by default, and the plugin
  reports that state without claiming anything is missing.
- `autoStart: true` with `autoStartSource: "engine-default"`: no project ini and no user-ini value,
  so the effective answer comes from the engine's own `BaseEditorPerProjectUserSettings.ini`.

`ue_list_tools`:

```
editor advertises 4 tool(s): tool search is on, so only the meta-tools are listed
ok true, toolCount 4, toolSearchMode true, metaToolCount 4, nativeToolCount 0, mirrored []
note: Tool search is on (the 5.9 default): tools/list advertises only 4 meta-tools. Use
      ue_list_toolsets → ue_describe_toolsets → ue_describe_tools → ue_call to reach editor tools.
```

`ue_list_toolsets` (`include_descriptions: false` so the render stays short; the counts are the
default page):

```
UE 5.9 toolsets: 120 total, 120 matched, showing 30
- EaseCurveTool.EaseCurveToolSubsystem
…
- Engine.LogSubsystem
namespaces: EditorToolset(20) SequencerScripting(13) IKRigEditor(5) NiagaraToolsets(5) GASToolsets(4)
            PerfToolset(4) Engine(3) MetaSoundToolset(3) AIModuleToolset(2) BlueprintToolsets(2)
Next page: offset=30. Use filter to narrow the list instead of paging through it.
```

With descriptions on, each first-page entry is clipped to 160 characters, e.g.:

```
- SequencerScripting.MovieSceneSequenceExtensions: Reads and edits sequence tracks, bindings, root
  folders, frame rates and playback bounds. Playback frames use the sequence display rate with an
  inclusive start…
```

`ue_describe_toolsets`:

```
Engine.LogSubsystem (4)
- SetVerbosity [write]: Sets the verbosity level for a log category.
- GetVerbosity [read]: Returns the current verbosity level for a log category.
- GetLogEntries [read]: Returns log entries from a log file. Reads the current session's log file by default, but can read other log files such as crash logs.
- GetLogCategories [read]: Returns a sorted list of log categories.
Names and access modes only. Call ue_describe_tools with a fully qualified name (Toolset.Tool) for the complete input and output schema.
```

`ue_describe_tools` for `Engine.LogSubsystem.GetLogEntries` (abridged to the fields the acceptance
list names; the real payload also carries every `description`):

```json
{
  "name": "Engine.LogSubsystem.GetLogEntries",
  "accessMode": "read",
  "annotations": { "accessMode": "read", "readOnlyHint": true },
  "inputSchema": { "properties": {
      "logCategory":      { "type": "string",  "default": "" },
      "pattern":          { "type": "string",  "default": "" },
      "maxEntries":       { "type": "integer", "default": 1000 },
      "logFilePath":      { "type": "string",  "default": "" },
      "maxCharsPerEntry": { "type": "integer", "default": 2000 } } },
  "outputSchema": { "properties": { "returnValue": { "type": "array", "items": { "type": "string" } } },
                    "required": ["returnValue"] }
}
```

`ue_call` with `{ toolset_name: "Engine.LogSubsystem", tool_name: "GetLogEntries", arguments: {
logCategory: "LogModelContextProtocol", maxEntries: 2 } }`:

```
GetLogEntries succeeded
{"returnValue":["[2026.12.13-14.20.34:925][374]LogModelContextProtocol: Running tool: 'describe_toolsets'","[2026.12.13-14.20.36:257][378]LogModelContextProtocol: Running tool: 'describe_tools'"]}
```

Those two lines are this session's own `describe_*` calls, read back out of the editor log — the
whole chain (DSH tool → HTTP → in-editor MCP router → ToolsetRegistry → `Engine.LogSubsystem`) is
visible in the payload.

Regression checks:

```
> ue_call { tool_name: "NoSuchTool" }
NoSuchTool returned an editor error
Tool 'NoSuchTool' not found

> ue_describe_toolsets { toolset_names: [] }
Error: toolset_names must contain at least 1 name(s); nothing was sent to the editor
```

### 11.4 Session expiry, measured against the engine

An expired session is now a 5.9-specific shape, so it was provoked rather than assumed. The plugin's
live session was terminated on the engine side, then the next `ue_status` was observed:

```
# DELETE /mcp with the session id the plugin had just reported
terminated plugin session -> DELETE status=202
reusing the dead session -> HTTP 404, body length 0
```

The next `ue_status` call (no `refresh`, no restart) came back `connected: true` with a **new**
session id, `3c858be94fe1a836547828b295f6e5d6` instead of the terminated
`878485e94af76015e54c2f820b05d4b9`, and `live.toolsetCount 120` — i.e. the client saw the empty-body
404, classified it `session_expired`, re-handshook and replayed the call.

### 11.5 What broke while upgrading, and what changed because of it

1. **`src/tools.ts` was committed with nine invalid UTF-8 sequences.** Every em dash had become
   `e2 80 3f` (and one arrow `e2 86 3f`), so the file was not valid UTF-8 and strict readers refused
   it. Repaired byte-exactly (`e2 80 94`, `e2 86 92`); the one lost space after each dash is
   normalised in the text that was rewritten anyway.
2. **`ue_call` could not reach the engine's tool-level "not found" path.** With tool search on, the
   only addressable top-level names are the four meta-tools: calling another name directly answers
   HTTP 400 `-32602 "Unknown tool: X"`, not the tool-level `Tool 'X' not found`. `ue_call` now calls
   directly, and on exactly that `Unknown tool:` error retries through the engine's `call_tool`
   dispatcher, which answers as a tool-level error. Measured both ways:

   ```
   direct tools/call NoSuchTool         -> HTTP 400, {"code":-32602,"message":"Unknown tool: NoSuchTool"}
   call_tool { tool_name: "NoSuchTool" } -> HTTP 200, isError true, "Tool 'NoSuchTool' not found"
   ```

3. **A pinned `endpoint` was documented as "no discovery" but fell through to other candidates.**
   Found by the negative test: pointing `endpoint` at a dead port still connected to port 8000, i.e.
   the bridge could attach to a *different* editor than the pinned one. An explicit `endpoint` now
   yields exactly one candidate (project/ini inspection still runs).
4. **`ue_status` reported the session captured at connect time.** After the automatic re-handshake in
   §11.4 it kept showing the dead session id. It now reads the client's live session, so the reported
   id is the one the engine currently knows.
5. **Discovery attributed the 5.8 per-user ini to a 5.9 editor.** `%LOCALAPPDATA%\UnrealEngine` holds
   both `5.8` and `5.9`; the first directory won. All versions are now collected, newest first, and
   `ue_status` picks the one matching `_meta.engineVersion`.
6. **A suggestion was derived from an unrelated project's stale log.** The list included "the newest
   editor log does not show ModelContextProtocol mounting" for a project that had simply not been
   opened recently. That rule is gone; `editorLog.pluginMounted` still reports the fact, but only
   explicit ini/`.uproject` values and live observations produce suggestions.

### 11.6 Verification limits for this round

- **A real editor restart was not performed.** The editor belonged to the user's live session, so
  instead of killing it the session was invalidated server-side with `DELETE /mcp`, which produces
  the same 404-empty-body state a restart does (§11.4). A restart that also moves the port relies on
  the re-discovery path (`ECONNREFUSED` / `endpoint_stale` → `EditorBridge.call` retry), which was
  exercised in the 5.8 round (§8.4).
- **`editor_blocked` was not observed live.** No slow task or modal dialog was triggered on purpose.
  The classification is written against the engine's own strings
  (`ModelContextProtocolServer.cpp`: `data.reason = slowTaskInProgress | modalDialogOpen`, and the
  tool-level text `Not run: the Unreal Editor is …`), and the 5.9 probe confirmed the JSON-RPC error
  frame that would carry `data`, but an actual blocked call was not reproduced here.
- **Non-text content blocks were not observed.** No tool in this install returned an image or audio
  block, so `contentBlocks` / `contentNote` are unexercised against a live payload.
- **`resources/*`, `tasks/*` and `progressToken` streaming are out of scope** and untouched. A probe
  confirmed `resources/list` answers with one resource (`unreal://editor/selection/actors`); nothing
  in the plugin uses it.
- Only **one** editor binary was exercised (`UnrealEditor.exe`); `UnrealEditor-Cmd.exe` must not be
  used with a project, for the same reason as in §9.

---

## 12. DeepSeek Harness 0.3.0-rc.2 upgrade: composer panel and port setting (plugin 0.3.0)

- Date: 2026-12-15 (Asia/Shanghai)
- Host: **DeepSeek Harness 0.3.0-rc.2** (Cordis 4.2), Desktop profile `desktop`
  (`C:\Users\Dojho\.dsh\profiles\desktop`)
- Plugin: `@local/dsh-unreal-engine` **0.3.0**; `engines.dsh: ^0.3.0-rc.2`
- Engine: Unreal Engine **5.9.0-61469031** (CL 61469031), editor PID 24816, project Test01, endpoint
  `http://127.0.0.1:8000/mcp`

### 12.1 Baseline check before the upgrade

The plugin had been written against DSH 0.2.1-rc.3. Checked against the 0.3.0-rc.2 installation:

| Question | Finding |
|---|---|
| Declared DSH range | **None.** `package.json` only had `engines.node`; no `engines.dsh` and no `@deepseek-ai/*` peer dependencies. A plugin without either declaration loads on any version, which is why 0.3.0-rc.2 loaded it before this round. |
| Removed Session APIs | **Not used.** The plugin imports only `node:*` builtins and its own modules; it never touches `Session.create`, `Session.fromRestore`, `SessionStore.create/prepare/fork`, `ctx.sessions.create` or `ctx.agentloop.resume`. |
| `agents:` config | **Absent** from `cordis.patch.yml`, `package.json` and the profile's `cordis.patch.yml` / `package.json`. |
| old Office names | **Absent.** No `dsh-tool-office`, `office_render`/`office_convert`/`office_recalculate`. |
| UE MCP connection | Own HTTP client (`src/mcp-client.ts`, JSON-RPC 2.0 over `fetch`). Port resolution was: `config.endpoint` (pinned) → env → `config.port` → editor log → project ini → user ini → engine default 8000. Not hardcoded beyond the 8000 fallback. |

The upgrade guides consulted (in `docs/upgrade-guide/` of the installed `@deepseek-ai/dsh`):
`v0.2.3-alpha.2/tool-registry-roots` (ctx.tools API), `v0.2.3-alpha.2/office-tools-renamed-document`,
`v0.2.3-alpha.4/declarative-agent-config`, `v0.2.3-alpha.4/agent-creation-registry`,
`v0.2.3-alpha.3/session-construction-data`, `v0.2.3-alpha.3/session-data-package`,
`v0.2.3-alpha.3/session-store-package`, `v0.2.3-alpha.2/react-19-client-runtime`,
`v0.2.3-alpha.2/theme-standard-prop`, `v0.2.3-alpha.2/tool-executor-root`-family changes.
None of them changed a surface this plugin uses: `ctx.tools.register(tool)` still has the same
signature, `ToolDefinition` still carries `output.render` / `presentCall` / `isConcurrencySafe` /
`output.presentationMeta`, and `ctx.effect` / `ctx.get('workingDirectory')` still exist.

Code changes for the upgrade:

1. `package.json`: added `"engines": { "dsh": "^0.3.0-rc.2" }` (a matching declaration, using the
   running version as the lower bound as the version guide requires), bumped the plugin to 0.3.0.
2. Added the browser half (`client.js`, `dsh.client`, `./client` export) — see §12.2.
3. Nothing else: no removed API was in use, and the config contained no `agents` field to delete.

### 12.2 The composer button

`client.js` (plain JavaScript, React from the host module table, no imports of Harness Client
packages) registers one entry in the **`conversation.composer.dock`** slot — the ambient list
directly under the message composer — with id `unreal-engine-connection`, order 5:

```js
ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
  name: 'conversation.composer.dock',
  id: 'unreal-engine-connection',
  order: 5,
  locale: 'unrealEngine',
}, UnrealEngineControl))
```

The entry renders a small “虚幻引擎 / Unreal Engine” pill. Clicking it opens an inline panel with
two options:

- **验证连接** — runs the Host command `/ue-verify` through
  `ctx.remote.commands.execute(sessionId, line, [])` and shows the settled result text.
- **设置端口** — reveals a numeric input (default: the port currently in effect, `8000` when none
  was ever set) and an “确定” button that runs `/ue-port <n>`. It also reads the current port with
  `/ue-port` (no argument) when the input opens.

Live Client slot inspection after installation (with the browser connected to this Host):

```
"selected": {
  "type": "slot", "name": "conversation.composer.dock", "kind": "list", "scope": "session",
  "occupants": [
    { "id": "activity", "order": 0, "active": true },
    { "id": "usage", "order": 1, "active": true },
    { "id": "unreal-engine-connection", "order": 5, "active": true }
  ]
}
```

`node --check client.js` passes; the browser module loaded and its slot entry is live (that is how
the occupant above appears). No `slot entry crashed` diagnostic was reported.

### 12.3 Host side: the two commands and the probe

`src/commands.ts` registers two global slash commands when the profile has a `commands` service
(optional — the plugin's tools must still register in a headless profile):

| Command | Behaviour | Measured result (library-level test against the live editor) |
|---|---|---|
| `/ue-verify` | `probeUeMcpEndpoint(url)`: real `initialize` + `notifications/initialized` + `tools/list`; nothing cached | `连接正常：http://127.0.0.1:8000/mcp（unreal-mcp 5.9.0-61469031 · 协议 2025-11-25 · 4 个工具）` |
| `/ue-port` | show / set / reset the UI port | `当前 UE MCP 端口：8000（来源：默认值 8000）`; `/ue-port 9000` → `端口已设置为 9000（来源：UI 设置），后续 UE MCP 连接将使用 http://127.0.0.1:9000/mcp`; `/ue-port abc` → `端口必须是 1-65535 的整数：abc`; `/ue-port reset` → `已清除 UI 端口设置，当前使用 8000（来源：默认值 8000）` |

Failure classification in `src/probe.ts` (measured against a closed port):

```
{"ok":false,"url":"http://127.0.0.1:8123/mcp","failure":"unreachable",
 "message":"端口不可达（该端口没有编辑器在监听）",
 "detail":"http://127.0.0.1:8123/mcp [config.endpoint] editor_not_running: … (ECONNREFUSED)"}
```

Classes: `unreachable` (editor_not_running / endpoint_unreachable), `protocol` (JSON-RPC error,
HTTP error other than 401/403, missing session id, endpoint_stale), `auth` (HTTP 401/403),
`timeout`, `empty` (handshake ok but `tools/list` returned no tools), `cancelled`, `unknown`.

### 12.4 Port setting: precedence and persistence

`src/settings.ts` stores the UI port in `$DSH_HOME/profiles/<profile>/dsh-unreal-engine.settings.json`
(`DSH_PROFILE_DIR` when present, else `DSH_HOME`/`DSH_PROFILE`, else `~/.dsh/profiles/desktop`).
Precedence read at connection time: **UI setting > config `port`/`endpoint` > discovery > 8000**.
A UI port pins the endpoint (`http://<host>:<port><path>`), so the bridge cannot attach to a
different editor by accident; setting it calls `invalidate()`, so the next call uses it without a
DSH restart.

Measured end-to-end through the Host (the settings file written externally, then the plugin row
recomposed with `plugin_manager set_plugin include:ue5`):

```
settings file: {"mcpPort": 9000}     (UTF-8 BOM written by PowerShell — see the defect below)
ue_status:  connected false, attempts: [ { url: http://127.0.0.1:9000/mcp, source: ui-port, ok: false,
                                           errorCode: editor_not_running, message: "… (ECONNREFUSED)" } ]
            problem.hint: "The endpoint http://127.0.0.1:9000/mcp built from the plugin panel's port did not
                           answer. Start the editor, or set a different port from the panel / with /ue-port."

settings file: {"mcpPort": 8000}     (no BOM)
ue_status:  connected true, source: "ui-port", attempts: [ { url: http://127.0.0.1:8000/mcp, source: ui-port, ok: true } ]

settings file deleted, plugin row recomposed
ue_list_tools: ok true, toolCount 4  (endpoint rediscovered from the user ini on 8000)
```

Defect found during this verification: `Set-Content -Encoding utf8` in Windows PowerShell writes a
byte-order mark, `JSON.parse` rejected it and the setting was silently ignored. `loadSettings()` now
strips a leading U+FEFF before parsing, so an editor that saves with a BOM does not disable the
feature.

### 12.5 Load and compatibility checks

- `plugin_manager set_plugin include:ue5 enabled:true` → `application: applied`, `warnings: []`.
  Disabling and re-enabling the row re-applied the new code each time
  (`ue_status.pluginVersion: "0.3.0"`).
- `dsh --profile desktop --dump-config` is **not available for this profile**: the CLI rejects the
  name by design (`error: profile "desktop" is managed exclusively by the Electron application`).
  The retired-key check was therefore done on the live composition instead:
  - `cordis_inspect Config.listConfigs` lists the live entries; `agent-loop` (`include:agent-loop`)
    is present with a `schema` whose `agents` property is described as
    “Deprecated and ignored. Create and resume Agents through ctx.agents.” (0.3.0-rc.2 no longer
    rejects it, but the plugin does not set it);
  - the plugin row `include:ue5` is present with Config status `absent` (the plugin has no `Config`
    schema; it validates its own config);
  - the profile files (`cordis.patch.yml`, `cordis.yml`, `package.json`) and the bundle patch contain
    no `agents`, `tool-office` or `tool-executor-*` keys.
- No `skipping profile bundle`, `disabling profile plugin`, `Unsupported engine` or `invalid plugin`
  message was observed: the row applied with empty warnings, its tools registered (`ue_status`
  reports 0.3.0) and its client slot occupant is active. Desktop writes no accessible log file at
  this installation, so this is observed through `plugin_manager` results and live inspection, not
  through a log transcript.

### 12.6 Tool regression after the upgrade

`node scripts/verify-ue.mjs --endpoint http://127.0.0.1:8000/mcp` under the DSH 0.3.0-rc.2 Node
runtime: **13/13 checks passed, exit code 0** (same checks as §11.2).

### 12.7 Limits of this round

- **No browser control.** The panel was verified through JavaScript syntax, manifest validation and
  the live slot registration (occupant active). Clicking the pill, the two options, the port input
  and the rendered result **were not observed in a running page**, and no screenshot exists.
- The UI→Host hop (`ctx.remote.commands.execute`) was not executed from a real page. Its Host side
  was tested directly (the command handlers above), and the client code calls the shipped
  `commands.execute` namespace exactly as the shipped session controller does
  (`this.remote.commands.execute(sessionId, line, [])`).
- Theme rendering (light/dark) and locale switching were not visually checked.
- `dsh --profile desktop --dump-config` cannot be run (app-managed profile), as recorded in §12.5.

### 12.8 UI/UX review round (subagent, read-only) and fixes

A separate reviewer examined `client.js`, `src/commands.ts`, `src/probe.ts` and the README section
against the user's goal. It had no browser either, and it probed the built `dist/probe.js` with stub
HTTP servers. Its findings and what changed:

1. **Failure classes were not really distinguished (fixed, regression-tested).**
   `connectToEditor` collapses "every candidate failed" into `editor_not_running`; the auth/protocol
   cause lives only on `attempts[].errorCode`. The first version mapped that aggregate to
   `unreachable`, so HTTP 401 and a broken handshake both read "端口不可达". `src/probe.ts` now reads
   the attempt record and maps it: `ue_http_error`/`ue_rpc_error` with 401/403 → `auth`;
   protocol/RPC/HTTP (other) → `protocol`; `ue_timeout` → `timeout`; `editor_not_running` →
   `unreachable`; a completed handshake with an empty `tools/list` → `empty`. Stub-server results
   (local servers, no editor):

   ```
   401 auth                             -> ok=false failure=auth
   403 auth                             -> ok=false failure=auth
   500 html                             -> ok=false failure=protocol
   200 not-json                         -> ok=false failure=protocol
   initialize without session header    -> ok=false failure=protocol
   tools/list empty                     -> ok=false failure=empty
   tools/list ok                        -> ok=true
   closed port                          -> ok=false failure=unreachable
   ```

   The failure detail shown after the reason is now labelled “详情 / details” (it is the transport's
   own attempt text, not always an engine sentence).
2. **Each click adds a command row to the conversation (accepted, documented).** The session
   command surface logs `command/run` + `command/done`; that is how a Client-callable Host entry
   point works for a bundle with no RPC dependency. README §6 now says so. `/ue-port` is only
   queried the first time the port input opens per session; a remembered port avoids the extra
   round trip.
3. **The inline panel grows the dock (kept, per the client-plugin guide).** The panel stays in the
   slot's flow instead of portaling — the guide asks a first version to stay in the slot, and a
   floating layer would need positioning relative to the docked composer that cannot be verified
   here. Width is now `min(420px, 100%)` with `box-sizing: border-box` so it cannot overflow.
4. **Port-load state was invisible and racy (fixed).** “读取中…” is shown while the current port is
   fetched, the input and Apply are disabled until it is known, the input is focused once ready,
   Apply is disabled after a failed load, Enter submits, and the known port is remembered so the
   input is not overwritten by a late reply. A “清除 UI 设置” row resets the UI override from the
   panel (it previously needed `/ue-port reset`).
5. **Locale (fixed).** The Client derives `--lang=zh|en` from the active locale and passes it to
   the commands; result text is now produced in both languages
   (`连接正常：…（…）` / `Connection OK: … (…)`, `连接失败：…` / `Connection failed: …`). The
   browser labels stay in the Client locale namespace.
6. **State edges (fixed).** `sessionId` is checked for null/empty, the copy no longer says
   "verify" for the port action, a session change resets the panel, and a request sequence number
   makes stale replies (a closed/reopened panel, a switched session) no-ops.
7. **Accessibility (improved).** The pill has `aria-expanded`/`aria-controls` and a tooltip; the
   panel is a labelled group with `aria-busy`; the status live region is always mounted; the input
   has `aria-invalid`; Escape closes the panel and returns focus to the pill; buttons are real
   `<button>` elements.
8. **Host-pill consistency (improved).** The pill is now borderless, uses the secondary label token,
   gains the expanded/hover background, a focus-visible ring and the host’s smaller radius; styles
   are component-local CSS rendered as a `<style>` element (so unmounting removes them) and use
   only `--dsw-alias-*` tokens.
9. **Label (changed).** The pill reads “UE MCP” in both languages with a tooltip (“验证连接或设置
   虚幻引擎 MCP 端口”); “虚幻引擎” alone read like an engine launcher.

Still unverified without a browser: actual clicks, the layout shift of the inline panel, the
command row appearing in the chat, screen-reader announcement and focus behaviour, and light/dark
rendering.

---

## 13. Composer card restyled after the "Token usage" dialog (plugin 0.3.0, 2026-12-15)

The composer entry's second-level menu was rebuilt as a single-layer floating card. The reference
read for this round is the shipped Token-usage dialog:
`dsh-client-ui-chat/src/client/chat/stat-dialog.ts` + `stat-dialog.module.css` (surface, header,
rule, key/value grid) and `StatsPills.module.css` (the borderless trigger pill).

### 13.1 What changed

| File | Change |
|---|---|
| `client.js` | Rewritten panel: a portaled fixed card (`--dsw-specific-menu`, `--dsw-elevation-prominent` with `--dsw-elevation-stroke-color: border-l1`, `--dsw-radius-lg`, `--dsw-menu-backdrop-filter`, 16px padding, 12/18px type) anchored 8px above the pill; header with 16px line icon + title + one-word summary; 1px hairline rule; `minmax(76px, auto) minmax(0, 1fr)` key/value grid with right-aligned values, tabular numerals and a monospace class for numeric cells; status row with a state dot; footer of borderless text actions (验证连接 / 设置端口); 设置端口 swaps the port cell for an inline number input and the footer for 确定 / 取消; outside-pointerdown, Escape and re-clicking the pill close it; opening runs one check only when there is no successful result yet. The entry pill now follows `StatsPills.module.css` (14px icon, tertiary label, hover/expanded `--dsw-alias-interactive-bg-hover`, `--dsw-radius-sm`). No "收起" text button, no token/cache fields. |
| `src/commands.ts` | `parseCommandInput` also accepts `--json`; `/ue-verify --json` returns `{ ok, url, port, portSource, failure?, detail?, service?, version?, protocol?, tools?, toolSearchMode? }`; `/ue-port --json` returns `{ ok, action, port, portSource, url, message? }`. Text output for typed commands is unchanged. |

Nothing else changed: `probe.ts`, `settings.ts`, `index.ts`, the six tools and the port storage are
untouched, so connection verification (real `initialize` + `tools/list`, failure classes), the port
setting (UI > config > discovery > 8000) and the settings file behave exactly as in §12.

### 13.2 Checks run

```
node --check client.js                       -> exit 0
node scripts/build.mjs                       -> 7 modules, 179029 bytes, zero runtime dependencies
node scripts/verify-ue.mjs --endpoint …8000  -> 13/13 checks passed, exit 0
```

`/ue-verify --json` (live editor) and `/ue-port --json` (closed port, invalid input, reset):

```
{"ok":true,"url":"http://127.0.0.1:8000/mcp","port":8000,"portSource":"default","service":"unreal-mcp","version":"5.9.0-61469031","protocol":"2025-11-25","tools":4,"toolSearchMode":true}
{"ok":true,"action":"show","port":8000,"portSource":"default","url":"http://127.0.0.1:8000/mcp"}
{"ok":true,"action":"set","port":8123,"portSource":"ui","url":"http://127.0.0.1:8123/mcp"}
{"ok":false,"url":"http://127.0.0.1:8123/mcp","port":8123,"portSource":"ui","failure":"unreachable","detail":"http://127.0.0.1:8123/mcp [verification] editor_not_running: … (ECONNREFUSED)"}
{"ok":false,"action":"invalid","message":"端口必须是 1-65535 的整数：abc","port":8123,"portSource":"ui","url":"http://127.0.0.1:8123/mcp"}
{"ok":true,"action":"reset","port":8000,"portSource":"default","url":"http://127.0.0.1:8000/mcp"}
```

Live client slot after the client bundle reload:

```
conversation.composer.dock occupants: activity (order 0), usage (order 1),
  unreal-engine-connection (order 5, active: true)
```

`plugin_manager set_plugin include:ue5 enabled:false/true` → `application: applied, warnings: []`
each time; the card's entry is still the registered slot occupant.

### 13.3 Limits

- No browser control: rendering of the card, its position above the pill, click-outside/Escape
  dismissal, hover/focus states and light/dark contrast were **not observed** in a running page.
  The card's markup, styles and behavior were checked by syntax validation, the live slot
  registration and code review only.
- The first open of a session runs one verification command (one chat command row); subsequent
  opens reuse the cached result until the status is no longer ok or the user clicks 验证连接.
- The 设置端口 flow updates the port through `/ue-port <n> --json` and then re-verifies with
  `/ue-verify --json`; this produces command rows in the session log, as documented in README §6.

### 13.4 Review round (subagent, read-only) and fixes

A reviewer compared `client.js` with the reference CSS and the requirements. It could not render
the page either; its findings were static-analysis and stub tests. What was fixed:

- **Focus order.** The card is portaled to the end of `body`, so Tab stayed in the dock; opening
  left focus on the pill, and disabling the focused control dropped focus to `body`. The card now
  has `tabIndex=-1` and takes focus on open (and after a mode swap drops the focused control);
  closing from inside the card returns focus to the pill; actions use `aria-disabled` with the
  click ignored while busy instead of the `disabled` attribute, and the port input is never
  disabled, so focus is retained.
- **Stale `busy` reset.** `busy` was cleared before checking whether a reply was superseded, so a
  session switch could unlock the actions mid-check. `busy` is now cleared only for the current
  ticket (a superseded reply returns without touching state).
- **Stale "connected" after a port change.** The old `ok` survived the port update. Changing the
  port now resets the status to unverified (port/url only) before the automatic re-verification, so
  a command-level verify failure cannot leave "connected" on the card.
- **Keyboard activation did not close the card.** The dismiss listener was pointerdown-only; a
  capture `click` listener (as in the reference `stat-dialog.ts`) was added.
- **自动验证期间无法设置端口.** 验证连接 ignores clicks while busy, but 设置端口 stays available; if
  the current port is not known yet, opening the port editor asks `/ue-port --json` and never
  overwrites text the user already typed.
- **English failure text was truncated.** English reasons are shorter (`unreachable`,
  `auth failed`, `handshake`, …) and the status cell's `title` carries the full status text plus
  the transport detail.
- **Geometry/parity details.** The header rule now uses the reference geometry
  (`0.5px border-l2`); `max-height` honours `--dsh-frame-overlay-top`; hover styles are gated by
  `(hover:hover)`; action targets are 24px tall; the port field is a text input with
  `inputMode="numeric"` (no native spinners, no invalid state on an empty field); element ids come
  from `React.useId` so a second slot instance cannot collide; the header summary shows `:<port>`
  once known, so the connection state is stated once in the card instead of being repeated in the
  header and the status row.

Re-checked after these fixes: `node --check client.js` exit 0, build 7 modules / 179112 bytes,
`scripts/verify-ue.mjs` 13/13 exit 0, the composer-dock occupant still active, and the JSON command
outputs unchanged.
