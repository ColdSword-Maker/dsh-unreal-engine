#!/usr/bin/env node
/**
 * verify-ue.mjs — repeatable acceptance check for the UE 5.9 bridge.
 *
 * It exercises the same code path the DSH tools use: `dist/ue-endpoint.js` for discovery,
 * `dist/mcp-client.js` for the transport, and `dist/tools.js` — the actual tool definitions — for
 * every payload it inspects. A green run therefore means the plugin's transport, discovery, parsers,
 * paging and error classification all work against the editor that is running right now. The
 * DSH-side round trip (agent → tool → editor) is recorded separately in docs/verification.md.
 *
 * Usage:
 *   node scripts/verify-ue.mjs                                  # discover, then run every check
 *   node scripts/verify-ue.mjs --endpoint http://127.0.0.1:8000/mcp
 *   node scripts/verify-ue.mjs --project "D:\path\to\project" --json
 *
 * Exit codes: 0 all checks passed, 1 a check failed, 2 the editor was not reachable.
 */

import { connectToEditor, discoverEndpoints } from '../dist/ue-endpoint.js'
import { createToolDefinitions, parseToolsetCatalog } from '../dist/tools.js'

/** Parse `--flag value` and `--flag` arguments. */
function parseArgs(argv) {
  const args = { json: false }
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (token === '--json') { args.json = true; continue }
    if (!token.startsWith('--')) continue
    const key = token.slice(2)
    const value = argv[index + 1]
    if (value === undefined || value.startsWith('--')) continue
    args[key] = value
    index += 1
  }
  return args
}

const args = parseArgs(process.argv.slice(2))
const checks = []
let failed = 0

