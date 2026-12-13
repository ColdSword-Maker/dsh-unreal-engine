/**
 * mcp-client.ts — JSON-RPC 2.0 over the UE 5.9 in-editor MCP HTTP endpoint.
 *
 * Everything in this file is derived from the engine source shipped with UE 5.9.0, not from
 * memory. Evidence:
 *   Engine/Plugins/Experimental/ModelContextProtocol/Source/ModelContextProtocol/Private/ModelContextProtocolServer.cpp
 *   Engine/Plugins/Experimental/ModelContextProtocol/Source/ModelContextProtocol/Public/ModelContextProtocolVersion.h
 *
 * Facts the transport relies on:
 *   - The server binds POST/GET/DELETE on `ServerUrlPath` (default `/mcp`) of an FHttpServerModule
 *     router whose port comes from `[/Script/ModelContextProtocol.ModelContextProtocolSettings]`
 *     `ServerPortNumber` (default 8000) or the `-ModelContextProtocolPort=` command line. It is
 *     NOT a fixed contract, which is why ue-endpoint.ts discovers it per project.
 *   - `initialize` is exempt from session validation and returns `Mcp-Session-Id`. Every later
 *     request MUST carry that header. 5.9 changed two things here: a request WITHOUT the header is
 *     rejected with JSON-RPC -32600 "Missing required Mcp-Session-Id header for '<method>'" (HTTP
 *     400), while an UNKNOWN id answers HTTP 404 with an EMPTY body — no JSON-RPC frame at all
 *     (`FindSession` fails, then `CompleteWithResponseCode(NotFound)`). 5.8 sent a text body
 *     instead, so a body-only check would miss the expired session and report a plain HTTP error.
 *   - `Mcp-Protocol-Version`, when sent, must equal the negotiated version, or the request is
 *     rejected with HTTP 400 (ProcessJsonRpcCall).
 *   - A `tools/call` WITHOUT `params._meta.progressToken` replies `application/json` with a
 *     Content-Length; only a progress-token call switches to `text/event-stream`
 *     (ProcessToolCallJsonRpcCall, bUseStreaming). We never send a progress token, but the SSE
 *     parser below still handles the streaming shape because a proxy or a future engine build may
 *     stream anyway.
 *   - `tools/list` is paginated: the result may carry `nextCursor` (ApplyPagination).
 *   - When the editor is inside a slow task or a modal dialog, 5.9 answers *itself* instead of
 *     timing out: non-`tools/call` methods get JSON-RPC -32603 with
 *     `data.reason = "slowTaskInProgress" | "modalDialogOpen"`
 *     (CompleteWithExecutionBlockedRejection), and `tools/call` gets a tool-level error text that
 *     starts with `Not run: the Unreal Editor is …` (CompleteWithExecutionBlockedToolError). Both
 *     prove the call did not run, so they are classified as `editor_blocked` rather than as a
 *     timeout the caller might mistake for a partial write.
 *   - `DELETE` on the endpoint terminates the session and answers HTTP 202 with no body
 *     (ProcessDeleteRequest); `GET` answers 405 (ProcessGetRequest). We use DELETE when the plugin
 *     unloads so the editor does not keep a dead session per DSH restart.
 *
 * UE error text is never rewritten: JSON-RPC `error.message` and tool-result `content[].text`
 * (e.g. a Python traceback from a toolset) are carried through verbatim.
 */

/** A JSON value, as accepted by the MCP endpoint. */
                                                                                                     

/** Stable error codes surfaced to the agent. */
                         
                        
                          
                
                   
                  
                       
                    
                     
                    
             
                

/**
 * A bridge failure. `code` is the machine-readable class, `detail` keeps the untouched UE text,
 * and `hint` is the actionable next step shown to the agent.
 */
export class UeBridgeError extends Error {
           code             
           detail         
           hint         
  /** Engine-side block reason, set when `code` is `editor_blocked`. */
           reason         
  /** Additional explanation lines collected during discovery. */
           notes           
  /** Per-candidate probe outcomes, kept so the caller can show why each endpoint failed. */
           attempts            
  /** Raw JSON-RPC error object when the failure came from the endpoint. */
           rpc            

