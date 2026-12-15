/**
 * tools.ts — the model-facing tools this plugin registers.
 *
 * ## Tool exposure granularity (the decision the task asks for)
 *
 * Two shapes were possible: mirror every tool the endpoint advertises, or expose a small fixed
 * surface plus an escape hatch. The engine settles it:
 *
 *   - UE 5.9 ships with `bEnableToolSearch = true` (ModelContextProtocolSettings.h). In that mode
 *     `tools/list` advertises exactly four meta-tools — `list_toolsets`, `describe_toolsets`,
 *     `describe_tools`, `call_tool` — and never registers a toolset tool natively
 *     (FToolsetRegistryToolAdapterManager::RegisterTools). Mirroring would therefore produce four
 *     tools that every editor project already has, one of which is a generic dispatcher anyway.
 *   - With `bEnableToolSearch = false` the endpoint advertises *every* toolset tool, which on a
 *     stock 5.9 install is well over a thousand: registering them costs a large prompt on every
 *     turn.
 *
 * So the primary surface is fixed and curated (status, discovery, describe, dispatch). `mirrorTools`
 * in the plugin's config additionally mirrors *native* (non-meta) tools with a `ue_tool_` prefix,
 * capped by `mirrorLimit`, for projects that turn tool search off. The mirror is a convenience
 * layer; `ue_call` always remains the escape hatch, so a mirror failure can never remove access.
 *
 * ## Context budget
 *
 * 5.9's toolset catalogue is 120 toolsets / ~45 KB of text and its toolsets can hold ~100 tools
 * each (`BlueprintToolsets.BlueprintToolset` is 97 tools / 24.5 KB of schema). Nothing here returns
 * an unbounded payload except a single explicitly requested schema:
 *
 *   - `ue_list_toolsets` pages (default 30) and truncates descriptions to 160 chars;
 *   - `ue_describe_toolsets` pages tool names (default 20) and truncates to 300 chars;
 *   - `ue_describe_tools` returns complete schemas, at most 10 tools per call, by design;
 *   - `ue_call` caps raw editor text at `maxResultChars`.
 */

import type { ConnectedEditor, DiscoveryReport, McpSettings, ProbeAttempt, ProjectReport, UeEndpoint } from './ue-endpoint.js'
import { inspectProjectByUproject, readEngineDefaults } from './ue-endpoint.js'
import type { JsonValue, McpTool, UeInstanceMeta } from './mcp-client.js'
import { blockedToolReason, readInstanceMeta } from './mcp-client.js'

/** Reported in `ue_status` so a stale module generation is distinguishable from a fresh one. */
export const PLUGIN_VERSION = '0.3.0'

/** The execution context handed to a tool body. */
export interface ToolRunContext {
  signal?: AbortSignal
  /** The calling agent, used to resolve that Session's working directory for discovery. */
  agent?: unknown
}

/** The one content block shape used by these tools. */
export interface TextBlock {
  type: 'text'
  text: string
}

/** Output contract: an enforced JSON Schema plus its renderer. */
export interface ToolOutputDefinition {
  schema: Record<string, unknown>
  render(args: Record<string, unknown>, value: unknown): TextBlock[]
  presentationMeta?(args: Record<string, unknown>, value: unknown): unknown
}

/** The definition shape `ctx.tools.register` accepts. */
export interface ToolDefinition {
  name: string
  description: string
  parameters: Record<string, unknown>
  output: ToolOutputDefinition
  execute(args: Record<string, unknown>, exec: ToolRunContext): Promise<unknown>
  presentCall?(args: Record<string, unknown>): Record<string, unknown>
  isConcurrencySafe?(args: Record<string, unknown>): boolean
}

/** Identity helper: keeps definitions explicit and lets TypeScript check the contract. */
export function defineTool<T extends ToolDefinition>(definition: T): T {
  return definition
}

/** What the tools need from the plugin's connection owner (implemented in index.ts). */
export interface UeBridge {
  /** Discover + probe + handshake, cached per editor endpoint. */
  connect(signal: AbortSignal, agent?: unknown): Promise<ConnectedEditor>
  /**
   * Run one operation against the live editor, re-discovering once when the cached endpoint has
   * gone away. The port is not a contract: the engine restarts its MCP server on the configured
   * port at any time, so a stale connection must heal instead of failing the agent's call.
   */
  call<T>(signal: AbortSignal, agent: unknown, operation: (editor: ConnectedEditor) => Promise<T>): Promise<{ editor: ConnectedEditor; value: T }>
  /** Filesystem-only discovery, usable while no editor is running. */
  discover(signal: AbortSignal, agent?: unknown): Promise<DiscoveryReport>
  /** Called after a successful `tools/list` so the plugin can refresh the optional mirror. */
  afterToolsListed(tools: McpTool[]): void
  /** Drop the cached connection so the next call re-discovers the endpoint. */
  invalidate(): void
}

/**
 * The four names UE 5.9 registers when tool search is on
 * (ModelContextProtocolToolSearch.h). `toolSearchMode` is "all four present", which is why the set
 * has to be exact: 5.8's three names would leave `describe_tools`/`describe_toolsets` looking like
 * native editor tools and inflate every count derived from them.
 */
export const META_TOOL_NAMES = new Set(['list_toolsets', 'describe_toolsets', 'describe_tools', 'call_tool'])

/** Whole set of meta-tool names, for reporting how many were found. */
const META_TOOL_COUNT = META_TOOL_NAMES.size

/**
 * Default cap on raw editor text returned to the model. It applies to `ue_call`, `ue_status`
 * instructions and the raw fallbacks only: toolset schemas are paged and readable per tool, so
 * completeness never depends on this number.
 */
export const DEFAULT_MAX_RESULT_CHARS = 8000

/** Maximum number of namespace buckets reported before the list is truncated. */
const MAX_NAMESPACES = 40
/** Chars kept per toolset description in `ue_list_toolsets` and `ue_describe_toolsets`. */
const TOOLSET_DESCRIPTION_LIMIT = 160
const DESCRIBED_TOOL_DESCRIPTION_LIMIT = 300

/** Bound one raw editor payload, marking the omission instead of hiding it. */
function boundText(text: string, limit: number): { text: string; truncated: boolean; totalChars: number } {
  if (text.length <= limit) return { text, truncated: false, totalChars: text.length }
  return {
    text: `${text.slice(0, limit)}\n— [truncated by the DSH ue5 bridge: ${text.length} characters total, ${text.length - limit} omitted. Narrow the request: fewer names, an offset/limit page, a filter, or a smaller editor-side maxEntries; or raise maxResultChars.]`,
    truncated: true,
    totalChars: text.length,
  }
}

/** Declare an object schema for tool arguments. */
function objectSchema(
  properties: Record<string, unknown>,
  required: string[] = [],
): Record<string, unknown> {
  return {
    type: 'object',
    additionalProperties: false,
    properties,
    ...(required.length === 0 ? {} : { required }),
  }
}

/** Format a value for the model: a summary line first, then the payload as pretty JSON. */
function textOfValue(summary: string, value: unknown): TextBlock[] {
  return [{ type: 'text', text: `${summary}\n${JSON.stringify(value, null, 2)}` }]
}

/** Flatten a bridge error into the payload the tools return. */
function problemOf(error: unknown): {
  code: string
  message: string
  hint?: string
  detail?: string
  reason?: string
} {
  const candidate = error as { code?: unknown; message?: unknown; hint?: unknown; detail?: unknown; reason?: unknown }
  return {
    code: typeof candidate?.code === 'string' ? candidate.code : 'error',
    message: typeof candidate?.message === 'string' ? candidate.message : String(error),
    ...(typeof candidate?.hint === 'string' ? { hint: candidate.hint } : {}),
    ...(typeof candidate?.detail === 'string' ? { detail: candidate.detail } : {}),
    ...(typeof candidate?.reason === 'string' ? { reason: candidate.reason } : {}),
  }
}

/** Truncate a description for a listing, marking the cut instead of hiding it. */
function clipDescription(
  description: string | undefined,
  limit: number,
): { description?: string; descriptionTruncated?: boolean } {
  if (description === undefined) return {}
  const collapsed = description.replace(/\s+/g, ' ').trim()
  if (collapsed.length === 0) return {}
  if (collapsed.length <= limit) return { description: collapsed }
  return { description: `${collapsed.slice(0, limit - 1)}…`, descriptionTruncated: true }
}