/** Record one named assertion. */
function check(label, ok, detail) {
  checks.push({ label, ok, ...(detail === undefined ? {} : { detail }) })
  if (!ok) failed += 1
  if (args.json !== true) console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${label}${detail === undefined ? '' : ` — ${detail}`}`)
}

/** The bare trailing name of a qualified tool (`Engine.LogSubsystem.GetLogEntries` → `GetLogEntries`). */
function bareName(qualified) {
  const parts = String(qualified).split('.')
  return parts[parts.length - 1]
}

/** Names of the four tool-search meta-tools 5.9 registers. */
const EXPECTED_META_TOOLS = ['call_tool', 'describe_tools', 'describe_toolsets', 'list_toolsets']

/**
 * The bridge the tool definitions need, backed by one real connection.
 * Deliberately thin: the script checks payloads, not the plugin's re-discovery policy.
 */
function createBridge(options) {
  let cached
  const connectOnce = async () => {
    cached ??= await connectToEditor({
      ...options,
      timeoutMs: 30000,
      clientName: 'dsh-unreal-engine-verify',
      clientVersion: '0.2.0',
    })
    return cached
  }
  return {
    connect: connectOnce,
    async call(_signal, _agent, operation) {
      const editor = await connectOnce()
      return { editor, value: await operation(editor) }
    },
    discover: () => discoverEndpoints(options),
    afterToolsListed() {},
    invalidate() { cached = undefined },
  }
}

async function main() {
  const options = {
    endpoint: args.endpoint,
    port: args.port === undefined ? undefined : Number(args.port),
    projectPaths: args.project === undefined ? [] : [args.project],
    extraPorts: [],
    env: process.env,
  }

  if (args.json !== true) {
    console.log('== discovery ==')
    const report = await discoverEndpoints(options)
    for (const candidate of report.candidates) {
      console.log(`  candidate ${candidate.url}  [${candidate.source}]${candidate.evidence === undefined ? '' : ` ${candidate.evidence}`}`)
    }
    for (const project of report.projects) {
      console.log(`  project   ${project.uprojectPath ?? project.projectDir}`)
      console.log(`            declared in .uproject: ${project.declared.join(', ') || 'none'}`)
      console.log(`            explicitly disabled: ${project.explicitlyDisabled.join(', ') || 'none'}`)
      console.log(`            not written in .uproject: ${project.notDeclared.join(', ') || 'none'} (absence is not "disabled")`)
      console.log(`            mcp ini: ${project.config.file ?? 'none'}  section=${project.config.section ?? 'none'} autoStart=${project.config.autoStart ?? 'unset'} port=${project.config.port ?? 'unset'}`)
      console.log(`            log: ${project.log.file ?? 'none'}  mcpPort=${project.log.port ?? 'unset'} toolSearch=${project.log.toolSearchMode ?? 'unset'} toolsets=${project.log.toolsetCount ?? 'unset'}`)
    }
    for (const userIni of report.userInis) {
      console.log(`  user ini  ${userIni.file}  engine=${userIni.engineVersion ?? '?'} section=${userIni.section ?? 'none'} autoStart=${userIni.autoStart ?? 'unset'} port=${userIni.port ?? 'unset'}`)
    }
    for (const note of report.notes) console.log(`  note      ${note}`)
    console.log('')
  }

  const bridge = createBridge(options)
  let editor
  try {
    editor = await bridge.connect()
  } catch (error) {
    console.error(`\nNO EDITOR: ${error?.code ?? 'error'}: ${error?.message ?? String(error)}`)
    if (error?.hint !== undefined) console.error(`hint: ${error.hint}`)
    if (error?.detail !== undefined) console.error(`detail: ${error.detail}`)
    process.exitCode = 2
    return
  }

  const definitions = new Map(createToolDefinitions(bridge, { maxResultChars: 8000 }).map((tool) => [tool.name, tool]))
  /** Run one real tool definition and return its payload. */
  const run = (name, toolArgs = {}) => {
    const definition = definitions.get(name)
    if (definition === undefined) throw new Error(`tool ${name} is not registered by createToolDefinitions`)
    return definition.execute(toolArgs, {})
  }

  const instanceMeta = editor.session.serverMeta?.['com.epicgames.unrealengine/instance']
  console.log(`== connected ==\n  ${editor.endpoint.url} [${editor.endpoint.source}] protocol=${editor.session.protocolVersion} server=${editor.session.serverInfo.name ?? '?'} ${editor.session.serverInfo.version ?? ''} sessionChars=${editor.session.sessionId.length}`)
  if (instanceMeta !== undefined) {
    console.log(`  engine=${instanceMeta.engineVersion} cl=${instanceMeta.engineChangelist} pid=${instanceMeta.processId} project=${instanceMeta.projectName}`)
  }
  console.log('')

  // 1. Handshake.
  check('initialize handshake returned a session id', editor.session.sessionId.length > 0, `${editor.session.sessionId.length} chars`)

  // 2. tools/list is exactly the four 5.9 meta-tools.
  const tools = await editor.client.listTools()
  const names = tools.map((tool) => tool.name)
  const exact = names.length === EXPECTED_META_TOOLS.length && EXPECTED_META_TOOLS.every((name) => names.includes(name))
  check('tools/list is exactly call_tool, describe_tools, describe_toolsets, list_toolsets', exact, names.join(', '))

  // 3. The catalogue itself: every name is a dotted identifier, every entry has a description.
  const listed = await editor.client.callTool('list_toolsets', {})
  const catalog = parseToolsetCatalog(listed.text)
  const identifier = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)+$/
  const badNames = catalog.filter((entry) => !identifier.test(entry.name)).map((entry) => entry.name)
  const missingDescription = catalog.filter((entry) => (entry.description ?? '').length === 0).length
  const longestDescription = catalog.reduce((max, entry) => Math.max(max, (entry.description ?? '').length), 0)
  const uniqueNames = new Set(catalog.map((entry) => entry.name)).size
  check('list_toolsets parses at least 100 toolsets', catalog.length >= 100, `${catalog.length} toolset(s), ${listed.text.length} chars of editor text`)
  check('every parsed toolset name is a dotted identifier', badNames.length === 0, badNames.length === 0 ? `${uniqueNames} unique names` : badNames.slice(0, 5).join(', '))
  check('every parsed toolset has a description (column-0 continuations folded)', missingDescription === 0, `${missingDescription} without description, longest ${longestDescription} chars`)

  // 4. One toolset, described without schemas: tools plus their read/write annotation.
  const described = await run('ue_describe_toolsets', { toolset_names: ['Engine.LogSubsystem'] })
  const logToolset = described.ok === true ? described.toolsets[0] : undefined
  const describedByName = new Map((described.tools ?? []).map((tool) => [bareName(tool.name), tool]))
  check(
    'ue_describe_toolsets(Engine.LogSubsystem) returns 4 tools',
    described.ok === true && logToolset?.toolCount === 4 && (described.tools ?? []).length === 4,
    `toolCount=${logToolset?.toolCount} page=${(described.tools ?? []).length}`,
  )
  check(
    'GetLogEntries is annotated read and SetVerbosity write',
    describedByName.get('GetLogEntries')?.accessMode === 'read' && describedByName.get('SetVerbosity')?.accessMode === 'write',
    `GetLogEntries=${describedByName.get('GetLogEntries')?.accessMode} SetVerbosity=${describedByName.get('SetVerbosity')?.accessMode}`,
  )

  // 5. One tool, with its complete schema.
  const schema = await run('ue_describe_tools', { tool_names: ['Engine.LogSubsystem.GetLogEntries'] })
  const getLogEntries = (schema.tools ?? [])[0]
  const properties = getLogEntries?.inputSchema?.properties ?? {}
  const inputDefaultsOk = properties.logCategory?.default === ''
    && properties.maxEntries?.default === 1000
    && properties.maxCharsPerEntry?.default === 2000
  const outputArrayOk = getLogEntries?.outputSchema?.properties?.returnValue?.type === 'array'
  check(
    'ue_describe_tools returns the complete GetLogEntries schema',
    schema.ok === true && inputDefaultsOk && outputArrayOk,
    `args=${Object.keys(properties).join(',')} returnValue=${getLogEntries?.outputSchema?.properties?.returnValue?.type} annotations=${JSON.stringify(getLogEntries?.annotations)}`,
  )

  // 6. A missing toolset: ok:false, a short message, and no copy of the whole catalogue.
  const missing = await run('ue_describe_toolsets', { toolset_names: ['Nope.Nope'] })
  const missingError = (missing.errors ?? [])[0]
  const message = missingError?.message ?? ''
  check(
    'ue_describe_toolsets(Nope.Nope) fails with a bounded, catalogue-free message',
    missing.ok === false
      && typeof message === 'string' && message.length > 0 && message.length < 400
      && message.includes('Nope.Nope')
      && !message.includes('SequencerScripting.MovieSceneSectionExtensions'),
    `${message.length} chars, availableToolsetCount=${missingError?.availableToolsetCount}: ${message.replace(/\s+/g, ' ').slice(0, 160)}`,
  )

  // 7. The real, side-effect-free editor call through call_tool.
  const called = await run('ue_call', {
    toolset_name: 'Engine.LogSubsystem',
    tool_name: 'GetLogEntries',
    arguments: { logCategory: 'LogModelContextProtocol', maxEntries: 2 },
  })
  const returnValue = called.structured?.returnValue
  check(
    'ue_call(Engine.LogSubsystem, GetLogEntries, maxEntries:2) returns 2 entries',
    called.ok === true && called.isError === false && Array.isArray(returnValue) && returnValue.length === 2,
    `isError=${called.isError} structured.returnValue.length=${Array.isArray(returnValue) ? returnValue.length : 'n/a'}`,
  )

  // 8. An unknown top-level tool: tool-level error, editor text verbatim.
  const unknown = await run('ue_call', { tool_name: 'NoSuchTool' })
  check(
    "ue_call(NoSuchTool) returns the editor's own error text",
    unknown.ok === true && unknown.isError === true && unknown.text === "Tool 'NoSuchTool' not found",
    JSON.stringify(unknown.text),
  )

  // 9. The status payload: instance identity from initialize._meta.
  const status = await run('ue_status')
  const changelist = typeof status.serverVersion === 'string' ? Number(String(status.serverVersion).split('-')[1]) : undefined
  check(
    'ue_status reports engine 5.9 identity, project file and live toolsets',
    status.connected === true
      && String(status.serverVersion ?? '').startsWith('5.9.')
      && status.engineChangelist === changelist
      && typeof status.instanceId === 'string' && status.instanceId.length > 0
      && typeof status.processId === 'number'
      && String(status.projectFile ?? '').toLowerCase().endsWith('.uproject')
      && status.live?.toolsetCount === catalog.length,
    `serverVersion=${status.serverVersion} cl=${status.engineChangelist} instanceId=${status.instanceId} pid=${status.processId} projectFile=${status.projectFile} live.toolsetCount=${status.live?.toolsetCount} hasEditorToolset=${status.live?.hasEditorToolset}`,
  )

  // 10. The default listing stays inside a sane context budget.
  const page = await run('ue_list_toolsets', {})
  const pageJson = JSON.stringify(page)
  check(
    'ue_list_toolsets default payload is under 12000 characters',
    page.ok === true && pageJson.length < 12000,
    `${pageJson.length} chars, toolsetCount=${page.toolsetCount}, returned=${page.returned}, namespaces=${(page.namespaces ?? []).length}`,
  )

  if (args.json === true) {
    console.log(JSON.stringify({
      endpoint: editor.endpoint,
      session: { protocolVersion: editor.session.protocolVersion, serverInfo: editor.session.serverInfo },
      checks,
      failed,
    }, null, 2))
  } else {
    console.log(`\n== summary ==\n  ${checks.length - failed}/${checks.length} checks passed`)
    if (failed > 0) console.log('  see FAIL lines above; the editor\'s own text is printed verbatim')
    else console.log(`  ${page.toolsetCount} toolset(s), ${page.returned} in the default page, 4 meta-tools, protocol ${editor.session.protocolVersion}`)
  }
  process.exitCode = failed === 0 ? 0 : 1
}

main().catch((error) => {
  console.error(`verify failed: ${error?.stack ?? String(error)}`)
  process.exitCode = 1
})
