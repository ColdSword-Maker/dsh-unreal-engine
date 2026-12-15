/**
 * commands.ts — the two slash commands that back the composer button's actions.
 *
 * The browser half of the bundle cannot call Node APIs, and DSH has no per-plugin RPC channel for
 * a third-party bundle; a session command is the documented Client-callable Host entry point
 * (`ctx.remote.commands.execute()`), so the button runs these commands and reads their settled
 * result text. The same commands stay available to a user typing in the composer.
 *
 * Both commands are also the single implementation of their operation (the UI does not duplicate
 * the logic): `ue-verify` runs `probeUeMcpEndpoint` against the target the next real connection
 * would use, and `ue-port` is the only writer of the UI port setting.
 *
 * Typed commands get localized text: pass `--lang=zh|en`; without the flag the text is Chinese,
 * which is what a user typing the command sees. The composer panel always asks for `--json`
 * (machine-readable results) and renders its own localized labels from the failure classes.
 */

import { probeUeMcpEndpoint,                  } from './probe.js'

/** Where the effective port came from, highest precedence first. */
                                                    

/** Language of the command result text. */
                                     

/** The endpoint the next connection attempt would use. */
                             
             
              
                    
 

/** What the commands need from the plugin (implemented next to the EditorBridge). */
                              
                                                                            
                      
                                                                                       
                                                  
                                             
                            
 

/** One command definition as `ctx.commands.register()` accepts it. */
                                          
              
                     
                          
                                                                                                                           
 

                    
                      
                                      
                                                
                                                                   
                     
                   
              
                 
               
                   
                 
                                          
                                                    
                                                                
                                                     
                                        
 

const MESSAGES                                = {
  zh: {
    protocolWord: '协议',
    toolsWord: (count) => `${count} 个工具`,
    okText: (url, facts) => `连接正常：${url}${facts.length === 0 ? '' : `（${facts}）`}`,
    failText: (reason, url, detail) => `连接失败：${reason}（${url}）${detail.length === 0 ? '' : `；详情：${detail}`}`,
    unreachable: '端口不可达（该端口没有编辑器在监听）',
    handshake: '协议握手失败（编辑器没有完成 MCP 握手）',
    auth: '认证失败（HTTP 401/403）',
    timeout: '握手超时（编辑器没有在限定时间内响应）',
    empty: '工具列表为空（编辑器没有暴露任何 MCP 工具）',
    cancelled: '验证已取消',
    unknown: '未知错误',
    sourceLabels: { ui: 'UI 设置', config: '插件配置', default: '默认值 8000' },
    portShow: (port, source) => `当前 UE MCP 端口：${port}（来源：${source}）`,
    portSet: (port, source, url) => `端口已设置为 ${port}（来源：${source}），后续 UE MCP 连接将使用 ${url}`,
    portReset: (port, source) => `已清除 UI 端口设置，当前使用 ${port}（来源：${source}）`,
    portInvalid: (input) => `端口必须是 1-65535 的整数：${input}`,
  },
  en: {
    protocolWord: 'protocol',
    toolsWord: (count) => `${count} tool${count === 1 ? '' : 's'}`,
    okText: (url, facts) => `Connection OK: ${url}${facts.length === 0 ? '' : ` (${facts})`}`,
    failText: (reason, url, detail) => `Connection failed: ${reason} (${url})${detail.length === 0 ? '' : `; details: ${detail}`}`,
    unreachable: 'port unreachable (no editor is listening there)',
    handshake: 'MCP handshake failed (the editor did not complete initialize)',
    auth: 'authentication failed (HTTP 401/403)',
    timeout: 'handshake timed out (the editor did not answer in time)',
    empty: 'the tool list is empty (the editor exposes no MCP tools)',
    cancelled: 'verification cancelled',
    unknown: 'unknown error',
    sourceLabels: { ui: 'UI setting', config: 'plugin config', default: 'default 8000' },
    portShow: (port, source) => `Current UE MCP port: ${port} (source: ${source})`,
    portSet: (port, source, url) => `Port set to ${port} (source: ${source}); upcoming UE MCP connections use ${url}`,
    portReset: (port, source) => `Cleared the UI port setting; now using ${port} (source: ${source})`,
    portInvalid: (input) => `Port must be an integer from 1 to 65535: ${input}`,
  },
}

/** Human-readable label for a port source. */
export function portSourceLabel(source            , lang              = 'zh')         {
  return MESSAGES[lang].sourceLabels[source]
}

/**
 * Split the optional `--lang=zh|en` and `--json` tokens out of the raw command input.
 * `--json` makes the result a single-line JSON object for the composer panel; without it the
 * command answers in human text, which is what a user typing it sees.
 */
export function parseCommandInput(rawInput        )                                                     {
  const match = /--lang=(zh|en)\b/i.exec(rawInput)
  const lang              = match !== null && match[1] !== undefined && match[1].toLowerCase() === 'en' ? 'en' : 'zh'
  const json = /(^|\s)--json\b/i.test(rawInput)
  const rest = rawInput.replace(/--lang=(zh|en)\b/gi, '').replace(/(^|\s)--json\b/gi, ' ').trim()
  return { rest, lang, json }
}