/** What the live editor actually serves — observed from `list_toolsets`, never inferred. */
export interface LiveCapabilities {
  toolsetCount: number
  toolsets: Array<{ name: string; description?: string }>
  /** True when at least one toolset comes from the EditorToolset plugin. */
  hasEditorToolset: boolean
  /** Toolset counts per leading namespace (`EditorToolset`, `Engine`, …), largest first. */
  namespaces: Array<{ name: string; count: number }>
  namespacesTruncated: boolean
}

/** A toolset name as the engine writes it: an ASCII identifier with at least one dot. */
const TOOLSET_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)+$/

/**
 * Parse the text `list_toolsets` returns:
 *   `- Name: description` per toolset, with descriptions continuing on following lines.
 *
 * Two 5.9 facts shape this parser:
 *   - a description can wrap onto lines that start at **column 0** (not only indented), so any
 *     non-empty line that is not a new entry continues the previous description. Requiring
 *     indentation (as the 5.8 parser did) silently dropped ~300 lines of description text;
 *   - a description can itself contain lines that begin with `- ` (the catalogue has 24 of them,
 *     e.g. `- Pin: "NodeName.PinName", …`), so a bullet line only starts a new entry when its
 *     leading token is a dotted identifier. Anything else continues the previous description
 *     instead of inventing a toolset named after a sentence fragment.
 */
export function parseToolsetCatalog(text: string): Array<{ name: string; description?: string }> {
  const entries: Array<{ name: string; description?: string }> = []
  let current: { name: string; description?: string } | undefined
  const append = (fragment: string): void => {
    if (current === undefined) return
    const trimmed = fragment.trim()
    if (trimmed.length === 0) return
    current.description = `${current.description ?? ''} ${trimmed}`.trim()
  }
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/\s+$/, '')
    if (line.trim().length === 0) continue
    if (line.startsWith('- ')) {
      const body = line.slice(2)
      const separator = body.indexOf(': ')
      const candidate = (separator < 0 ? body : body.slice(0, separator)).trim()
      if (TOOLSET_NAME_RE.test(candidate)) {
        current = separator < 0
          ? { name: candidate }
          : { name: candidate, description: body.slice(separator + 2).trim() }
        entries.push(current)
        continue
      }
      // A bullet inside a description, not a new toolset.
      append(body)
      continue
    }
    append(line)
  }
  return entries.filter((entry) => entry.name.length > 0)
}

/** Count toolsets per leading namespace, largest first, capped at `MAX_NAMESPACES`. */
export function namespaceCounts(
  toolsets: Array<{ name: string }>,
): { namespaces: Array<{ name: string; count: number }>; truncated: boolean } {
  const counts = new Map<string, number>()
  for (const entry of toolsets) {
    const dot = entry.name.indexOf('.')
    const namespace = dot > 0 ? entry.name.slice(0, dot) : entry.name
    counts.set(namespace, (counts.get(namespace) ?? 0) + 1)
  }
  const sorted = [...counts.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => (b.count - a.count) || a.name.localeCompare(b.name))
  return { namespaces: sorted.slice(0, MAX_NAMESPACES), truncated: sorted.length > MAX_NAMESPACES }
}

/** Summarise a toolset catalogue for `ue_status`. */
export function summarizeToolsets(text: string): LiveCapabilities {
  const toolsets = parseToolsetCatalog(text)
  const { namespaces, truncated } = namespaceCounts(toolsets)
  return {
    toolsetCount: toolsets.length,
    toolsets,
    hasEditorToolset: toolsets.some((entry) => entry.name.startsWith('EditorToolset.')),
    namespaces,
    namespacesTruncated: truncated,
  }
}

/** One tool entry as `describe_toolsets` returns it (schemas omitted unless requested). */
export interface ParsedTool {
  name: string
  description?: string
  inputSchema?: Record<string, unknown>
  outputSchema?: Record<string, unknown>
  annotations?: Record<string, JsonValue>
}

/** A toolset as `describe_toolsets` returns it. */
export interface ParsedToolset {
  name: string
  version?: string
  description?: string
  tools: ParsedTool[]
}

/** The `errors` map both describe calls return: keyed by requested name. */
export type DescribeErrors = Array<{ name: string; message: string }>

/** Result of parsing either describe response. */
export interface DescribeParse<T> {
  /** False when the engine answered with something that is not the documented JSON shape. */
  parsed: boolean
  value?: T
  errors: DescribeErrors
}

/** Read `{toolsets, errors}` out of a `describe_toolsets` tool result. */
export function parseDescribeToolsetsResponse(text: string): DescribeParse<{ toolsets: ParsedToolset[] }> {
  let json: unknown
  try {
    json = JSON.parse(text) as unknown
  } catch {
    return { parsed: false, errors: [] }
  }
  if (json === null || typeof json !== 'object' || Array.isArray(json)) return { parsed: false, errors: [] }
  const record = json as { toolsets?: unknown; errors?: unknown }
  const toolsets: ParsedToolset[] = []
  if (record.toolsets !== null && typeof record.toolsets === 'object' && !Array.isArray(record.toolsets)) {
    for (const [key, value] of Object.entries(record.toolsets as Record<string, unknown>)) {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) continue
      const entry = value as { name?: unknown; version?: unknown; description?: unknown; tools?: unknown }
      const tools = Array.isArray(entry.tools) ? entry.tools.filter(isParsedTool) : []
      toolsets.push({
        name: typeof entry.name === 'string' ? entry.name : key,
        ...(typeof entry.version === 'string' ? { version: entry.version } : {}),
        ...(typeof entry.description === 'string' ? { description: entry.description } : {}),
        tools,
      })
    }
  }
  return { parsed: true, value: { toolsets }, errors: readDescribeErrors(record.errors) }
}

/** Read `{tools, errors}` out of a `describe_tools` tool result. */
export function parseDescribeToolsResponse(text: string): DescribeParse<{ tools: ParsedTool[] }> {
  let json: unknown
  try {
    json = JSON.parse(text) as unknown
  } catch {
    return { parsed: false, errors: [] }
  }
  if (json === null || typeof json !== 'object' || Array.isArray(json)) return { parsed: false, errors: [] }
  const record = json as { tools?: unknown; errors?: unknown }
  const tools: ParsedTool[] = []
  if (record.tools !== null && typeof record.tools === 'object' && !Array.isArray(record.tools)) {
    for (const [key, value] of Object.entries(record.tools as Record<string, unknown>)) {
      if (!isParsedTool(value)) continue
      if (typeof value.name !== 'string') tools.push({ ...value, name: key })
      else tools.push(value)
    }
  } else if (Array.isArray(record.tools)) {
    for (const value of record.tools) if (isParsedTool(value)) tools.push(value)
  }
  return { parsed: true, value: { tools }, errors: readDescribeErrors(record.errors) }
}

/** Whether a JSON value looks like one tool entry of a describe response. */
function isParsedTool(value: unknown): value is ParsedTool {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return typeof record.name === 'string' || record.inputSchema !== undefined || record.description !== undefined
}

/** Turn an `errors` object into a list, keeping the engine's message verbatim. */
function readDescribeErrors(value: unknown): DescribeErrors {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return []
  return Object.entries(value as Record<string, unknown>)
    .filter(([, message]) => typeof message === 'string')
    .map(([name, message]) => ({ name, message: message as string }))
}

/**
 * Shrink one "not found" message from `describe_toolsets`.
 *
 * The engine appends the entire catalogue to that message ("… not found. Available toolsets:
 * a, b, c …"), which is ~4.8 KB here — feeding it to the model is the exact context flooding this
 * plugin exists to avoid, and it duplicates `ue_list_toolsets`. The prefix (the part that names the
 * problem) is kept verbatim, the catalogue is replaced by its size, and the result is capped.
 */
export function summarizeToolsetError(message: string): { message: string; availableToolsetCount?: number } {
  const marker = ' Available toolsets:'
  const index = message.indexOf(marker)
  let summarized = message
  let availableToolsetCount: number | undefined
  if (index >= 0) {
    const listed = message.slice(index + marker.length)
    availableToolsetCount = listed.split(',').map((entry) => entry.trim()).filter((entry) => entry.length > 0).length
    summarized = `${message.slice(0, index)} ${availableToolsetCount} toolsets are registered; use ue_list_toolsets (filter/offset/limit) to page through them instead of copying them here.`
  }
  if (summarized.length > 300) summarized = `${summarized.slice(0, 299)}…`
  return { message: summarized, ...(availableToolsetCount === undefined ? {} : { availableToolsetCount }) }
}

