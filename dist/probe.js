/**
 * probe.ts — one uncached connectivity check against the UE MCP endpoint behind a single URL.
 *
 * The composer button's "verify connection" action and the `ue-verify` command both call this.
 * It is deliberately not a TCP probe: the editor can accept the socket and still fail the MCP
 * handshake, or complete it and report no tools. So the check performs the real handshake
 * (`initialize` + `notifications/initialized`), lists the tools, and classifies the failure by the
 * transport's own error codes. It does not touch the cached `EditorBridge` session: a verification
 * is supposed to report the editor as it is now, not as the last connection remembered it.
 *
 * A single pinned endpoint hides the per-candidate error: `connectToEditor` collapses "every
 * candidate failed" into `editor_not_running` and keeps the real cause only on
 * `attempts[].errorCode`. The classifier therefore reads that attempt record — without it an HTTP
 * 401 or a broken handshake would be reported as "port unreachable", which is exactly the
 * distinction a user needs.
 */

import { connectToEditor,                      } from './ue-endpoint.js'
import { UeBridgeError } from './mcp-client.js'
import { META_TOOL_NAMES } from './tools.js'

/** Failure classes; the caller turns them into localized text. */
                                                                                                                  

/** One failed candidate as `UeBridgeError.attempts` records it. */
                        
               
                  
              
                     
                   
 

/** Outcome of one probe. `ok: true` implies a completed handshake and at least one tool. */
                              
             
             
                            
                                                                                                
                 
                     
                        
                          
                    
                          
 

                               
                   
                      
                       
                                                                                                  
                      
 

/** Whether an error text looks like an HTTP 401/403 refusal. */
function authLike(message        )          {
  if (/HTTP (401|403)\b/.test(message) || /\b(401|403)\b/.test(message)) return true
  return /unauthori[sz]ed|forbidden/i.test(message)
}

/** Map one attempt's transport code onto a failure class. */
function classifyAttempt(code        , message        )                                                 {
  switch (code) {
    case 'ue_timeout':
      return { failure: 'timeout', ...(message.length > 0 ? { detail: message } : {}) }
    case 'ue_http_error':
      return { failure: authLike(message) ? 'auth' : 'protocol', ...(message.length > 0 ? { detail: message } : {}) }
    case 'ue_rpc_error':
      return { failure: authLike(message) ? 'auth' : 'protocol', ...(message.length > 0 ? { detail: message } : {}) }
    case 'ue_protocol_error':
    case 'session_expired':
    case 'endpoint_stale':
      return { failure: 'protocol', ...(message.length > 0 ? { detail: message } : {}) }
    case 'bad_config':
      return { failure: 'unknown', ...(message.length > 0 ? { detail: message } : {}) }
    case 'aborted':
      return { failure: 'cancelled' }
    case 'editor_not_running':
    case 'endpoint_unreachable':
    default:
      return { failure: 'unreachable', ...(message.length > 0 ? { detail: message } : {}) }
  }
}

/** Map a transport failure onto the classes the panel explains. */
function classify(error         )                                                 {
  const bridge = error instanceof UeBridgeError ? error : undefined
  const text = error instanceof Error ? error.message : String(error)
  const attempts = Array.isArray(bridge?.attempts)
    ? (bridge.attempts                  ).filter((attempt)                          => attempt !== null && typeof attempt === 'object')
    : []

  // `editor_not_running` is the aggregate for "no candidate answered". The pinned endpoint's own
  // failure is in the attempt record; prefer it whenever it says more than "unreachable".
  if (bridge?.code === 'editor_not_running') {
    const informative = attempts.find((attempt) =>
      typeof attempt.errorCode === 'string'
      && attempt.errorCode !== 'editor_not_running'
      && attempt.errorCode !== 'endpoint_unreachable')
    if (informative !== undefined && typeof informative.errorCode === 'string') {
      const message = typeof informative.message === 'string' ? informative.message : ''
      return classifyAttempt(informative.errorCode, message)
    }
  }

  const detail = bridge?.detail === undefined ? undefined : bridge.detail.slice(0, 300)
  switch (bridge?.code) {
    case 'editor_not_running':
    case 'endpoint_unreachable':
      return { failure: 'unreachable', ...(detail === undefined ? {} : { detail }) }
    case 'ue_timeout':
      return { failure: 'timeout', ...(detail === undefined ? {} : { detail }) }
    case 'ue_http_error':
      return { failure: authLike(text) ? 'auth' : 'protocol', ...(detail === undefined ? {} : { detail }) }
    case 'ue_rpc_error':
      return { failure: authLike(text) ? 'auth' : 'protocol', ...(detail === undefined ? {} : { detail }) }
    case 'ue_protocol_error':
    case 'session_expired':
    case 'endpoint_stale':
      return { failure: 'protocol', ...(detail === undefined ? {} : { detail }) }
    case 'bad_config':
      return { failure: 'unknown', ...(detail === undefined ? {} : { detail }) }
    case 'aborted':
      return { failure: 'cancelled' }
    default:
      return { failure: 'unknown', detail: detail ?? text }
  }
}

/**
 * Probe one endpoint URL. Never throws: every failure comes back as `ok: false` with a class and
 * a transport detail, so a UI action and a slash command can both show it.
 */
export async function probeUeMcpEndpoint(url        , options              )                       {
  let connected                             
  try {
    connected = await connectToEditor({
      endpoint: url,
      endpointSource: options.sourceLabel ?? 'verification',
      projectPaths: [],
      extraPorts: [],
      env: process.env,
      timeoutMs: options.timeoutMs,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      clientName: 'dsh-unreal-engine-probe',
      clientVersion: options.clientVersion,
    })
    const tools = await connected.client.listTools()
    const session = connected.session
    const metaToolCount = tools.filter((tool) => META_TOOL_NAMES.has(tool.name)).length
    const nativeToolCount = tools.length - metaToolCount
    const base              = {
      ok: true,
      url,
      protocolVersion: session.protocolVersion,
      ...(session.serverInfo.name === undefined ? {} : { serverName: session.serverInfo.name }),
      ...(session.serverInfo.version === undefined ? {} : { serverVersion: session.serverInfo.version }),
      toolCount: tools.length,
      toolSearchMode: metaToolCount === META_TOOL_NAMES.size && nativeToolCount === 0,
    }
    if (tools.length === 0) return { ...base, ok: false, failure: 'empty' }
    return base
  } catch (error) {
    const { failure, detail } = classify(error)
    return { ok: false, url, failure, ...(detail === undefined ? {} : { detail }) }
  } finally {
    // Best effort: an aborted or failed request may have left no session at all.
    if (connected !== undefined) await connected.client.terminate().catch(() => undefined)
  }
}
