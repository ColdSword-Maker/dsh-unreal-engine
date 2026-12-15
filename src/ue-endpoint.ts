/**
 * ue-endpoint.ts — discover the HTTP base address of a running UE 5.9 editor's MCP server.
 *
 * Why discovery is required (evidence, not assumption):
 *   - `GetServerPortNumber()` (ModelContextProtocolSettings.cpp) reads
 *     `-ModelContextProtocolPort=` first, then `UModelContextProtocolSettings::ServerPortNumber`
 *     (default 8000) from `EditorPerProjectUserSettings`. The port therefore moves per project
 *     and per command line, so no single hardcoded port is correct.
 *   - 5.9 turns the stack on by default: `ModelContextProtocol.uplugin` and
 *     `AllToolsets.uplugin` both declare `"EnabledByDefault": true`, and
 *     `Engine/Config/BaseEditorPerProjectUserSettings.ini` ships
 *     `[/Script/ModelContextProtocol.ModelContextProtocolSettings] bAutoStartServer=True`. So an
 *     editor with no MCP settings at all still serves port 8000; `bAutoStartServer=False` in the
 *     project or user ini is the only value that proves the server was deliberately turned off.
 *   - The settings section moved from `[/Script/ModelContextProtocolEngine.ModelContextProtocolSettings]`
 *     to `[/Script/ModelContextProtocol.ModelContextProtocolSettings]`. `Engine/Config/ConfigRedirects.ini`
 *     still redirects the old name, so both are read here, new name first.
 *
 * Discovery order (first reachable candidate wins):
 *   1. explicit config (`endpoint`, or `host`/`port`/`path`)
 *   2. `DSH_UE5_ENDPOINT` / `UE5_MCP_ENDPOINT` environment override
 *   3. the project's own `Saved/Logs/*.log`, which contains
 *      "Starting MCP server on port N at URL path '/mcp'" — the only source that proves what the
 *      *running* editor actually bound, including the port and path from a command-line override
 *   4. the project's `Saved/Config/<Platform>Editor/EditorPerProjectUserSettings.ini`
 *   5. the per-user engine config (`%LOCALAPPDATA%\UnrealEngine\<Major.Minor>\Saved\Config\...`)
 *   6. the engine default port 8000
 *
 * There is no beacon file in UE 5.9's MCP stack (the only file it writes is
 * `Saved/ModelContextProtocol/ToolHashMapping.json`, from a commandlet, and client config files
 * such as `.mcp.json` written on demand). The editor log is the reliable local evidence, and the
 * INI plus config override cover the case where the log has been rotated.
 */