  constructor(
    code             ,
    message        ,
    extra                                                                                                               = {},
  ) {
    super(message)
    this.name = 'UeBridgeError'
    this.code = code
    this.detail = extra.detail
    this.hint = extra.hint
    this.reason = extra.reason
    this.notes = extra.notes
    this.attempts = extra.attempts
    this.rpc = extra.rpc
  }
}

/** One tool as advertised by `tools/list`. */
                          
              
                
                      
                                       
                                        
                                                                                          
                                         
 

/** The negotiated server identity returned by `initialize`. */
                                
               
                
                  
 

/** A connected endpoint plus the session it handed out. */
                             
                         
                           
                   
                       
     
                                                                                           
                                                                                                 
                                                       
     
                        
 

/** The key 5.9 uses for the instance block inside `initialize`'s `_meta`. */
export const INSTANCE_META_KEY = 'com.epicgames.unrealengine/instance'

/**
 * The instance identity UE 5.9 reports in `initialize`/`server/discover` `_meta`
 * (ModelContextProtocolUtils.cpp). Every field is optional: an older engine build omits the whole
 * block, and a future one may add fields, so nothing here is required.
 */
                                 
                     
                    
                        
                       
                           
                      
                          
                           
                      
                         
 

/** Read the instance block out of `initialize`'s `_meta`; an empty object when it is absent. */
export function readInstanceMeta(serverMeta                       )                 {
  if (serverMeta === null || typeof serverMeta !== 'object' || Array.isArray(serverMeta)) return {}
  const block = (serverMeta                             )[INSTANCE_META_KEY]
  if (block === null || typeof block !== 'object' || Array.isArray(block)) return {}
  const source = block                             
  const text = (value                       )                     =>
    typeof value === 'string' && value.length > 0 ? value : undefined
  const integer = (value                       )                     =>
    typeof value === 'number' && Number.isFinite(value) ? value : undefined
  return {
    instanceId: text(source.instanceId),
    processId: integer(source.processId),
    engineVersion: text(source.engineVersion),
    engineBranch: text(source.engineBranch),
    engineChangelist: integer(source.engineChangelist),
    projectName: text(source.projectName),
    engineDirectory: text(source.engineDirectory),
    projectDirectory: text(source.projectDirectory),
    projectFile: text(source.projectFile),
    perforceClient: text(source.perforceClient),
  }
}

/** Outcome of one `tools/call`, preserving the engine's own payload. */
                                
                                                                        
                  
                                                                            
              
                                                
                           
                                                                      
                        
                                                                    
                
 

/** Options shared by every request. */
                                   
                                                                        
                   
                                                                        
                      
                                                  
                    
                       
 

const PROTOCOL_VERSION = '2025-11-25'

/** Read the error `code` out of a fetch failure's cause chain (ECONNREFUSED, ETIMEDOUT, …). */
function networkCode(error         )                     {
  let current          = error
  for (let depth = 0; depth < 5 && current !== undefined && current !== null; depth += 1) {
    const candidate = current                                                         
    if (typeof candidate.code === 'string') return candidate.code
    // A refused connection surfaces as `TypeError: fetch failed` wrapping an AggregateError whose
    // members carry the real code, so a `cause`-only walk reports "network error" instead.
    if (Array.isArray(candidate.errors)) {
      for (const inner of candidate.errors) {
        const code = networkCode(inner)
        if (code !== undefined) return code
      }
    }
    current = candidate.cause
  }
  return undefined
}

/** Join text content blocks exactly as the engine sent them. */
function textOf(content             )         {
  const parts           = []
  for (const block of content) {
    if (block !== null && typeof block === 'object' && !Array.isArray(block)) {
      const record = block                             
      if (record.type === 'text' && typeof record.text === 'string') parts.push(record.text)
    }
  }
  return parts.join('\n')
}