/** Normalise a `.uproject` path for comparison: separators unified, case-insensitive. */
function normalizeProjectPath(path: string | undefined): string | undefined {
  if (path === undefined || path.length === 0) return undefined
  return path.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

/**
 * The `project` slice of `ue_status`: what the .uproject *says*, never what it implies.
 * `explicitlyDisabled` is the only actionable field; `notDeclared` is informational because UE
 * enables such a plugin by descriptor default or dependency (ProjectManager.cpp).
 */
function projectPayload(project: ProjectReport): Record<string, unknown> {
  return {
    ...(project.uprojectPath === undefined ? {} : { uprojectPath: project.uprojectPath }),
    ...(project.projectDir === undefined ? {} : { projectDir: project.projectDir }),
    declared: project.declared,
    explicitlyDisabled: project.explicitlyDisabled,
    notDeclared: project.notDeclared,
  }
}

/**
 * The `mcpConfig` slice of `ue_status`: the MCP settings that apply to this editor, from the
 * highest-precedence layer that actually carries them, plus the engine's own default for anything
 * the ini layers leave unset. `autoStart` is the effective value and may be absent — the plugin
 * never guesses that the server is off.
 */
export function userIniFor(report: DiscoveryReport, engineVersion?: string): McpSettings | undefined {
  const major = engineVersion === undefined ? undefined : engineVersion.split('.').slice(0, 2).join('.')
  if (major !== undefined) {
    const match = report.userInis.find((entry) => entry.engineVersion === major)
    if (match !== undefined) return match
  }
  return report.userInis[0]
}

function configPayload(
  project: ProjectReport | undefined,
  report: DiscoveryReport,
  engineDefaults: McpSettings | undefined,
  engineVersion?: string,
): Record<string, unknown> | undefined {
  const projectConfig = project?.config.file === undefined ? undefined : project.config
  const layers = [projectConfig, userIniFor(report, engineVersion)].filter((layer): layer is McpSettings => layer !== undefined)
  const base = layers[0]
  if (base === undefined && engineDefaults === undefined) return undefined
  const effectiveAutoStart = layers.find((layer) => layer.autoStart !== undefined)?.autoStart
    ?? engineDefaults?.autoStart
  const autoStartSource = layers.find((layer) => layer.autoStart !== undefined)?.source
    ?? (engineDefaults === undefined || engineDefaults.autoStart === undefined ? undefined : engineDefaults.source)
  return {
    ...(base?.file === undefined ? {} : { file: base.file }),
    ...(base?.section === undefined ? {} : { section: base.section }),
    ...(base?.source === undefined ? {} : { source: base.source }),
    ...(effectiveAutoStart === undefined ? {} : { autoStart: effectiveAutoStart }),
    ...(autoStartSource === undefined ? {} : { autoStartSource }),
    ...(base?.port === undefined ? {} : { port: base.port }),
    ...(base?.urlPath === undefined ? {} : { urlPath: base.urlPath }),
    ...(base?.enableToolSearch === undefined ? {} : { enableToolSearch: base.enableToolSearch }),
    ...(base?.maximumProtocolVersion === undefined ? {} : { maximumProtocolVersion: base.maximumProtocolVersion }),
    ...(base?.dumpMediaToDisk === undefined ? {} : { dumpMediaToDisk: base.dumpMediaToDisk }),
    ...(engineDefaults?.file === undefined
      ? {}
      : {
          engineDefaults: {
            file: engineDefaults.file,
            ...(engineDefaults.autoStart === undefined ? {} : { autoStart: engineDefaults.autoStart }),
          },
        }),
  }
}

/** The `editorLog` slice of `ue_status`. */
function logPayload(project: ProjectReport): Record<string, unknown> {
  const { log } = project
  return {
    ...(log.file === undefined ? {} : { file: log.file }),
    ...(log.port === undefined ? {} : { port: log.port }),
    ...(log.urlPath === undefined ? {} : { urlPath: log.urlPath }),
    ...(log.mcpPortLine === undefined ? {} : { mcpPortLine: log.mcpPortLine }),
    ...(log.pluginMounted === undefined ? {} : { pluginMounted: log.pluginMounted }),
    ...(log.toolSearchMode === undefined ? {} : { toolSearchMode: log.toolSearchMode }),
    ...(log.metaToolCount === undefined ? {} : { metaToolCount: log.metaToolCount }),
    ...(log.toolsetCount === undefined ? {} : { toolsetCount: log.toolsetCount }),
    ...(log.adapterCount === undefined ? {} : { adapterCount: log.adapterCount }),
  }
}

/**
 * Actionable repair steps derived from the facts discovery collected.
 *
 * Deliberately silent about a plugin the .uproject does not mention: that is not evidence of a
 * missing plugin (see ProjectReport.notDeclared), and in 5.9 it is the normal state — both
 * `ModelContextProtocol` and `AllToolsets` are enabled by default. The only plugin claim worth
 * making is the live one: an endpoint that answers but serves no EditorToolset toolset.
 */
function suggestionsFor(
  report: DiscoveryReport,
  connected: boolean,
  live?: LiveCapabilities,
  effectiveAutoStart?: boolean,
): string[] {
  const suggestions: string[] = []
  if (!connected) {
    suggestions.push('Start the UE 5.9 editor with the project you want to drive; 5.9 enables ModelContextProtocol and AllToolsets by default, so no .uproject change is needed.')
  }
  for (const project of report.projects) {
    const label = project.uprojectPath ?? project.projectDir ?? 'project'
    if (project.explicitlyDisabled.length > 0) {
      suggestions.push(
        `${label}: ${project.explicitlyDisabled.join(', ')} is written with "Enabled": false in the .uproject. Set it to true and restart the editor.`,
      )
    }
    if (project.config.autoStart === false) {
      suggestions.push(
        `${label}: bAutoStartServer=False is set under [/Script/ModelContextProtocol.ModelContextProtocolSettings], so the MCP server does not start by itself. Remove it or launch the editor with -ModelContextProtocolStartServer.`,
      )
    }
    // A log that never mentions the module is not evidence of a problem: it can be from a session
    // that predates the plugin, or have rotated. `editorLog.pluginMounted` reports the fact; only a
    // live observation (below) or an explicit ini/.uproject value produces a suggestion.
  }
  if (effectiveAutoStart === false) {
    suggestions.push('The MCP server is explicitly disabled (bAutoStartServer=False) in the ini layers that apply, so it will not start without -ModelContextProtocolStartServer.')
  }
  if (connected && live !== undefined && live.toolsetCount === 0) {
    suggestions.push(
      'The endpoint answers but reports no toolsets at all: the toolset registry is empty. Check that ToolsetRegistry loaded in this editor session (editor log, category LogToolsetRegistry).',
    )
  } else if (connected && live !== undefined && live.hasEditorToolset === false) {
    const observed = live.namespaces.slice(0, 8).map((entry) => `${entry.name} (${entry.count})`).join(', ')
    suggestions.push(
      `The endpoint answers but serves no EditorToolset toolset (${live.toolsetCount} toolset(s); namespaces seen: ${observed}). Enable EditorToolset for this project and restart the editor.`,
    )
  }
  if (report.candidates.length > 0 && !connected) {
    suggestions.push(`Probed ${report.candidates.length} endpoint candidate(s); see attempts for the per-endpoint failure class.`)
  }
  return suggestions
}

/**
 * The project that produced a connected endpoint, or undefined when nothing explains it.
 *
 * 5.9 makes this exact instead of heuristic: `initialize._meta` carries the editor's own
 * `projectFile`, so the owner is whichever discovered project has that `.uproject`. The port match
 * remains as a fallback for an engine build without the `_meta` block. Attributing a *different*
 * project's `.uproject` to the connection would misreport plugin state, which is what the port
 * fallback alone used to do.
 */
export function projectForEndpoint(
  report: DiscoveryReport,
  endpoint: UeEndpoint,
  instance?: UeInstanceMeta,
): ProjectReport | undefined {
  const reported = normalizeProjectPath(instance?.projectFile)
  if (reported !== undefined) {
    const match = report.projects.find((project) => normalizeProjectPath(project.uprojectPath) === reported)
    if (match !== undefined) return match
  }
  return report.projects.find((project) => project.log.port === endpoint.port || project.config.port === endpoint.port)
}

/** Shape of the `ue_status` payload; kept next to the schema so they cannot drift. */
function statusPayload(input: {
  connected: boolean
  editor?: ConnectedEditor
  report: DiscoveryReport
  attempts: ProbeAttempt[]
  project?: ProjectReport
  live?: LiveCapabilities
  liveProblem?: ReturnType<typeof problemOf>
  engineDefaults?: McpSettings
  maxResultChars: number
  problem?: ReturnType<typeof problemOf>
}): Record<string, unknown> {
  const { connected, editor, report, attempts, project, live, liveProblem, engineDefaults, maxResultChars, problem } = input
  const session = editor === undefined ? undefined : sessionOf(editor)
  const instance = session === undefined ? {} : readInstanceMeta(session.serverMeta)
  const toolNames = editor === undefined ? undefined : (editor as ConnectedEditor & { tools?: McpTool[] }).tools?.map((tool) => tool.name)
  const attributionNote = connected && editor !== undefined && project === undefined
    ? `No discovered project produced ${editor.endpoint.url} (source: ${editor.endpoint.source})${instance.projectFile === undefined ? '' : `, and ${instance.projectFile} could not be read`}, so no project-level configuration is attributed to this connection. Set projectPaths (or endpoint) to target one project.`
    : undefined
  const notes = [...report.notes]
  if (attributionNote !== undefined) notes.push(attributionNote)
  if (liveProblem !== undefined) {
    notes.push(`Live toolset inventory unavailable (${liveProblem.code}): ${liveProblem.message}`)
  }
  const instructions = session?.instructions
  const boundedInstructions = instructions === undefined ? undefined : boundText(instructions, maxResultChars)
  const config = configPayload(project, report, engineDefaults, instance.engineVersion)
  const autoStart = config === undefined ? undefined : (config.autoStart as boolean | undefined)
  const serverName = session?.serverInfo.name
  const serverVersion = session?.serverInfo.version
  return {
    connected,
    pluginVersion: PLUGIN_VERSION,
    ...(editor === undefined
      ? {}
      : {
          endpoint: editor.endpoint.url,
          port: editor.endpoint.port,
          path: editor.endpoint.path,
          source: editor.endpoint.source,
          protocolVersion: session?.protocolVersion ?? editor.session.protocolVersion,
          ...(serverName === undefined ? {} : { serverName }),
          ...(serverVersion === undefined ? {} : { serverVersion }),
          ...(session === undefined ? {} : { sessionId: session.sessionId }),
          ...(instance.engineVersion === undefined ? {} : { engineVersion: instance.engineVersion }),
          ...(instance.engineBranch === undefined ? {} : { engineBranch: instance.engineBranch }),
          ...(instance.engineChangelist === undefined ? {} : { engineChangelist: instance.engineChangelist }),
          ...(instance.instanceId === undefined ? {} : { instanceId: instance.instanceId }),
          ...(instance.processId === undefined ? {} : { processId: instance.processId }),
          ...(instance.projectName === undefined ? {} : { projectName: instance.projectName }),
          ...(instance.projectFile === undefined ? {} : { projectFile: instance.projectFile }),
          ...(instance.projectDirectory === undefined ? {} : { projectDirectory: instance.projectDirectory }),
        }),
    ...(boundedInstructions === undefined
      ? {}
      : {
          instructions: boundedInstructions.text,
          ...(boundedInstructions.truncated ? { instructionsTruncated: true } : {}),
        }),
    ...(toolNames === undefined ? {} : { toolCount: toolNames.length, tools: toolNames }),
    ...(live === undefined
      ? {}
      : {
          live: {
            toolsetCount: live.toolsetCount,
            hasEditorToolset: live.hasEditorToolset,
            namespaces: live.namespaces,
            ...(live.namespacesTruncated ? { namespacesTruncated: true } : {}),
            toolsetsSample: live.toolsets.slice(0, 12).map((entry) => entry.name),
          },
        }),
    ...(project === undefined ? {} : { project: projectPayload(project) }),
    ...(config === undefined ? {} : { mcpConfig: config }),
    ...(project === undefined ? {} : { editorLog: logPayload(project) }),
    attempts: attempts.map((attempt) => ({ ...attempt })),
    notes,
    suggestions: suggestionsFor(report, connected, live, autoStart),
    ...(problem === undefined ? {} : { problem }),
  }
}

/** Read `arguments` from a tool call, accepting an object only. */
function readArguments(value: unknown): Record<string, unknown> | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('`arguments` must be a JSON object of the tool\'s own parameters')
  }
  return value as Record<string, unknown>
}