import { open, readdir, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { UeBridgeError, UeMcpClient, type McpSession } from './mcp-client.js'

/**
 * The one plugin 5.9 actually needs: it owns the HTTP endpoint and depends on `ToolsetRegistry`
 * (whose own dependencies pull in `PythonScriptPlugin`, `EditorScriptingUtilities`, `FileSandbox`
 * and `DataValidation`). Both carry `"EnabledByDefault": true` or are force-enabled by that
 * dependency edge, so no `.uproject` entry is required.
 */
export const REQUIRED_PLUGINS = ['ModelContextProtocol'] as const

/**
 * Toolset plugins that turn the generic endpoint into an editor-driving agent.
 * They are reported separately because the endpoint still answers without them; it just exposes
 * no editor tools (`tools/list` returns only the four tool-search meta-tools). `AllToolsets` is on
 * by default in 5.9 and lists `EditorToolset` among its dependencies, so this is a "did someone
 * turn it off" check, not an installation step.
 */
export const RECOMMENDED_PLUGINS = ['EditorToolset'] as const

/**
 * MCP settings sections, in the order they are read. The 5.9 name wins; the 5.8 name is still
 * honoured because `ConfigRedirects.ini` maps it and a user ini may not have been rewritten yet.
 */
export const MCP_SETTINGS_SECTIONS = [
  '/Script/ModelContextProtocol.ModelContextProtocolSettings',
  '/Script/ModelContextProtocolEngine.ModelContextProtocolSettings',
] as const

/** Engine-side default, used only as the last-resort candidate. */
export const ENGINE_DEFAULT_PORT = 8000
/** Engine-side default URL path (`DefaultServerUrlPath`). */
export const ENGINE_DEFAULT_PATH = '/mcp'

/** The MCP settings that steer the server, as written in any of the three ini layers. */
export interface McpSettings {
  file?: string
  /** Section the values were read from, verbatim. */
  section?: string
  /** Which layer produced these values. */
  source?: 'project-ini' | 'user-ini' | 'engine-default'
  /** Engine version directory (`5.9`), set only for the per-user layer. */
  engineVersion?: string
  autoStart?: boolean
  port?: number
  urlPath?: string
  enableToolSearch?: boolean
  maximumProtocolVersion?: string
  dumpMediaToDisk?: boolean
}

/** One HTTP base address to probe. */
export interface UeEndpoint {
  /** Full URL, e.g. `http://127.0.0.1:8765/mcp`. */
  url: string
  host: string
  port: number
  path: string
  /** Which discovery source produced this candidate. */
  source: string
  /** Human-readable evidence (file and line, environment variable, config row…). */
  evidence?: string
}

/** What one project directory says about its MCP configuration. */
export interface ProjectReport {
  uprojectPath?: string
  projectDir?: string
  /** Every plugin entry written in the .uproject, verbatim. */
  plugins: Record<string, boolean>
  /**
   * Plugins of interest written with `"Enabled": true`.
   * Proven on by the project file; they may also be on for another reason, which is irrelevant.
   */
  declared: string[]
  /**
   * Plugins of interest written with `"Enabled": false` — the ONLY state the project file proves
   * to be off, and therefore the only one worth reporting as a problem.
   */
  explicitlyDisabled: string[]
  /**
   * Plugins of interest missing from the .uproject. This is NOT "disabled":
   * FProjectManager (`ProjectManager.cpp`, "Check whether the setting for any default plugin has
   * been changed") starts from `Plugin->IsEnabledByDefault(...)` and only overrides it when the
   * project writes an entry. `EditorToolset.uplugin` has no `EnabledByDefault` field
   * (`EPluginEnabledByDefault::Unspecified`), and `ToolsetRegistry` is force-enabled by
   * `ModelContextProtocol.uplugin`'s own dependency list, so both load without being listed.
   */
  notDeclared: string[]
  /** Parsed MCP settings from this project's own `EditorPerProjectUserSettings.ini`, if any. */
  config: McpSettings
  /** Newest `Saved/Logs/*.log` and the MCP evidence found in it. */
  log: {
    file?: string
    mcpPortLine?: string
    port?: number
    /** URL path the editor logged, e.g. `/mcp` (`at URL path '/mcp'`). */
    urlPath?: string
    /** The editor logged that the MCP plugin mounted at all. */
    pluginMounted?: boolean
    /**
     * Which tool-search mode the editor registered with, from its own log line
     * (`Tool search enabled: registered 4 meta-tools (120 toolsets discoverable via list_toolsets)`
     * or `Tool search disabled: registered N ToolsetRegistry tool adapters`).
     */
    toolSearchMode?: 'enabled' | 'disabled'
    metaToolCount?: number
    toolsetCount?: number
    adapterCount?: number
  }
}

/** Everything discovery learned, whether or not a connection succeeded. */
export interface DiscoveryReport {
  candidates: UeEndpoint[]
  projects: ProjectReport[]
  /**
   * Per-user engine ini files that carry MCP settings, newest engine version first.
   * One machine can hold several engine versions, each with its own copy — reporting only the
   * first one found described a 5.8 install to a 5.9 editor.
   */
  userInis: McpSettings[]
  notes: string[]
}

/** One probe attempt, for diagnostics. */
export interface ProbeAttempt {
  url: string
  source: string
  ok: boolean
  errorCode?: string
  message?: string
}

/** Inputs that steer discovery. */
export interface DiscoveryOptions {
  /** Explicit full URL, highest priority. */
  endpoint?: string
  /**
   * Source label for the `endpoint` candidate. Defaults to `config.endpoint`; the plugin passes
   * `ui-port` when the endpoint was built from the port chosen in the composer panel.
   */
  endpointSource?: string
  /** Explicit host (default 127.0.0.1). */
  host?: string
  /** Explicit port, highest priority after `endpoint`. */
  port?: number
  /** Explicit URL path (default `/mcp`). */
  path?: string
  /** Project directories or `.uproject` files to inspect. */
  projectPaths: string[]
  /** Extra ports to probe, after the discovered ones. */
  extraPorts: number[]
  /**
   * Directories scanned for `*.uproject` when `projectPaths` is empty.
   * The caller supplies the Session's live working directory first, so discovery follows the
   * project the user actually opened instead of guessing from `process.cwd()`.
   */
  searchRoots?: string[]
  /** Environment overrides, normally `process.env`. */
  env: Record<string, string | undefined>
}

/** Read a file as UTF-8, returning undefined when it is missing or unreadable. */
async function readTextFile(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, 'utf8')
  } catch {
    return undefined
  }
}