/** Split an `text/event-stream` body into the JSON payloads of its `data:` lines. */
export function parseSsePayloads(body        )              {
  const payloads              = []
  for (const event of body.split(/\r?\n\r?\n/)) {
    const data           = []
    for (const line of event.split(/\r?\n/)) {
      if (line.startsWith('data:')) data.push(line.slice(line.startsWith('data: ') ? 6 : 5))
    }
    if (data.length === 0) continue
    const joined = data.join('\n').trim()
    if (joined.length === 0) continue
    try {
      payloads.push(JSON.parse(joined)             )
    } catch {
      // A non-JSON SSE frame (keep-alive comment) is not a protocol failure.
    }
  }
  return payloads
}

/**
 * One MCP session against one UE editor endpoint.
 *
 * The client owns the `Mcp-Session-Id`; `connect()` performs `initialize` plus the
 * `notifications/initialized` handshake, and `request()` re-initializes once when the editor
 * reports the session as expired (404), which is the recovery path the engine documents.
 */
export class UeMcpClient {
                   endpoint        
                   options                  
          nextId = 1
          session             

  constructor(endpoint        , options                  ) {
    this.endpoint = endpoint
    this.options = options
  }

  /** The endpoint this client talks to. */
  get url()         {
    return this.endpoint
  }

  /** The live session, once `connect()` has succeeded. */
  get currentSession()                         {
    return this.session
  }