/** Read a string array argument, trimming entries and rejecting anything else. */
function readNameList(value: unknown, field: string, min: number, max: number): string[] {
  if (!Array.isArray(value)) throw new Error(`${field} must be an array of ${min}-${max} tool names`)
  const names = value.map((entry) => (typeof entry === 'string' ? entry.trim() : '')).filter((entry) => entry.length > 0)
  if (names.length < min) throw new Error(`${field} must contain at least ${min} name(s); nothing was sent to the editor`)
  if (names.length > max) throw new Error(`${field} accepts at most ${max} names per call (got ${names.length}); split the request`)
  return names
}

/** Read an integer argument clamped to a range, falling back to `fallback`. */
function readInteger(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(Math.max(Math.trunc(value), min), max)
}

/** Read the `accessMode` annotation of a tool entry (`read` / `write`), if present. */
function accessModeOf(annotations: Record<string, JsonValue> | undefined): string | undefined {
  const value = annotations?.accessMode
  return typeof value === 'string' ? value : undefined
}

/**
 * The session in force right now.
 *
 * `ConnectedEditor.session` is a snapshot taken at connect time; when the client re-handshakes on
 * its own (the engine forgot the session after a restart, see `session_expired`), it installs a new
 * `McpSession` internally. Reporting the snapshot would then show a session id the engine has
 * already dropped — a misleading "fact" — so the client's live session wins.
 */
function sessionOf(editor: ConnectedEditor): ConnectedEditor['session'] {
  return editor.client.currentSession ?? editor.session
}

/**
 * Describe the non-text content blocks of a tool result without inlining their payload.
 * A media block can carry hundreds of KB of base64; the model only needs to know what came back.
 */
function summarizeContentBlocks(blocks: JsonValue[]): Array<{ type: string; mimeType?: string; bytes?: number }> {
  const summarized: Array<{ type: string; mimeType?: string; bytes?: number }> = []
  for (const block of blocks) {
    if (block === null || typeof block !== 'object' || Array.isArray(block)) continue
    const record = block as Record<string, JsonValue>
    const type = typeof record.type === 'string' ? record.type : 'unknown'
    const mimeType = typeof record.mimeType === 'string' ? record.mimeType : undefined
    const bytes = typeof record.data === 'string' ? decodedBase64Bytes(record.data) : undefined
    summarized.push({ type, ...(mimeType === undefined ? {} : { mimeType }), ...(bytes === undefined ? {} : { bytes }) })
  }
  return summarized
}

/** Decoded byte length of a base64 string, without decoding it. */
function decodedBase64Bytes(base64: string): number {
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0
  return Math.max(0, Math.floor((base64.length * 3) / 4) - padding)
}