/** Read at most the last `maxBytes` of a file — log files can be hundreds of megabytes. */
async function readFileTail(path: string, maxBytes: number): Promise<string | undefined> {
  try {
    const info = await stat(path)
    const length = Math.min(info.size, maxBytes)
    const handle = await open(path, 'r')
    try {
      const buffer = Buffer.alloc(length)
      await handle.read(buffer, 0, length, info.size - length)
      return buffer.toString('utf8')
    } finally {
      await handle.close()
    }
  } catch {
    return undefined
  }
}

/** Parse one `[Section]` of an Unreal `.ini` file into a case-insensitive key map. */
export function parseIniSection(text: string, section: string): Map<string, string> {
  const wanted = section.toLowerCase()
  const values = new Map<string, string>()
  let current: string | undefined
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line.length === 0 || line.startsWith(';') || line.startsWith('#')) continue
    if (line.startsWith('[') && line.endsWith(']')) {
      current = line.slice(1, -1).trim().toLowerCase()
      continue
    }
    if (current !== wanted) continue
    const eq = line.indexOf('=')
    if (eq <= 0) continue
    const key = line.slice(0, eq).trim().replace(/^[+.!]/, '').toLowerCase()
    values.set(key, line.slice(eq + 1).trim())
  }
  return values
}

/** Read one boolean ini value (`True`/`False`, any case); undefined when absent or unrecognised. */
function readIniBoolean(values: Map<string, string>, key: string): boolean | undefined {
  const raw = values.get(key)
  if (raw === undefined) return undefined
  if (/^true$/i.test(raw)) return true
  if (/^false$/i.test(raw)) return false
  return undefined
}

/**
 * Fill `target` from the first MCP settings section present in `text`.
 * Returns false when the file carries neither section, so the caller can try the next layer.
 */
export function applyMcpSettings(target: McpSettings, text: string): boolean {
  for (const section of MCP_SETTINGS_SECTIONS) {
    const values = parseIniSection(text, section)
    if (values.size === 0) continue
    target.section = section
    const autoStart = readIniBoolean(values, 'bautostartserver')
    if (autoStart !== undefined) target.autoStart = autoStart
    const port = values.get('serverportnumber')
    if (port !== undefined && /^\d+$/.test(port)) target.port = Number(port)
    const urlPath = values.get('serverurlpath')
    if (urlPath !== undefined && urlPath.length > 0) target.urlPath = urlPath
    const toolSearch = readIniBoolean(values, 'benabletoolsearch')
    if (toolSearch !== undefined) target.enableToolSearch = toolSearch
    const maximumVersion = values.get('maximumprotocolversion')
    if (maximumVersion !== undefined && maximumVersion.length > 0) target.maximumProtocolVersion = maximumVersion
    const dumpMedia = readIniBoolean(values, 'bdumpmediatodisk')
    if (dumpMedia !== undefined) target.dumpMediaToDisk = dumpMedia
    return true
  }
  return false
}