  /** Run `initialize` + `notifications/initialized` and remember the session id. */
  async connect()                      {
    const result = await this.request('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: this.options.clientName, version: this.options.clientVersion },
    })
    if (result.sessionId === undefined || result.sessionId.length === 0) {
      throw new UeBridgeError(
        'ue_protocol_error',
        'UE MCP endpoint answered initialize without an Mcp-Session-Id header',
        { detail: JSON.stringify(result.value).slice(0, 2000) },
      )
    }
    const value = result.value                                    
    const serverInfo = (value !== null && typeof value === 'object' && value.serverInfo !== undefined
      ? (value.serverInfo                 )
      : {})                 
    this.session = {
      protocolVersion: typeof value?.protocolVersion === 'string' ? value.protocolVersion : PROTOCOL_VERSION,
      serverInfo,
      sessionId: result.sessionId,
      instructions: typeof value?.instructions === 'string' ? value.instructions : undefined,
      serverMeta: value?._meta,
    }
    // The spec's initialized notification completes the handshake; the engine flips the session
    // to `Initialized` here (ProcessInitializedNotificationJsonRpcCall) and answers HTTP 202.
    await this.notify('notifications/initialized')
    return this.session
  }

  /**
   * Terminate the session on the engine side (`DELETE`, HTTP 202, no body).
   * Best effort by contract: a plugin unload or a killed editor must never surface an error here,
   * so the 2s budget is independent of the caller's abort signal.
   */
  async terminate(timeoutMs = 2_000)                {
    const session = this.session
    this.session = undefined
    if (session === undefined) return
    try {
      await fetch(this.endpoint, {
        method: 'DELETE',
        headers: { 'mcp-session-id': session.sessionId, 'mcp-protocol-version': session.protocolVersion },
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch {
      // An editor that already exited, or a proxy that refuses DELETE, is not our problem: the
      // session dies with the process either way.
    }
  }

  /** `tools/list`, following `nextCursor` until the engine stops paginating. */
  async listTools()                     {
    const tools            = []
    let cursor                    
    for (let page = 0; page < 50; page += 1) {
      const result = await this.request('tools/list', cursor === undefined ? {} : { cursor })
      const value = result.value                                                     
      for (const tool of value?.tools ?? []) {
        if (typeof tool?.name === 'string') tools.push(tool)
      }
      if (typeof value?.nextCursor !== 'string' || value.nextCursor.length === 0) return tools
      cursor = value.nextCursor
    }
    return tools
  }

  /**
   * `tools/call`. Tool-level failures are returned (not thrown) so callers keep the UE text.
   * `timeoutMs` overrides the client default for this one call: 5.9 editor actions such as
   * `StartPIE` carry their own 30s budget, and a compile-heavy tool easily outlives a fixed cap.
   */
  async callTool(name        , args                                       , timeoutMs         )                         {
    const result = await this.request(
      'tools/call',
      {
        name,
        ...(args === undefined ? {} : { arguments: args }),
      },
      { timeoutMs },
    )
    const value = result.value
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      return { isError: false, text: typeof value === 'string' ? value : JSON.stringify(value), otherContent: [], raw: value }
    }
    const record = value                             
    const content = Array.isArray(record.content) ? (record.content               ) : []
    const otherContent = content.filter((block) => {
      const type = block !== null && typeof block === 'object' && !Array.isArray(block)
        ? (block                             ).type
        : undefined
      return type !== 'text'
    })
    return {
      isError: record.isError === true,
      text: textOf(content),
      otherContent,
      structured: record.structuredContent,
      raw: value,
    }
  }

  /** Send a JSON-RPC notification (no id, no response body expected). */
          async notify(method        , params            )                {
    await this.post({ jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) }, undefined)
  }

  /**
   * Tell the engine a request was cancelled (spec: `notifications/cancelled`), so an editor that
   * already dequeued the work can drop it. Fire-and-forget on purpose: the notification must not
   * inherit the cancelled call's abort signal (it would be aborted on the way out), and a failure
   * here must not replace the `aborted` error the caller is about to see.
   */
          notifyCancelled(requestId        , reason        )       {
    const session = this.session
    if (session === undefined) return
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 2_000)
    void fetch(this.endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-session-id': session.sessionId,
        'mcp-protocol-version': session.protocolVersion,
      },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId, reason } }),
      signal: controller.signal,
    })
      .catch(() => {
        // Best effort: the session may already be gone.
      })
      .finally(() => clearTimeout(timer))
  }

  /**
   * Send a JSON-RPC request and return `result`, plus the session id the response carried.
   * Re-initializes once when the session is reported stale.
   */
          async request(
    method        ,
    params                       ,
    options                                            = {},
  )                                                    {
    const id = this.nextId
    this.nextId += 1
    const body                            = { jsonrpc: '2.0', id, method }
    if (params !== undefined) body.params = params
    try {
      const response = await this.post(body, id, options.timeoutMs)
      const sessionId = response.sessionId ?? this.session?.sessionId
      return { value: response.result, sessionId }
    } catch (error) {
      // 5.8 reported an expired session as an `Unknown session id` text body, which the HTTP error
      // path used to recognise. Keep that working for an engine build that still does it, but the
      // authoritative signal is now `session_expired` from the 404 branch below.
      const stale = error instanceof UeBridgeError
        && (error.code === 'session_expired'
          || (error.code === 'ue_http_error' && error.message.includes('Unknown session id'))
          || (error.code === 'ue_rpc_error' && error.message.includes('Missing required Mcp-Session-Id')))
      if (stale && options.retried !== true && method !== 'initialize') {
        this.session = undefined
        await this.connect()
        return this.request(method, params, { retried: true, timeoutMs: options.timeoutMs })
      }
      throw error
    }
  }

  /** Perform the HTTP round trip, classify transport failures, and unwrap JSON-RPC. */
          async post(
    body                           ,
    id                    ,
    timeoutOverrideMs         ,
  )                                                     {
    const timeoutMs = timeoutOverrideMs ?? this.options.timeoutMs
    const timeout = AbortSignal.timeout(timeoutMs)
    const signals                = [timeout]
    if (this.options.signal !== undefined) signals.push(this.options.signal)
    const signal = signals.length === 1 ? timeout : AbortSignal.any(signals)

    const headers                         = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    }
    if (this.session !== undefined) {
      headers['mcp-session-id'] = this.session.sessionId
      headers['mcp-protocol-version'] = this.session.protocolVersion
    }

    let response          
    try {
      response = await fetch(this.endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal,
      })
    } catch (error) {
      if (timeout.aborted) {
        throw new UeBridgeError(
          'ue_timeout',
          `UE MCP endpoint ${this.endpoint} did not answer ${body.method} within ${timeoutMs}ms`,
          {
            hint: 'The editor may be busy (asset load, shader compile, Live Coding, PIE startup). Long editor actions need a larger budget: pass timeout_ms on ue_call (up to 600000) or raise requestTimeoutMs in this plugin\'s config.',
          },
        )
      }
      if (this.options.signal?.aborted === true) {
        if (id !== undefined) this.notifyCancelled(id, 'cancelled by the DSH caller')
        throw new UeBridgeError('aborted', 'UE MCP request aborted because the plugin was unloaded or the call was cancelled')
      }
      const code = networkCode(error)
      const refused = code === 'ECONNREFUSED' || code === 'ECONNRESET' || code === 'EHOSTUNREACH'
      throw new UeBridgeError(
        refused ? 'editor_not_running' : 'endpoint_unreachable',
        `${this.endpoint} is not accepting MCP requests (${code ?? 'network error'})`,
        {
          detail: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
          hint: refused
            ? 'No editor is listening on that port. Start the UE 5.9 project, or point this plugin at the right port via its config.'
            : 'The endpoint is reachable but the request failed before a response; check the editor log.',
        },
      )
    }

    const bodyText = await response.text()

    // The engine's HTTP server answers this when the port is still listening but the MCP routes
    // were unbound — i.e. `ModelContextProtocol.StartServer` ran again and rebound elsewhere.
    // Treat it as "this endpoint moved", so the caller re-discovers instead of failing the call.
    if (response.status === 404 && bodyText.includes('route_handler_not_found')) {
      throw new UeBridgeError(
        'endpoint_stale',
        `${this.endpoint} is listening but has no MCP route bound any more`,
        {
          detail: bodyText.slice(0, 500),
          hint: 'The editor restarted its MCP server, possibly on another port. Re-discovery will find the new one.',
        },
      )
    }
    // UE 5.9 answers an unknown Mcp-Session-Id with 404 and NO body (CompleteWithResponseCode with
    // NotFound, ProcessJsonRpcCall). That is indistinguishable from a plain "not here" unless the
    // request actually carried a session, which is why `sentSession` is part of the test.
    const sentSession = this.session !== undefined
    if (response.status === 404 && sentSession) {
      const parsed = bodyText.trim().length === 0 ? undefined : safeJson(bodyText)
      const isJsonRpc = parsed !== undefined && parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
        && (parsed                             ).jsonrpc === '2.0'
      if (!isJsonRpc) {
        throw new UeBridgeError(
          'session_expired',
          `UE 5.9 no longer recognises MCP session ${this.session?.sessionId ?? '(unknown)'}`,
          {
            detail: bodyText.trim().length === 0
              ? 'HTTP 404 with an empty body: the engine dropped the session (FindSession failed).'
              : bodyText.slice(0, 500),
            hint: 'The editor was restarted (the port stayed the same). The bridge re-initializes automatically; nothing to do unless it repeats.',
          },
        )
      }
    }
    if (response.status === 404 && bodyText.includes('Unknown session id')) {
      throw new UeBridgeError('session_expired', 'UE MCP session expired', { rpc: safeJson(bodyText) })
    }
    if (response.status === 202 || (bodyText.length === 0 && response.ok)) {
      if (id === undefined) return { result: null, sessionId: response.headers.get('mcp-session-id') ?? undefined }
      throw new UeBridgeError('ue_protocol_error', `UE MCP endpoint accepted ${body.method} (HTTP ${response.status}) but returned no JSON-RPC response`)
    }

    const payloads = parseSsePayloads(bodyText)
    const frames = payloads.length > 0 ? payloads : [safeJson(bodyText)]
    const matched = id === undefined
      ? frames.find((frame) => isJsonRpcResponse(frame))
      : frames.find((frame) => isJsonRpcResponse(frame) && (frame                      ).id === id)

    if (matched === undefined || !isJsonRpcResponse(matched)) {
      const rpcError = frames.map((frame) => asRpcError(frame)).find((error) => error !== undefined)
      if (rpcError !== undefined) {
        const blocked = blockedReasonOf(rpcError.raw)
        if (blocked !== undefined) {
          throw new UeBridgeError('editor_blocked', `The UE editor is ${blocked === 'slowTaskInProgress' ? 'running a slow task' : 'showing a modal dialog'}`, {
            detail: rpcError.message,
            rpc: rpcError.raw,
            reason: blocked,
            hint: 'The call was rejected before it ran, so nothing changed. Retry after the editor finishes; a modal dialog has to be closed first.',
          })
        }
        throw new UeBridgeError('ue_rpc_error', rpcError.message, {
          detail: JSON.stringify(rpcError.raw),
          rpc: rpcError.raw,
          hint: 'This text comes from the UE editor unchanged.',
        })
      }
      throw new UeBridgeError(
        'ue_http_error',
        `UE MCP endpoint answered HTTP ${response.status} for ${body.method} without a JSON-RPC response`,
        {
          detail: bodyText.slice(0, 2000),
          hint: response.status === 403
            ? 'The engine rejected the request Origin. Send the request from a non-browser client (this plugin does).'
            : 'Inspect the detail: the engine returns its own message for protocol violations.',
        },
      )
    }

    const frame = matched                                                                                                        
    if (frame.error !== undefined) {
      const message = typeof frame.error.message === 'string' ? frame.error.message : JSON.stringify(frame.error)
      const blocked = blockedReasonOf(frame.error             )
      if (blocked !== undefined) {
        throw new UeBridgeError('editor_blocked', `The UE editor is ${blocked === 'slowTaskInProgress' ? 'running a slow task' : 'showing a modal dialog'}`, {
          detail: message,
          rpc: frame.error             ,
          reason: blocked,
          hint: 'The call was rejected before it ran, so nothing changed. Retry after the editor finishes; a modal dialog has to be closed first.',
        })
      }
      throw new UeBridgeError('ue_rpc_error', message, {
        detail: JSON.stringify(frame.error),
        rpc: frame.error             ,
        hint: 'This text comes from the UE editor unchanged.',
      })
    }
    return {
      result: frame.result === undefined ? null : frame.result,
      sessionId: response.headers.get('mcp-session-id') ?? undefined,
    }
  }
}