/** Build every tool definition against one bridge instance. */
export function createToolDefinitions(
  bridge: UeBridge,
  options: { maxResultChars: number; mirroredNames?: () => string[] },
): ToolDefinition[] {
  // Only `ue_call`, `ue_status` instructions and the raw fallbacks use this cap.
  const bound = (text: string) => boundText(text, options.maxResultChars)

  /** Read `editable` facts about the project behind the current connection. */
  async function projectOf(editor: ConnectedEditor): Promise<ProjectReport | undefined> {
    const instance = readInstanceMeta(sessionOf(editor).serverMeta)
    const discovered = projectForEndpoint(editor.report, editor.endpoint, instance)
    if (discovered !== undefined) return discovered
    // Discovery scans a bounded set of roots, so a project living elsewhere is not necessarily
    // undiscovered: the editor itself just told us where it is.
    if (instance.projectFile === undefined) return undefined
    return inspectProjectByUproject(instance.projectFile).catch(() => undefined)
  }

  const status = defineTool({
    name: 'ue_status',
    description:
      'Report whether a Unreal Engine 5.9 editor MCP endpoint is reachable, which endpoint it is, which engine instance and project it belongs to, and what a broken setup is missing. Use it first in a UE session, and again after starting or restarting the editor.',
    parameters: objectSchema(
      {
        refresh: {
          type: 'boolean',
          description: 'Re-discover the endpoint instead of reusing the cached connection. Set it after restarting the editor; the port can change.',
        },
      },
    ),
    output: {
      schema: objectSchema(
        {
          connected: { type: 'boolean' },
          pluginVersion: { type: 'string' },
          endpoint: { type: 'string' },
          port: { type: 'integer' },
          path: { type: 'string' },
          source: { type: 'string' },
          protocolVersion: { type: 'string' },
          serverName: { type: 'string' },
          serverVersion: { type: 'string' },
          sessionId: { type: 'string' },
          engineVersion: { type: 'string' },
          engineBranch: { type: 'string' },
          engineChangelist: { type: 'integer' },
          instanceId: { type: 'string' },
          processId: { type: 'integer' },
          projectName: { type: 'string' },
          projectFile: { type: 'string' },
          projectDirectory: { type: 'string' },
          instructions: { type: 'string' },
          instructionsTruncated: { type: 'boolean' },
          toolCount: { type: 'integer' },
          tools: { type: 'array', items: { type: 'string' } },
          project: { type: 'object', additionalProperties: true },
          live: { type: 'object', additionalProperties: true },
          mcpConfig: { type: 'object', additionalProperties: true },
          editorLog: { type: 'object', additionalProperties: true },
          attempts: { type: 'array', items: { type: 'object', additionalProperties: true } },
          suggestions: { type: 'array', items: { type: 'string' } },
          notes: { type: 'array', items: { type: 'string' } },
          problem: { type: 'object', additionalProperties: true },
        },
        ['connected', 'suggestions', 'attempts'],
      ),
      render: (_args, value) => {
        const payload = value as {
          connected?: boolean
          endpoint?: string
          serverVersion?: string
          toolCount?: number
          live?: { toolsetCount?: number }
          projectName?: string
          problem?: { message?: string }
        }
        if (payload.connected !== true) {
          return textOfValue(`UE editor not reachable${payload.problem?.message === undefined ? '' : `: ${payload.problem.message}`}`, value)
        }
        const head = `UE ${payload.serverVersion ?? 'editor'} connected at ${payload.endpoint}`
          + `${payload.projectName === undefined ? '' : ` (project ${payload.projectName})`}`
          + `: ${payload.toolCount ?? 0} tool(s) advertised, ${payload.live?.toolsetCount ?? 0} toolset(s) served`
        return textOfValue(head, value)
      },
      presentationMeta: (_args, value) => ({ connected: (value as { connected?: boolean }).connected === true }),
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const signal = exec.signal ?? new AbortController().signal
      if (args.refresh === true) bridge.invalidate()
      try {
        const { editor, value: tools } = await bridge.call(signal, exec.agent, (live) => live.client.listTools())
        bridge.afterToolsListed(tools)
        const enriched = { ...editor, tools } as ConnectedEditor & { tools: McpTool[] }
        const instance = readInstanceMeta(sessionOf(enriched).serverMeta)
        // Ask the editor what it actually serves. This is the fact that replaces guessing plugin
        // state from the .uproject: an endpoint can answer perfectly while exposing no editor tools
        // at all. A failure here must not fail ue_status, so it is advisory only.
        let live: LiveCapabilities | undefined
        let liveProblem: ReturnType<typeof problemOf> | undefined
        try {
          const listed = await bridge.call(signal, exec.agent, (session) => session.client.callTool('list_toolsets', {}))
          if (listed.value.isError) liveProblem = { code: 'ue_tool_error', message: bound(listed.value.text).text }
          else live = summarizeToolsets(listed.value.text)
        } catch (error) {
          liveProblem = problemOf(error)
        }
        // The engine's own default decides whether an unset bAutoStartServer means "off"; read it
        // only when the connected editor reported where its engine lives.
        const engineDefaults = instance.engineDirectory === undefined
          ? undefined
          : await readEngineDefaults(instance.engineDirectory).catch(() => undefined)
        const project = await projectOf(enriched)
        return statusPayload({
          connected: true,
          editor: enriched,
          report: editor.report,
          attempts: editor.attempts,
          ...(project === undefined ? {} : { project }),
          ...(live === undefined ? {} : { live }),
          ...(liveProblem === undefined ? {} : { liveProblem }),
          ...(engineDefaults === undefined ? {} : { engineDefaults }),
          maxResultChars: options.maxResultChars,
        })
      } catch (error) {
        const report = await bridge.discover(signal, exec.agent).catch(() => ({ candidates: [], projects: [], userInis: [], notes: [] }))
        return statusPayload({
          connected: false,
          report,
          attempts: ((error as { attempts?: ProbeAttempt[] }).attempts) ?? [],
          ...(report.projects[0] === undefined ? {} : { project: report.projects[0] }),
          maxResultChars: options.maxResultChars,
          problem: problemOf(error),
        })
      }
    },
    presentCall: () => ({ card: 'generic', title: 'Unreal Engine status', kind: 'other' }),
  })

  const listTools = defineTool({
    name: 'ue_list_tools',
    description:
      'List the tools the running UE 5.9 editor currently advertises through tools/list. With tool search enabled (the engine default) this is exactly the four meta-tools, and `ue_list_toolsets` is the useful next step; with tool search disabled it lists every toolset tool, so schemas are omitted unless `include_schemas` is set.',
    parameters: objectSchema({
      include_schemas: {
        type: 'boolean',
        description: 'Also return each tool\'s inputSchema. Default false: with tool search disabled the editor advertises hundreds of tools and their schemas do not fit in a turn.',
      },
    }),
    output: {
      schema: objectSchema(
        {
          ok: { type: 'boolean' },
          toolCount: { type: 'integer' },
          toolSearchMode: { type: 'boolean' },
          metaToolCount: { type: 'integer' },
          nativeToolCount: { type: 'integer' },
          tools: { type: 'array', items: { type: 'object', additionalProperties: true } },
          mirrored: { type: 'array', items: { type: 'string' } },
          note: { type: 'string' },
          problem: { type: 'object', additionalProperties: true },
        },
        ['ok'],
      ),
      render: (_args, value) => {
        const payload = value as { ok?: boolean; toolCount?: number; toolSearchMode?: boolean; nativeToolCount?: number; problem?: { message?: string } }
        if (payload.ok !== true) return textOfValue(`tools/list failed: ${payload.problem?.message ?? 'unknown error'}`, value)
        const head = payload.toolSearchMode === true
          ? `editor advertises ${payload.toolCount ?? 0} tool(s): tool search is on, so only the meta-tools are listed`
          : `editor advertises ${payload.toolCount ?? 0} tool(s), ${payload.nativeToolCount ?? 0} of them native editor tools`
        return textOfValue(head, value)
      },
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const signal = exec.signal ?? new AbortController().signal
      const includeSchemas = args.include_schemas === true
      try {
        const { value: tools } = await bridge.call(signal, exec.agent, (live) => live.client.listTools())
        bridge.afterToolsListed(tools)
        const nativeTools = tools.filter((tool) => !META_TOOL_NAMES.has(tool.name))
        const metaToolCount = tools.filter((tool) => META_TOOL_NAMES.has(tool.name)).length
        const toolSearchMode = metaToolCount === META_TOOL_COUNT && nativeTools.length === 0
        return {
          ok: true,
          toolCount: tools.length,
          toolSearchMode,
          metaToolCount,
          nativeToolCount: nativeTools.length,
          tools: tools.map((tool) => ({
            name: tool.name,
            ...(tool.description === undefined ? {} : { description: tool.description }),
            ...(tool.annotations === undefined ? {} : { annotations: tool.annotations }),
            hasInputSchema: tool.inputSchema !== undefined,
            ...(includeSchemas && tool.inputSchema !== undefined ? { inputSchema: tool.inputSchema } : {}),
          })),
          mirrored: options.mirroredNames === undefined ? [] : options.mirroredNames(),
          note: toolSearchMode
            ? `Tool search is on (the 5.9 default): tools/list advertises only ${metaToolCount} meta-tools. Use ue_list_toolsets → ue_describe_toolsets → ue_describe_tools → ue_call to reach editor tools.`
            : `${nativeTools.length} native editor tool(s) are advertised (tool search is off). They are all reachable through ue_call${includeSchemas ? '' : '; pass include_schemas: true to see their input schemas'}.`,
        }
      } catch (error) {
        return { ok: false, problem: problemOf(error) }
      }
    },
  })

  const listToolsets = defineTool({
    name: 'ue_list_toolsets',
    description:
      'List the editor toolsets the running UE 5.9 editor offers (a stock 5.9 install has ~120, across 60+ namespaces). Filter and page through them, then use `ue_describe_toolsets` to read one toolset\'s tools. Start here to find the toolset and tool names that `ue_call` needs.',
    parameters: objectSchema({
      filter: {
        type: 'string',
        description: 'Case-insensitive substring matched against toolset names and descriptions, for example "log" or "Blueprint".',
      },
      offset: {
        type: 'integer',
        description: 'Zero-based index of the first toolset to return. Defaults to 0; use `nextOffset` from the previous page.',
      },
      limit: {
        type: 'integer',
        description: 'Page size, 1-120. Defaults to 30.',
      },
      include_descriptions: {
        type: 'boolean',
        description: 'Include a description per toolset, truncated to 160 characters. Default true; set false for a compact name list.',
      },
      refresh: {
        type: 'boolean',
        description: 'Re-discover the endpoint first. Only needed after the editor restarted on a different port.',
      },
    }),
    output: {
      schema: objectSchema(
        {
          ok: { type: 'boolean' },
          toolsetCount: { type: 'integer' },
          matchedCount: { type: 'integer' },
          returned: { type: 'integer' },
          offset: { type: 'integer' },
          limit: { type: 'integer' },
          nextOffset: { type: 'integer' },
          namespaces: { type: 'array', items: { type: 'object', additionalProperties: true } },
          namespacesTruncated: { type: 'boolean' },
          toolsets: { type: 'array', items: { type: 'object', additionalProperties: true } },
          text: { type: 'string' },
          truncated: { type: 'boolean' },
          note: { type: 'string' },
          problem: { type: 'object', additionalProperties: true },
        },
        ['ok'],
      ),
      render: (_args, value) => {
        const payload = value as {
          ok?: boolean
          toolsetCount?: number
          matchedCount?: number
          returned?: number
          nextOffset?: number
          namespaces?: Array<{ name?: string; count?: number }>
          toolsets?: Array<{ name?: string; description?: string }>
          note?: string
          problem?: { message?: string }
        }
        if (payload.ok !== true) return textOfValue(`toolset listing failed: ${payload.problem?.message ?? 'unknown error'}`, value)
        const namespaceLine = (payload.namespaces ?? []).slice(0, 10).map((entry) => `${entry.name}(${entry.count})`).join(' ')
        const head = `UE 5.9 toolsets: ${payload.toolsetCount ?? 0} total, ${payload.matchedCount ?? 0} matched, showing ${payload.returned ?? 0}`
        const lines = (payload.toolsets ?? []).map((entry) => `- ${entry.name ?? ''}${entry.description === undefined ? '' : `: ${entry.description}`}`)
        const tail = [namespaceLine.length === 0 ? '' : `namespaces: ${namespaceLine}`, payload.note ?? ''].filter((line) => line.length > 0).join('\n')
        return [{ type: 'text', text: `${head}\n${lines.join('\n')}\n${tail}` }]
      },
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const signal = exec.signal ?? new AbortController().signal
      if (args.refresh === true) bridge.invalidate()
      const filter = typeof args.filter === 'string' && args.filter.trim().length > 0 ? args.filter.trim().toLowerCase() : undefined
      const includeDescriptions = args.include_descriptions !== false
      try {
        const { value: result } = await bridge.call(signal, exec.agent, (live) => live.client.callTool('list_toolsets', {}))
        if (result.isError) return { ok: false, text: result.text, problem: { code: 'ue_tool_error', message: result.text } }
        const catalog = parseToolsetCatalog(result.text)
        if (catalog.length === 0) {
          // The engine answered with something this parser does not recognise. Hand back the raw
          // text (bounded) and say so, rather than reporting an empty catalogue as a fact.
          const bounded = bound(result.text)
          return {
            ok: true,
            toolsetCount: 0,
            matchedCount: 0,
            returned: 0,
            offset: 0,
            limit: 0,
            namespaces: [],
            toolsets: [],
            text: bounded.text,
            truncated: bounded.truncated,
            note: 'The editor answered list_toolsets with text this bridge could not parse; the raw payload is shown instead.',
          }
        }
        const matched = filter === undefined
          ? catalog
          : catalog.filter((entry) => entry.name.toLowerCase().includes(filter) || (entry.description ?? '').toLowerCase().includes(filter))
        const total = matched.length
        const offset = Math.min(readInteger(args.offset, 0, 0, Math.max(total - 1, 0)), Math.max(total - 1, 0))
        const limit = readInteger(args.limit, 30, 1, 120)
        const page = matched.slice(offset, offset + limit)
        const nextOffset = offset + page.length < total ? offset + page.length : undefined
        const { namespaces, truncated } = namespaceCounts(matched)
        return {
          ok: true,
          toolsetCount: catalog.length,
          matchedCount: total,
          returned: page.length,
          offset,
          limit,
          ...(nextOffset === undefined ? {} : { nextOffset }),
          namespaces,
          ...(truncated ? { namespacesTruncated: true } : {}),
          toolsets: page.map((entry) => ({
            name: entry.name,
            ...(includeDescriptions ? clipDescription(entry.description, TOOLSET_DESCRIPTION_LIMIT) : {}),
          })),
          note: nextOffset === undefined
            ? 'Pass a toolset name to ue_describe_toolsets to read its tools.'
            : `Next page: offset=${nextOffset}. Use filter to narrow the list instead of paging through it.`,
        }
      } catch (error) {
        return { ok: false, problem: problemOf(error) }
      }
    },
  })

  const describeToolsets = defineTool({
    name: 'ue_describe_toolsets',
    description:
      'List the tools of one or more UE 5.9 toolsets, with each tool\'s read/write annotation. One call can name up to 20 toolsets; the tools are returned as one paged list, defaulting to 20 names per page. Use `ue_describe_tools` to read a tool\'s full input/output schema.',
    parameters: objectSchema(
      {
        toolset_names: {
          type: 'array',
          items: { type: 'string' },
          description: 'Exact toolset names, 1-20, for example ["Engine.LogSubsystem"], as reported by ue_list_toolsets.',
        },
        offset: {
          type: 'integer',
          description: 'Zero-based index of the first tool to return across all requested toolsets. Defaults to 0; use `nextOffset` from the previous page.',
        },
        limit: {
          type: 'integer',
          description: 'Page size, 1-100. Defaults to 20.',
        },
      },
      ['toolset_names'],
    ),
    output: {
      schema: objectSchema(
        {
          ok: { type: 'boolean' },
          requested: { type: 'array', items: { type: 'string' } },
          toolsets: { type: 'array', items: { type: 'object', additionalProperties: true } },
          tools: { type: 'array', items: { type: 'object', additionalProperties: true } },
          toolCount: { type: 'integer' },
          offset: { type: 'integer' },
          limit: { type: 'integer' },
          nextOffset: { type: 'integer' },
          errors: { type: 'array', items: { type: 'object', additionalProperties: true } },
          note: { type: 'string' },
          text: { type: 'string' },
          truncated: { type: 'boolean' },
          problem: { type: 'object', additionalProperties: true },
        },
        ['ok'],
      ),
      render: (_args, value) => {
        const payload = value as {
          ok?: boolean
          toolsets?: Array<{ name?: string; toolCount?: number }>
          tools?: Array<{ toolset?: string; name?: string; description?: string; accessMode?: string }>
          errors?: Array<{ name?: string; message?: string }>
          offset?: number
          nextOffset?: number
          note?: string
          problem?: { message?: string }
          text?: string
        }
        if (payload.ok !== true) {
          const errors = (payload.errors ?? []).map((entry) => `${entry.name ?? '?'}: ${entry.message ?? ''}`).join('; ')
          return [{ type: 'text', text: `describe_toolsets failed: ${errors.length > 0 ? errors : payload.problem?.message ?? 'unknown error'}` }]
        }
        if (payload.tools === undefined) return textOfValue('describe_toolsets returned raw text', value)
        const header = (payload.toolsets ?? []).map((entry) => `${entry.name} (${entry.toolCount ?? 0})`).join(', ')
        const lines = payload.tools.map((entry) => {
          const bare = typeof entry.name === 'string' ? entry.name.split('.').pop() ?? entry.name : '?'
          const mode = entry.accessMode === undefined ? '' : ` [${entry.accessMode}]`
          return `- ${bare}${mode}${entry.description === undefined ? '' : `: ${entry.description}`}`
        })
        const footer = [
          payload.nextOffset === undefined ? '' : `Next page: offset=${payload.nextOffset}.`,
          ...(payload.errors ?? []).map((entry) => `error ${entry.name}: ${entry.message}`),
          payload.note ?? '',
        ].filter((line) => line.length > 0).join('\n')
        return [{ type: 'text', text: `${header}\n${lines.join('\n')}\n${footer}` }]
      },
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const signal = exec.signal ?? new AbortController().signal
      const requested = readNameList(args.toolset_names, 'toolset_names', 1, 20)
      try {
        const { value: result } = await bridge.call(signal, exec.agent, (live) =>
          live.client.callTool('describe_toolsets', { toolset_names: requested }))
        if (result.isError) {
          return { ok: false, requested, errors: [{ name: requested.join(', '), message: result.text }], problem: { code: 'ue_tool_error', message: result.text } }
        }
        const parsed = parseDescribeToolsetsResponse(result.text)
        const errors = parsed.errors.map((entry) => ({ name: entry.name, ...summarizeToolsetError(entry.message) }))
        if (!parsed.parsed) {
          const bounded = bound(result.text)
          return {
            ok: true,
            requested,
            toolsets: [],
            tools: [],
            toolCount: 0,
            offset: 0,
            limit: 0,
            errors,
            text: bounded.text,
            truncated: bounded.truncated,
            note: 'The editor did not return the documented {toolsets, errors} JSON; the raw text is shown instead.',
          }
        }
        const found = parsed.value?.toolsets ?? []
        // Flatten in request order so a page boundary is predictable for the caller.
        const ordered = requested
          .map((name) => found.find((entry) => entry.name === name))
          .filter((entry): entry is ParsedToolset => entry !== undefined)
        const flat = ordered.flatMap((toolset) => toolset.tools.map((tool) => ({ toolset: toolset.name, tool })))
        const total = flat.length
        const offset = Math.min(readInteger(args.offset, 0, 0, Math.max(total - 1, 0)), Math.max(total - 1, 0))
        const limit = readInteger(args.limit, 20, 1, 100)
        const page = flat.slice(offset, offset + limit)
        const nextOffset = offset + page.length < total ? offset + page.length : undefined
        return {
          ok: ordered.length > 0,
          requested,
          toolsets: ordered.map((toolset) => ({
            name: toolset.name,
            ...(toolset.version === undefined ? {} : { version: toolset.version }),
            ...clipDescription(toolset.description, DESCRIBED_TOOL_DESCRIPTION_LIMIT),
            toolCount: toolset.tools.length,
          })),
          tools: page.map((entry) => {
            const accessMode = accessModeOf(entry.tool.annotations)
            return {
              toolset: entry.toolset,
              name: entry.tool.name,
              ...clipDescription(entry.tool.description, DESCRIBED_TOOL_DESCRIPTION_LIMIT),
              ...(accessMode === undefined ? {} : { accessMode }),
            }
          }),
          toolCount: total,
          offset,
          limit,
          ...(nextOffset === undefined ? {} : { nextOffset }),
          errors,
          ...(ordered.length === 0
            ? { note: 'None of the requested toolsets was found. Check the exact name with ue_list_toolsets (names are case-sensitive and dotted, e.g. Engine.LogSubsystem).' }
            : { note: 'Names and access modes only. Call ue_describe_tools with a fully qualified name (Toolset.Tool) for the complete input and output schema.' }),
        }
      } catch (error) {
        return { ok: false, requested, errors: [], problem: problemOf(error) }
      }
    },
  })

  const describeTools = defineTool({
    name: 'ue_describe_tools',
    description:
      'Return the complete input and output schema of up to 10 UE 5.9 editor tools. Schemas can be large (a big toolset tool is several KB), so ask only for the tools you are about to call.',
    parameters: objectSchema(
      {
        tool_names: {
          type: 'array',
          items: { type: 'string' },
          description: 'Qualified tool names, 1-10, in the form Toolset.Tool — for example ["Engine.LogSubsystem.GetLogEntries"]. Get the names from ue_describe_toolsets. A top-level tool name (e.g. "list_toolsets") also works.',
        },
      },
      ['tool_names'],
    ),
    output: {
      schema: objectSchema(
        {
          ok: { type: 'boolean' },
          tools: { type: 'array', items: { type: 'object', additionalProperties: true } },
          errors: { type: 'array', items: { type: 'object', additionalProperties: true } },
          note: { type: 'string' },
          problem: { type: 'object', additionalProperties: true },
        },
        ['ok'],
      ),
      render: (_args, value) => {
        const payload = value as {
          ok?: boolean
          tools?: Array<{ name?: string; description?: string; accessMode?: string; inputSchema?: unknown }>
          errors?: Array<{ name?: string; message?: string }>
          note?: string
          problem?: { message?: string }
        }
        if (payload.ok !== true) {
          const errors = (payload.errors ?? []).map((entry) => `${entry.name ?? '?'}: ${entry.message ?? ''}`).join('; ')
          return [{ type: 'text', text: `describe_tools failed: ${errors.length > 0 ? errors : payload.problem?.message ?? 'unknown error'}` }]
        }
        const blocks = (payload.tools ?? []).map((tool) => {
          const mode = tool.accessMode === undefined ? '' : ` [${tool.accessMode}]`
          const properties = (tool.inputSchema as { properties?: Record<string, unknown> } | undefined)?.properties
          const headers = properties === undefined ? '' : `\narguments: ${Object.keys(properties).join(', ')}`
          return `${tool.name}${mode}${headers}\n${JSON.stringify(tool, null, 2)}`
        })
        const footer = [payload.note ?? '', ...(payload.errors ?? []).map((entry) => `error ${entry.name}: ${entry.message}`)].filter((line) => line.length > 0).join('\n')
        return [{ type: 'text', text: `${blocks.join('\n\n')}\n\n${footer}` }]
      },
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const signal = exec.signal ?? new AbortController().signal
      const requested = readNameList(args.tool_names, 'tool_names', 1, 10)
      try {
        const { value: result } = await bridge.call(signal, exec.agent, (live) =>
          live.client.callTool('describe_tools', { tool_names: requested }))
        if (result.isError) {
          return { ok: false, tools: [], errors: [{ name: requested.join(', '), message: result.text }], problem: { code: 'ue_tool_error', message: result.text } }
        }
        const parsed = parseDescribeToolsResponse(result.text)
        if (!parsed.parsed) {
          return {
            ok: false,
            tools: [],
            errors: [],
            problem: {
              code: 'ue_protocol_error',
              message: 'The editor did not return the documented {tools, errors} JSON',
              detail: bound(result.text).text,
            },
          }
        }
        const found = parsed.value?.tools ?? []
        const notFound = parsed.errors.length > 0
        return {
          ok: found.length > 0,
          tools: found.map((tool) => {
            const accessMode = accessModeOf(tool.annotations)
            return {
              name: tool.name,
              ...(tool.description === undefined ? {} : { description: tool.description }),
              ...(accessMode === undefined ? {} : { accessMode }),
              ...(tool.annotations === undefined ? {} : { annotations: tool.annotations }),
              ...(tool.inputSchema === undefined ? {} : { inputSchema: tool.inputSchema }),
              ...(tool.outputSchema === undefined ? {} : { outputSchema: tool.outputSchema }),
            }
          }),
          errors: parsed.errors,
          ...(notFound
            ? { note: 'A toolset tool needs its fully qualified name (Toolset.Tool), for example Engine.LogSubsystem.GetLogEntries; a top-level tool uses its bare name. Get the exact names from ue_describe_toolsets.' }
            : {}),
        }
      } catch (error) {
        return { ok: false, tools: [], errors: [], problem: problemOf(error) }
      }
    },
  })

  const call = defineTool({
    name: 'ue_call',
    description:
      'Call one tool exposed by the UE 5.9 editor. Give `tool_name` alone to call a top-level tool, or add `toolset_name` to dispatch a toolset tool through the engine\'s call_tool. The editor\'s own failure text (including Python tracebacks) is returned unchanged.',
    parameters: objectSchema(
      {
        tool_name: {
          type: 'string',
          description: 'Tool name to invoke. For a toolset tool this is the bare name (for example GetLogEntries), or the qualified name together with toolset_name; for a top-level tool it is the advertised name (for example list_toolsets).',
        },
        toolset_name: {
          type: 'string',
          description: 'Optional toolset that owns the tool, for example Engine.LogSubsystem. Omit it for a top-level tool: an unknown name then comes back as the editor\'s own "Tool \'X\' not found".',
        },
        arguments: {
          type: 'object',
          additionalProperties: true,
          description: 'The tool\'s own parameters. Omit or use {} when the tool takes none; call ue_describe_tools to read the exact schema first.',
        },
        timeout_ms: {
          type: 'integer',
          description: 'Per-call timeout in milliseconds, 1000-600000. Raise it for compile/PIE/render work; the default comes from the plugin config (30000).',
        },
      },
      ['tool_name'],
    ),
    output: {
      schema: objectSchema(
        {
          ok: { type: 'boolean' },
          tool: { type: 'string' },
          toolset: { type: 'string' },
          isError: { type: 'boolean' },
          text: { type: 'string' },
          truncated: { type: 'boolean' },
          totalChars: { type: 'integer' },
          structured: {},
          contentBlocks: { type: 'array', items: { type: 'object', additionalProperties: true } },
          contentNote: { type: 'string' },
          blocked: { type: 'boolean' },
          blockReason: { type: 'string' },
          problem: { type: 'object', additionalProperties: true },
        },
        ['ok', 'tool'],
      ),
      render: (_args, value) => {
        const payload = value as {
          ok?: boolean
          tool?: string
          isError?: boolean
          text?: string
          truncated?: boolean
          blocked?: boolean
          blockReason?: string
          contentBlocks?: Array<{ type?: string; bytes?: number }>
          problem?: { message?: string; hint?: string }
        }
        if (payload.ok !== true) {
          const hint = payload.problem?.hint === undefined ? '' : `\n${payload.problem.hint}`
          return [{ type: 'text', text: `${payload.tool} did not run: ${payload.problem?.message ?? 'unknown error'}${hint}` }]
        }
        if (payload.blocked === true) {
          return [{ type: 'text', text: `${payload.tool} did not run: the editor is busy (${payload.blockReason ?? 'blocked'}). Nothing changed; retry when it is idle.\n${payload.text ?? ''}` }]
        }
        const head = `${payload.tool}${payload.isError === true ? ' returned an editor error' : ' succeeded'}${payload.truncated === true ? ' (output truncated)' : ''}`
        const media = (payload.contentBlocks ?? []).length === 0
          ? ''
          : `\n[${(payload.contentBlocks ?? []).map((block) => `${block.type}${block.bytes === undefined ? '' : ` ${block.bytes} bytes`}`).join(', ')}]`
        return [{ type: 'text', text: `${head}\n${payload.text ?? ''}${media}` }]
      },
    },
    presentCall: (args) => ({
      card: 'generic',
      title: `UE call ${typeof args.tool_name === 'string' ? args.tool_name : ''}`.trim(),
      kind: 'execute',
      rawInput: args,
    }),
    async execute(args, exec) {
      const signal = exec.signal ?? new AbortController().signal
      const requestedName = typeof args.tool_name === 'string' ? args.tool_name.trim() : ''
      if (requestedName.length === 0) throw new Error('tool_name must be a non-empty string')
      const requestedToolset = typeof args.toolset_name === 'string' && args.toolset_name.trim().length > 0
        ? args.toolset_name.trim()
        : undefined
      const bounded = (value: number): number => Math.min(Math.max(value, 1_000), 600_000)
      const timeoutMs = typeof args.timeout_ms === 'number' && Number.isFinite(args.timeout_ms)
        ? bounded(Math.trunc(args.timeout_ms))
        : undefined
      const toolArguments = readArguments(args.arguments) as Record<string, never> | undefined

      // Local name validation. The engine would answer these too, but with text that does not say
      // what to change ("Tool 'Engine.LogSubsystem.GetLogEntries' not found"), and a round trip is
      // not needed to notice a qualified name without its toolset.
      let toolName = requestedName
      let toolsetName = requestedToolset
      if (toolsetName !== undefined) {
        if (toolName.startsWith(`${toolsetName}.`)) toolName = toolName.slice(toolsetName.length + 1)
        if (toolName.includes('.')) {
          return {
            ok: false,
            tool: requestedName,
            toolset: toolsetName,
            problem: {
              code: 'bad_tool_name',
              message: `"${toolName}" still contains a dot after removing the "${toolsetName}." prefix`,
              hint: 'Pass the bare tool name in tool_name (e.g. GetLogEntries) and put the toolset in toolset_name (e.g. Engine.LogSubsystem).',
            },
          }
        }
      } else if (toolName.includes('.')) {
        return {
          ok: false,
          tool: toolName,
          problem: {
            code: 'bad_tool_name',
            message: `"${toolName}" looks like a toolset tool, but no toolset_name was given`,
            hint: 'Toolset tools are dispatched through toolset_name: pass toolset_name "Engine.LogSubsystem" with tool_name "GetLogEntries". Only top-level tools (call_tool, list_toolsets, …) are called by name alone.',
          },
        }
      }

      try {
        const { value: result } = await bridge.call(signal, exec.agent, async (live) => {
          if (toolsetName !== undefined) {
            return live.client.callTool(
              'call_tool',
              {
                toolset_name: toolsetName,
                tool_name: toolName,
                ...(toolArguments === undefined ? {} : { arguments: toolArguments }),
              },
              timeoutMs,
            )
          }
          // A meta-tool is addressable by name; a top-level tool in tool-search mode is not, so the
          // engine's own dispatcher is the fallback (it answers `Tool 'X' not found` as a tool-level
          // error instead of a -32602 protocol error). Direct first keeps the tool-search-off case —
          // where `call_tool` is not registered at all — working with a single round trip.
          if (META_TOOL_NAMES.has(toolName)) return live.client.callTool(toolName, toolArguments, timeoutMs)
          try {
            return await live.client.callTool(toolName, toolArguments, timeoutMs)
          } catch (error) {
            const code = (error as { code?: string }).code
            const message = (error as { message?: string }).message ?? ''
            if (code !== 'ue_rpc_error' || !message.startsWith('Unknown tool:')) throw error
            return live.client.callTool(
              'call_tool',
              { tool_name: toolName, ...(toolArguments === undefined ? {} : { arguments: toolArguments }) },
              timeoutMs,
            )
          }
        })
        const text = bound(result.text)
        const blockReason = result.isError ? blockedToolReason(result.text) : undefined
        const contentBlocks = summarizeContentBlocks(result.otherContent)
        return {
          ok: true,
          tool: toolName,
          ...(toolsetName === undefined ? {} : { toolset: toolsetName }),
          isError: result.isError,
          text: text.text,
          truncated: text.truncated,
          totalChars: text.totalChars,
          ...(result.structured === undefined ? {} : { structured: result.structured }),
          ...(contentBlocks.length === 0 ? {} : { contentBlocks }),
          ...(contentBlocks.length === 0
            ? {}
            : {
                contentNote: 'Non-text blocks are reported by type, MIME type and size only; their payload is never inlined. With bDumpMediaToDisk=True the editor also writes them under Saved/ModelContextProtocol of the project.',
              }),
          ...(blockReason === undefined ? {} : { blocked: true, blockReason }),
        }
      } catch (error) {
        return {
          ok: false,
          tool: toolName,
          ...(toolsetName === undefined ? {} : { toolset: toolsetName }),
          problem: problemOf(error),
        }
      }
    },
  })

  return [status, listTools, listToolsets, describeToolsets, describeTools, call]
}

/** Describe an endpoint for a diagnostic line. */
export function describeEndpoint(endpoint: UeEndpoint): string {
  return `${endpoint.url} (${endpoint.source})`
}