/** The structured result the composer panel reads from `/ue-verify --json`. */
                            
             
             
              
                        
                                  
                 
                  
                  
                   
                
                          
 

/** Project a probe outcome onto the JSON the panel consumes. */
export function probeToJson(result             , target            )            {
  return {
    ok: result.ok,
    url: result.url,
    port: target.port,
    portSource: target.source,
    ...(result.failure === undefined ? {} : { failure: result.failure }),
    ...(result.detail === undefined ? {} : { detail: result.detail }),
    ...(result.serverName === undefined ? {} : { service: result.serverName }),
    ...(result.serverVersion === undefined ? {} : { version: result.serverVersion }),
    ...(result.protocolVersion === undefined ? {} : { protocol: result.protocolVersion }),
    ...(result.toolCount === undefined ? {} : { tools: result.toolCount }),
    ...(result.toolSearchMode === undefined ? {} : { toolSearchMode: result.toolSearchMode }),
  }
}

/** Turn a probe outcome into the short text the composer panel shows. */
export function describeProbe(result             , target            , lang              = 'zh')                                              {
  const messages = MESSAGES[lang]
  if (result.ok) {
    const facts = [
      result.serverName === undefined && result.serverVersion === undefined
        ? undefined
        : [result.serverName, result.serverVersion].filter((part) => part !== undefined).join(' '),
      result.protocolVersion === undefined ? undefined : `${messages.protocolWord} ${result.protocolVersion}`,
      result.toolCount === undefined ? undefined : messages.toolsWord(result.toolCount),
    ].filter((part)                 => part !== undefined)
    return { kind: 'success', text: messages.okText(target.url, facts.join(' · ')) }
  }
  const reason = (() => {
    switch (result.failure) {
      case 'unreachable':
        return messages.unreachable
      case 'auth':
        return messages.auth
      case 'timeout':
        return messages.timeout
      case 'empty':
        return messages.empty
      case 'cancelled':
        return messages.cancelled
      case 'protocol':
        return messages.handshake
      default:
        return messages.unknown
    }
  })()
  const detail = result.detail === undefined ? '' : result.detail
  return { kind: 'error', text: messages.failText(reason, target.url, detail) }
}

/** Build the two command definitions against one host. */
export function createCommandDefinitions(
  host             ,
  options                           ,
)                            {
  const verify                          = {
    name: 'ue-verify',
    description: '验证 DeepSeek Harness 到虚幻引擎 MCP 的连接（使用当前配置的端口，做一次真实的 MCP 握手与 tools/list）',
    input: { hint: '[--lang=en] [--json]' },
    async handler({ rawInput, signal }) {
      const { lang, json } = parseCommandInput(rawInput)
      const target = host.target()
      const result = await probeUeMcpEndpoint(target.url, {
        timeoutMs: host.timeoutMs,
        ...(signal === undefined ? {} : { signal }),
        clientVersion: options.clientVersion,
      })
      // The composer panel asks for JSON so it can show structured rows (status, port, service,
      // protocol, tool count) without parsing localized prose; a typed command keeps the text.
      if (json) return { kind: result.ok ? 'success' : 'error', text: JSON.stringify(probeToJson(result, target)) }
      return describeProbe(result, target, lang)
    },
  }

  const port                          = {
    name: 'ue-port',
    description: '查看或设置虚幻引擎 MCP 端口：/ue-port 显示当前端口，/ue-port 8765 设置端口，/ue-port reset 清除 UI 设置',
    input: { hint: '[port|reset] [--lang=en] [--json]' },
    async handler({ rawInput }) {
      const { rest, lang, json } = parseCommandInput(rawInput)
      const messages = MESSAGES[lang]
      const portJson = (ok         , action        , target            , message         )         => JSON.stringify({
        ok,
        action,
        ...(message === undefined ? {} : { message }),
        port: target.port,
        portSource: target.source,
        url: target.url,
      })
      if (rest.length === 0) {
        const current = host.target()
        if (json) return { kind: 'success', text: portJson(true, 'show', current) }
        return { kind: 'success', text: messages.portShow(current.port, messages.sourceLabels[current.source]) }
      }
      if (/^(reset|default|auto)$/i.test(rest)) {
        await host.setPort(undefined)
        const next = host.target()
        if (json) return { kind: 'success', text: portJson(true, 'reset', next) }
        return { kind: 'success', text: messages.portReset(next.port, messages.sourceLabels[next.source]) }
      }
      if (!/^\d+$/.test(rest)) {
        if (json) return { kind: 'error', text: portJson(false, 'invalid', host.target(), messages.portInvalid(rest)) }
        return { kind: 'error', text: messages.portInvalid(rest) }
      }
      const parsed = Number(rest)
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
        if (json) return { kind: 'error', text: portJson(false, 'invalid', host.target(), messages.portInvalid(rest)) }
        return { kind: 'error', text: messages.portInvalid(rest) }
      }
      await host.setPort(parsed)
      const next = host.target()
      if (json) return { kind: 'success', text: portJson(true, 'set', next) }
      return { kind: 'success', text: messages.portSet(parsed, messages.sourceLabels[next.source], next.url) }
    },
  }

  return [verify, port]
}