/**
 * Read the engine's own defaults. 5.9 ships `bAutoStartServer=True` there, which is why "no
 * project ini" no longer means "the server does not start"; only an explicit `False` in a
 * higher-priority ini does. Called after a connection, when `_meta.engineDirectory` is known, so
 * the report never guesses a path.
 */
export async function readEngineDefaults(engineDirectory: string): Promise<McpSettings | undefined> {
  const file = join(engineDirectory, 'Config', 'BaseEditorPerProjectUserSettings.ini')
  const text = await readTextFile(file)
  if (text === undefined) return undefined
  const settings: McpSettings = { file, source: 'engine-default' }
  return applyMcpSettings(settings, text) ? settings : undefined
}

/** Resolve a configured project path (directory or `.uproject`) into its project directory. */
async function resolveProjectDir(projectPath: string): Promise<string | undefined> {
  const absolute = isAbsolute(projectPath) ? projectPath : resolve(projectPath)
  if (absolute.toLowerCase().endsWith('.uproject')) {
    const exists = await stat(absolute).then(() => true, () => false)
    return exists ? dirname(absolute) : undefined
  }
  try {
    const info = await stat(absolute)
    return info.isDirectory() ? absolute : undefined
  } catch {
    return undefined
  }
}

/** Find the `.uproject` file inside a project directory. */
async function findUproject(projectDir: string): Promise<string | undefined> {
  const entries = await readdir(projectDir).catch(() => [] as string[])
  const uprojects = entries.filter((entry) => entry.toLowerCase().endsWith('.uproject'))
  if (uprojects.length === 0) return undefined
  const preferred = uprojects.find((entry) => basename(entry, '.uproject') === basename(projectDir)) ?? uprojects[0]
  return join(projectDir, preferred)
}

/**
 * Bound the default project search so a bridge call never walks a whole drive.
 * Caller-supplied roots (the Session's working directory) come first, then the process directory,
 * its parent, and the usual Unreal project locations.
 */
async function defaultProjectRoots(workspaceRoot: string, searchRoots: string[] | undefined): Promise<string[]> {
  const roots = new Set<string>()
  for (const root of searchRoots ?? []) {
    if (typeof root === 'string' && root.length > 0) roots.add(root)
  }
  roots.add(workspaceRoot)
  const parent = dirname(workspaceRoot)
  if (parent !== workspaceRoot) roots.add(parent)
  roots.add(join(homedir(), 'Documents', 'Unreal Projects'))
  roots.add(join(homedir(), 'Documents'))
  return [...roots]
}

/** Collect `.uproject` files under a root, depth-limited. */
async function scanForUprojects(root: string, maxDepth: number): Promise<string[]> {
  const found: string[] = []
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > maxDepth || found.length >= 20) return
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (found.length >= 20) return
      if (entry.isFile() && entry.name.toLowerCase().endsWith('.uproject')) {
        found.push(join(dir, entry.name))
        continue
      }
      if (!entry.isDirectory()) continue
      // Skip engine trees and generated folders: they only contain templates and build caches.
      if (['saved', 'intermediate', 'deriveddatacache', 'binaries', 'node_modules', 'engine'].includes(entry.name.toLowerCase())) continue
      await walk(join(dir, entry.name), depth + 1)
    }
  }
  await walk(root, 0)
  return found
}