/**
 * Read `error.data.reason` out of a JSON-RPC error object. The engine sets it to
 * `slowTaskInProgress` or `modalDialogOpen` when it refused a request because the editor UI is
 * busy (CompleteWithExecutionBlockedRejection), which is a "nothing ran" answer, not a timeout.
 */
function blockedReasonOf(rpcError           )                                                       {
  if (rpcError === null || typeof rpcError !== 'object' || Array.isArray(rpcError)) return undefined
  const data = (rpcError                             ).data
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return undefined
  const reason = (data                             ).reason
  if (reason === 'slowTaskInProgress' || reason === 'modalDialogOpen') return reason
  return undefined
}

/**
 * Recognise the tool-level wording 5.9 uses when a `tools/call` was refused because the editor is
 * busy (CompleteWithExecutionBlockedToolError). The engine says the call made no changes, so the
 * caller may safely retry; matching on the prefix keeps the engine's own sentence intact.
 */
export function blockedToolReason(text        )                                                       {
  if (/^Not run: the Unreal Editor is running a slow task/.test(text)) return 'slowTaskInProgress'
  if (/^Not run: the Unreal Editor is showing a modal dialog/.test(text)) return 'modalDialogOpen'
  return undefined
}

/** Whether a parsed frame is a JSON-RPC 2.0 response (has `id` and `result`/`error`). */
function isJsonRpcResponse(frame           )          {
  if (frame === null || typeof frame !== 'object' || Array.isArray(frame)) return false
  const record = frame                             
  return record.jsonrpc === '2.0' && 'id' in record && ('result' in record || 'error' in record)
}

/** Extract a JSON-RPC error frame, if this frame is one. */
function asRpcError(frame           )                                                  {
  if (!isJsonRpcResponse(frame)) return undefined
  const record = frame                             
  if (record.error === undefined || record.error === null || typeof record.error !== 'object') return undefined
  const error = record.error                             
  return {
    message: typeof error.message === 'string' ? error.message : JSON.stringify(record.error),
    raw: record.error,
  }
}

/** Parse JSON without throwing; keep the raw text when it is not JSON. */
function safeJson(text        )            {
  try {
    return JSON.parse(text)             
  } catch {
    return text
  }
}