/** Inspect one project: declared plugins, MCP ini settings, and editor-log evidence. */
async function inspectProject(projectDir: string): Promise<ProjectReport> {
  const report: ProjectReport = {
    projectDir,
    plugins: {},
    declared: [],
    explicitlyDisabled: [],
    notDeclared: [],
    config: {},
    log: {},
  }

  const uprojectPath = await findUproject(projectDir)
  if (uprojectPath !== undefined) {
    report.uprojectPath = uprojectPath
    const text = await readTextFile(uprojectPath)
    if (text !== undefined) {
      try {
        const parsed = JSON.parse(text) as { Plugins?: Array<{ Name?: string; Enabled?: boolean }> }
        for (const plugin of parsed.Plugins ?? []) {
          if (typeof plugin?.Name === 'string') report.plugins[plugin.Name] = plugin.Enabled === true
        }
      } catch {
        // A malformed .uproject is reported through `notes` by the caller; do not invent a
        // plugin state from it.
      }
    }
  }

  // Classify only the plugins this bridge cares about, and only by what the project file says.
  const interesting = [...REQUIRED_PLUGINS, ...RECOMMENDED_PLUGINS]
  report.declared = interesting.filter((plugin) => report.plugins[plugin] === true)
  report.explicitlyDisabled = interesting.filter((plugin) => report.plugins[plugin] === false)
  report.notDeclared = interesting.filter((plugin) => report.plugins[plugin] === undefined)

  for (const platformDir of ['WindowsEditor', 'Windows', 'WindowsClient']) {
    const iniPath = join(projectDir, 'Saved', 'Config', platformDir, 'EditorPerProjectUserSettings.ini')
    const text = await readTextFile(iniPath)
    if (text === undefined) continue
    const config: McpSettings = { file: iniPath, source: 'project-ini' }
    if (!applyMcpSettings(config, text)) continue
    report.config = config
    break
  }

  const logsDir = join(projectDir, 'Saved', 'Logs')
  const logEntries = await readdir(logsDir, { withFileTypes: true }).catch(() => [])
  const logFiles: Array<{ path: string; mtime: number }> = []
  for (const entry of logEntries) {
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.log')) continue
    const path = join(logsDir, entry.name)
    const info = await stat(path).catch(() => undefined)
    if (info !== undefined) logFiles.push({ path, mtime: info.mtimeMs })
  }
  logFiles.sort((a, b) => b.mtime - a.mtime)
  if (logFiles.length > 0) {
    report.log.file = logFiles[0].path
    const tail = await readFileTail(logFiles[0].path, 512 * 1024)
    if (tail !== undefined) {
      // ModelContextProtocolServer.cpp logs this sentence from StartServer() every time the server
      // (re)starts, so the LAST occurrence is the port currently bound — an earlier one is a
      // previous run or a restart on a different port. 5.9 also logs the bound URL path, which is
      // the only local evidence for a `-ModelContextProtocolPath=` style override.
      const starts = [...tail.matchAll(/Starting MCP server on port (\d+)(?: at URL path '([^']*)')?/gi)]
      const last = starts[starts.length - 1]
      if (last !== undefined) {
        report.log.port = Number(last[1])
        report.log.mcpPortLine = last[0]
        const loggedPath = last[2]
        if (loggedPath !== undefined && loggedPath.startsWith('/')) report.log.urlPath = loggedPath
      }
      // The registry logs one line per toolset that finishes registering, so the count climbs
      // (…110, 111, … 120); the LAST line is the final inventory. Which line appears also tells the
      // configured tool-search mode without trusting the ini.
      const searchLines = [
        ...[...tail.matchAll(/Tool search enabled: registered (\d+) meta-tools \((\d+) toolsets discoverable via list_toolsets\)/gi)]
          .map((match) => ({ index: match.index ?? 0, mode: 'enabled' as const, metaToolCount: Number(match[1]), toolsetCount: Number(match[2]), adapterCount: undefined })),
        ...[...tail.matchAll(/Tool search disabled: registered (\d+) ToolsetRegistry tool adapters/gi)]
          .map((match) => ({ index: match.index ?? 0, mode: 'disabled' as const, metaToolCount: undefined, toolsetCount: undefined, adapterCount: Number(match[1]) })),
      ].sort((a, b) => a.index - b.index)
      const lastSearch = searchLines[searchLines.length - 1]
      if (lastSearch !== undefined) {
        report.log.toolSearchMode = lastSearch.mode
        if (lastSearch.metaToolCount !== undefined) report.log.metaToolCount = lastSearch.metaToolCount
        if (lastSearch.toolsetCount !== undefined) report.log.toolsetCount = lastSearch.toolsetCount
        if (lastSearch.adapterCount !== undefined) report.log.adapterCount = lastSearch.adapterCount
      }
      report.log.pluginMounted = /Mounting Engine plugin ModelContextProtocol/i.test(tail)
    }
  }

  return report
}

/**
 * Inspect one project by the `.uproject` path the running editor reported in
 * `initialize._meta`. Discovery can miss a project whose folder is outside the bounded scan
 * (`defaultProjectRoots` intentionally stops early); the editor's own answer cannot be wrong, so
 * this is the tie-breaker that keeps `ue_status` from claiming it knows nothing about a project it
 * is literally connected to. Read-only, and undefined when the path is gone.
 */
export async function inspectProjectByUproject(uprojectPath: string): Promise<ProjectReport | undefined> {
  const absolute = resolve(uprojectPath)
  const exists = await stat(absolute).then((info) => info.isFile(), () => false)
  if (!exists) return undefined
  return inspectProject(dirname(absolute))
}

/**
 * Enumerate endpoints worth probing for the given options.
 * Pure filesystem work: no network, no editor interaction.
 */
export async function discoverEndpoints(options: DiscoveryOptions): Promise<DiscoveryReport> {
  const notes: string[] = []
  const candidates: UeEndpoint[] = []
  const seen = new Set<string>()
  const pathDefault = options.path !== undefined && options.path.startsWith('/') ? options.path : ENGINE_DEFAULT_PATH

  const add = (port: number, path: string, source: string, evidence?: string, host?: string): void => {
    if (!Number.isInteger(port) || port < 1 || port > 65535) return
    const hostValue = host !== undefined && host.length > 0 ? host : (options.host ?? '127.0.0.1')
    const urlPath = path.startsWith('/') ? path : `/${path}`
    const url = `http://${hostValue}:${port}${urlPath}`
    if (seen.has(url)) return
    seen.add(url)
    candidates.push({ url, host: hostValue, port, path: urlPath, source, evidence })
  }

  if (options.endpoint !== undefined && options.endpoint.length > 0) {
    try {
      const parsed = new URL(options.endpoint)
      add(
        Number(parsed.port === '' ? (parsed.protocol === 'https:' ? 443 : 80) : parsed.port),
        parsed.pathname,
        options.endpointSource ?? 'config.endpoint',
        options.endpointSource === 'ui-port'
          ? 'plugin UI port setting'
          : options.endpointSource === 'verification'
            ? 'port currently configured for the plugin'
            : 'plugin config `endpoint`',
      )
    } catch {
      throw new UeBridgeError('bad_config', `config.endpoint is not a valid URL: ${options.endpoint}`, {
        hint: 'Use the full URL, for example http://127.0.0.1:8765/mcp.',
      })
    }
  }
  for (const envName of ['DSH_UE5_ENDPOINT', 'UE5_MCP_ENDPOINT']) {
    const value = options.env[envName]
    if (value === undefined || value.length === 0) continue
    try {
      const parsed = new URL(value)
      add(Number(parsed.port === '' ? 80 : parsed.port), parsed.pathname, `env.${envName}`, envName)
    } catch {
      notes.push(`${envName} is set but is not a valid URL; ignored.`)
    }
  }
  if (options.port !== undefined) add(options.port, pathDefault, 'config.port', 'plugin config `port`')

  let projectPaths: string[]
  if (options.projectPaths.length > 0) {
    projectPaths = options.projectPaths
  } else {
    // Scan every root (Session working directory first) and merge, so a project anywhere on the
    // caller's path is found without an explicit `projectPaths` entry.
    const roots = await defaultProjectRoots(process.cwd(), options.searchRoots)
    const scanned = await Promise.all(roots.map(async (root) => scanForUprojects(root, 3)))
    projectPaths = [...new Set(scanned.flat())]
  }

  if (options.projectPaths.length === 0 && projectPaths.length === 0) {
    const roots = await defaultProjectRoots(process.cwd(), options.searchRoots)
    notes.push(`No .uproject found under ${roots.slice(0, 4).join(', ')}; set projectPaths in the plugin config (or endpoint) to target a project elsewhere.`)
  }

  const projects: ProjectReport[] = []
  const projectDirs = new Set<string>()
  for (const projectPath of projectPaths) {
    const dir = await resolveProjectDir(projectPath)
    if (dir === undefined) {
      notes.push(`Project path not found or not a directory: ${projectPath}`)
      continue
    }
    if (projectDirs.has(dir)) continue
    projectDirs.add(dir)
    const report = await inspectProject(dir)
    projects.push(report)
    const candidatePath = report.log.urlPath ?? report.config.urlPath ?? pathDefault
    if (report.log.port !== undefined) {
      add(report.log.port, candidatePath, 'editor-log', `${report.log.file}: "${report.log.mcpPortLine}"`)
    }
    if (report.config.port !== undefined) {
      add(report.config.port, candidatePath, 'project-ini', `${report.config.file}`)
    }
    if (report.config.autoStart === false) {
      // Only an explicit False proves the server was turned off: 5.9's engine default is True, so
      // an absent value is "not configured", not "disabled".
      notes.push(
        `${report.uprojectPath ?? dir}: bAutoStartServer=False is set in ${report.config.file ?? 'the project ini'}; the MCP server will not start by itself. Remove the False, or launch the editor with -ModelContextProtocolStartServer.`,
      )
    }
  }

  // Per-user engine config. 5.9 keeps `ServerPortNumber` here by default (the value the editor
  // writes when Project Settings changes it), and this layer applies to every project of that
  // engine version — so it is reported as `userIni`, never attributed to one project.
  const localAppData = options.env['LOCALAPPDATA'] ?? join(homedir(), 'AppData', 'Local')
  const engineRoot = join(localAppData, 'UnrealEngine')
  const engineVersions = await readdir(engineRoot).catch(() => [] as string[])
  const userInis: McpSettings[] = []
  // Newest engine first: `ue_status` then matches the connected editor's own version, and the
  // fallback (no version known) still reports the most recent install rather than an old one.
  const sortedVersions = [...engineVersions].sort((a, b) => {
    const left = a.split('.').map(Number)
    const right = b.split('.').map(Number)
    return (right[0] ?? 0) - (left[0] ?? 0) || (right[1] ?? 0) - (left[1] ?? 0) || a.localeCompare(b)
  })
  for (const version of sortedVersions) {
    for (const platformDir of ['WindowsEditor', 'Windows']) {
      const iniPath = join(engineRoot, version, 'Saved', 'Config', platformDir, 'EditorPerProjectUserSettings.ini')
      const text = await readTextFile(iniPath)
      if (text === undefined) continue
      const settings: McpSettings = { file: iniPath, source: 'user-ini', engineVersion: version }
      if (!applyMcpSettings(settings, text)) continue
      userInis.push(settings)
      if (settings.port !== undefined) add(settings.port, settings.urlPath ?? pathDefault, 'user-ini', iniPath)
      break
    }
  }

  for (const port of options.extraPorts) add(port, pathDefault, 'config.ports', 'plugin config `ports`')
  add(ENGINE_DEFAULT_PORT, pathDefault, 'engine-default', 'UE 5.9 DefaultServerPort')

  // An explicit `endpoint` is a promise, not a hint: probe that URL and nothing else. Falling
  // through to a discovered port would let the bridge attach to a *different* editor than the one
  // the user pinned — which is exactly the misattribution this project already had to fix once.
  // Project and ini inspection still runs, so the report still describes the pinned project.
  const pinned = candidates.find((candidate) => candidate.source === (options.endpointSource ?? 'config.endpoint'))
  if (pinned !== undefined) return { candidates: [pinned], projects, userInis, notes }

  return { candidates, projects, userInis, notes }
}

/** Options for a full connect (discovery + probe). */
export interface ConnectOptions extends DiscoveryOptions {
  timeoutMs: number
  signal?: AbortSignal
  clientName: string
  clientVersion: string
}

/** A connected endpoint and everything discovery learned on the way. */
export interface ConnectedEditor {
  client: UeMcpClient
  endpoint: UeEndpoint
  session: McpSession
  report: DiscoveryReport
  attempts: ProbeAttempt[]
}

/**
 * Probe candidates with a real `initialize` and return the first editor that answers.
 * A failed probe leaves no session behind beyond the engine's own bookkeeping.
 */
export async function connectToEditor(options: ConnectOptions): Promise<ConnectedEditor> {
  const report = await discoverEndpoints(options)
  const attempts: ProbeAttempt[] = []

  for (const candidate of report.candidates) {
    const client = new UeMcpClient(candidate.url, {
      timeoutMs: options.timeoutMs,
      signal: options.signal,
      clientName: options.clientName,
      clientVersion: options.clientVersion,
    })
    try {
      const session = await client.connect()
      attempts.push({ url: candidate.url, source: candidate.source, ok: true })
      return { client, endpoint: candidate, session, report, attempts }
    } catch (error) {
      if (options.signal?.aborted === true) throw error
      const code = error instanceof UeBridgeError ? error.code : 'unknown'
      attempts.push({
        url: candidate.url,
        source: candidate.source,
        ok: false,
        errorCode: code,
        message: error instanceof Error ? error.message : String(error),
      })
      // A timeout means something *is* listening but the editor is busy: keep that as the
      // reported cause if nothing else answers, instead of overwriting it with "not running".
      if (code === 'aborted') throw error
    }
  }

  const timeoutAttempt = attempts.find((attempt) => attempt.errorCode === 'ue_timeout')
  const details = attempts.length === 0
    ? 'no candidate endpoints were produced'
    : attempts.map((attempt) => `${attempt.url} [${attempt.source}] ${attempt.errorCode ?? 'error'}: ${attempt.message ?? ''}`).join('; ')

  if (timeoutAttempt !== undefined) {
    throw new UeBridgeError(
      'ue_timeout',
      `An endpoint accepted the connection but did not complete the MCP handshake: ${timeoutAttempt.message}`,
      {
        detail: details,
        attempts,
        hint: 'The editor is running but busy or blocked by a modal dialog. Retry, or raise requestTimeoutMs.',
      },
    )
  }

  const mounted = report.projects.some((project) => project.log.pluginMounted === true)
  // Only an explicit False is evidence: 5.9's engine default is `bAutoStartServer=True`, and a
  // project that says nothing inherits it.
  const autoStartOff = report.projects.some((project) => project.config.autoStart === false)
  // With a pinned endpoint the discovered project evidence belongs to some other editor, so blaming
  // it would be a false claim; the pinned URL is the whole story.
  const pinned = options.endpoint !== undefined && options.endpoint.length > 0
  const hint = pinned
    ? options.endpointSource === 'ui-port'
      ? `The endpoint ${options.endpoint} built from the plugin panel's port did not answer. Start the editor, or set a different port from the panel / with /ue-port.`
      : `The configured endpoint ${options.endpoint} did not answer. Start that editor, or remove \`endpoint\` from the plugin config so the bridge can discover the port instead.`
    : mounted
      ? 'The editor log shows the MCP module loading but no port answered: the server was never started. Restart the editor with -ModelContextProtocolStartServer, or set bAutoStartServer=True in Saved/Config/WindowsEditor/EditorPerProjectUserSettings.ini under [/Script/ModelContextProtocol.ModelContextProtocolSettings].'
      : autoStartOff
        ? 'A project ini sets bAutoStartServer=False, so the UE 5.9 editor never starts its MCP server. Remove that line, or launch the editor with -ModelContextProtocolStartServer.'
        : 'Start the UE 5.9 project, then retry. 5.9 enables ModelContextProtocol and AllToolsets by default and auto-starts the server on port 8000, so a project with no MCP settings still serves an endpoint.'

  throw new UeBridgeError('editor_not_running', 'No running UE editor MCP endpoint answered the initialize handshake', {
    detail: details,
    hint,
    attempts,
    ...(report.notes.length === 0 ? {} : { notes: report.notes }),
  })
}
