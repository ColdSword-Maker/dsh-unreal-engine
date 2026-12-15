/**
 * client.js — the browser half of dsh-unreal-engine.
 *
 * Plain JavaScript, no JSX and no module imports: the browser module system loads this file as a
 * lazy factory (`require('react')` / `require('react-dom')` come from the host module table).
 *
 * It registers ONE entry in the message composer's dock (`conversation.composer.dock`) — a
 * borderless pill in the host's stats-pill style that opens a floating status card. The card
 * mirrors the "Token usage" dialog's surface (`--dsw-specific-menu`, `--dsw-elevation-prominent`,
 * `--dsw-radius-lg`, 16px padding, 12/18px type, `minmax(76px, auto) minmax(0, 1fr)` key/value
 * grid with right-aligned tabular values) and is portaled to `document.body` so it floats above
 * the composer instead of pushing the composer around:
 *
 *   header: icon + "UE MCP" + a compact summary (":8000" once known), then a hairline rule
 *   rows:   connection state (dot + text), current port, service, protocol, available tools
 *   footer: quiet text actions — 验证连接 / 设置端口 — right-aligned; "设置端口" swaps the port
 *           cell for an inline number input and the footer for 确定 / 取消
 *
 * Opening the card checks the connection once when there is no successful result yet; "验证连接"
 * re-checks on demand. Both go through the Host commands (`/ue-verify --json`, `/ue-port --json`),
 * the documented Client-callable entry point — the browser never calls the editor itself.
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-unreal-engine',
  factory(require) {
    const React = require('react')
    const ReactDOM = require('react-dom')
    const h = React.createElement
    const NS = 'unrealEngine'

    /** @type {Record<string, string>} */
    const zh = {
      pill: 'UE MCP',
      pillHint: '查看虚幻引擎 MCP 连接状态',
      title: 'UE MCP',
      labelStatus: '连接状态',
      labelPort: '当前端口',
      labelService: '服务',
      labelProtocol: '协议',
      labelTools: '可用工具',
      connected: '连接正常',
      checking: '验证中…',
      notChecked: '未验证',
      failedPrefix: '连接失败：',
      failUnreachable: '端口不可达',
      failAuth: '认证失败',
      failProtocol: '协议握手失败',
      failTimeout: '握手超时',
      failEmpty: '工具列表为空',
      failCancelled: '验证已取消',
      failUnknown: '未知错误',
      summaryConnected: '已连接',
      summaryNotConnected: '未连接',
      summaryChecking: '验证中…',
      summaryNotChecked: '未验证',
      verify: '验证连接',
      verifying: '验证中…',
      setPort: '设置端口',
      confirm: '确定',
      saving: '设置中…',
      cancel: '取消',
      portInvalid: '端口必须是 1-65535 的整数',
      toolsSuffix: ' 个',
      noSession: '当前会话不可用',
      commandFailed: '调用失败',
      commandMissing: '命令未注册',
      unknownValue: '—',
    }

    /** @type {Record<string, string>} */
    const en = {
      pill: 'UE MCP',
      pillHint: 'Show the Unreal Engine MCP connection status',
      title: 'UE MCP',
      labelStatus: 'Status',
      labelPort: 'Port',
      labelService: 'Service',
      labelProtocol: 'Protocol',
      labelTools: 'Tools',
      connected: 'Connected',
      checking: 'Checking…',
      notChecked: 'Not checked',
      failedPrefix: 'Failed: ',
      failUnreachable: 'unreachable',
      failAuth: 'auth failed',
      failProtocol: 'handshake',
      failTimeout: 'timeout',
      failEmpty: 'empty list',
      failCancelled: 'cancelled',
      failUnknown: 'error',
      summaryConnected: 'Connected',
      summaryNotConnected: 'Offline',
      summaryChecking: 'Checking…',
      summaryNotChecked: 'Not checked',
      verify: 'Verify',
      verifying: 'Checking…',
      setPort: 'Set port',
      confirm: 'Apply',
      saving: 'Applying…',
      cancel: 'Cancel',
      portInvalid: 'Port must be an integer from 1 to 65535',
      toolsSuffix: '',
      noSession: 'No active session',
      commandFailed: 'Call failed',
      commandMissing: 'Command is not registered',
      unknownValue: '—',
    }

    /**
     * Component-local styles, rendered as a <style> element so unmounting removes them.
     * The card follows stat-dialog.module.css (the Token usage surface); the pill follows
     * StatsPills.module.css. Every colour is a host theme token.
     */
    const CSS = `
.ue-mcp-anchor{display:inline-flex;min-width:0;font-size:calc(var(--dsh-content-font-size-secondary,13px) - 1px);line-height:calc(20px + var(--dsh-content-font-delta-secondary,0px))}
.ue-mcp-pill{display:inline-flex;align-items:center;gap:6px;box-sizing:border-box;max-width:100%;padding:1px 8px;border:none;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-tertiary);font:inherit;font-variant-numeric:tabular-nums;line-height:inherit;white-space:nowrap;cursor:pointer}
.ue-mcp-pill svg{width:14px;height:14px;flex:none}
.ue-mcp-pill[aria-expanded="true"]{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}
@media (hover: hover){.ue-mcp-pill:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}}
.ue-mcp-pill:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}
.ue-mcp-card{position:fixed;z-index:1100;box-sizing:border-box;width:min(280px,calc(100vw - 24px));max-height:calc(100dvh - 12px - max(12px,var(--dsh-frame-overlay-top,12px)));overflow-x:hidden;overflow-y:auto;padding:16px;border:0;border-radius:var(--dsw-radius-lg);background:var(--dsw-specific-menu);backdrop-filter:var(--dsw-menu-backdrop-filter);--dsw-elevation-stroke-color:var(--dsw-alias-border-l1);box-shadow:var(--dsw-elevation-prominent);font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);cursor:default;outline:none}
.ue-mcp-card:focus{outline:none}
.ue-mcp-head{display:flex;justify-content:space-between;align-items:center;gap:16px;margin-bottom:8px;color:var(--dsw-alias-label-primary)}
.ue-mcp-head-left{display:inline-flex;align-items:center;gap:6px;min-width:0}
.ue-mcp-head-left svg{width:16px;height:16px;flex:none}
.ue-mcp-title{font-size:13px;font-weight:600;line-height:18px;white-space:nowrap}
.ue-mcp-summary{flex:none;font-size:12px;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-secondary);white-space:nowrap}
.ue-mcp-rule{border-top:0.5px solid var(--dsw-alias-border-l2);margin-bottom:10px}
.ue-mcp-kv{display:grid;grid-template-columns:minmax(76px,auto) minmax(0,1fr);gap:8px 16px;margin:0}
.ue-mcp-kv dt,.ue-mcp-kv dd{min-width:0;margin:0}
.ue-mcp-kv dt{color:var(--dsw-alias-label-tertiary)}
.ue-mcp-kv dd{color:var(--dsw-alias-label-primary);text-align:right;font-variant-numeric:tabular-nums;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ue-mcp-num{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,"Cascadia Mono",monospace}
.ue-mcp-state{display:flex;align-items:center;justify-content:flex-end;gap:6px;min-width:0}
.ue-mcp-state-text{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ue-mcp-dot{width:7px;height:7px;border-radius:50%;flex:none;background:var(--dsw-alias-state-idle-primary)}
.ue-mcp-dot-ok{background:var(--dsw-alias-state-success-primary)}
.ue-mcp-dot-failed{background:var(--dsw-alias-state-error-primary)}
.ue-mcp-dot-checking{background:var(--dsw-alias-state-warn-primary)}
.ue-mcp-message{margin-top:8px;color:var(--dsw-alias-state-error-primary);white-space:pre-wrap;word-break:break-word}
.ue-mcp-actions{display:flex;justify-content:flex-end;gap:4px;margin-top:12px}
.ue-mcp-action{border:none;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;line-height:18px;padding:3px 8px;cursor:pointer;white-space:nowrap}
@media (hover: hover){.ue-mcp-action:hover:not([aria-disabled="true"]){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}}
.ue-mcp-action:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}
.ue-mcp-action[aria-disabled="true"]{opacity:.6;cursor:default}
.ue-mcp-action-accent{color:var(--dsw-alias-brand-primary)}
.ue-mcp-input{width:72px;box-sizing:border-box;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit;font-variant-numeric:tabular-nums;text-align:right;padding:0 6px;line-height:16px}
.ue-mcp-input:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}
.ue-mcp-input[aria-invalid="true"]{border-color:var(--dsw-alias-state-error-primary)}
`

    /** Line icon (a plug) shared by the pill (14px) and the card header (16px). */
    function icon(size) {
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 16 16',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.2,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
        focusable: 'false',
      }, [
        h('path', { key: 'prongs', d: 'M6 2v3.2M10 2v3.2' }),
        h('path', { key: 'body', d: 'M4 5.2h8v2.1a4 4 0 0 1-8 0V5.2Z' }),
        h('path', { key: 'stem', d: 'M8 11.3V14' }),
      ])
    }

    /** Pull a readable message out of a RemoteResult failure. */
    function failureText(error) {
      if (error === null || error === undefined) return ''
      if (typeof error === 'string') return error
      if (typeof error.message === 'string') return error.message
      if (typeof error.code === 'string') return error.code
      try {
        return JSON.stringify(error)
      } catch {
        return String(error)
      }
    }

    return {
      inject: ['slots', 'locale', 'remote', 'remote.commands'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'unreal-engine: dictionaries')
        const remote = ctx.remote

        function UnrealEngineControl(props) {
          const t = typeof props.t === 'function' ? props.t : (key) => key
          const sessionId = props.sessionId
          const uid = React.useId().replace(/[^a-zA-Z0-9_-]/g, '')
          const panelId = `ue-mcp-panel-${uid}`
          const inputId = `ue-mcp-port-${uid}`
          const messageId = `ue-mcp-message-${uid}`
          const [open, setOpen] = React.useState(false)
          const [info, setInfo] = React.useState(null)
          const [busy, setBusy] = React.useState(null)
          const [mode, setMode] = React.useState('idle')
          const [portValue, setPortValue] = React.useState('8000')
          const [message, setMessage] = React.useState(null)
          const [position, setPosition] = React.useState(null)
          const sequence = React.useRef(0)
          const typed = React.useRef(false)
          const focusCardPending = React.useRef(false)
          const anchorRef = React.useRef(null)
          const panelRef = React.useRef(null)
          const inputRef = React.useRef(null)
          const pillRef = React.useRef(null)

          const hasSession = typeof sessionId === 'string' ? sessionId.length > 0 : sessionId !== undefined && sessionId !== null

          /** Run one Host command and parse its JSON result; null when superseded. */
          const executeJson = async (line) => {
            if (!hasSession) return { ok: false, error: t('noSession') }
            const ticket = sequence.current + 1
            sequence.current = ticket
            try {
              const result = await remote.commands.execute(sessionId, line, [])
              if (ticket !== sequence.current) return null
              if (result === null || result === undefined || result.ok !== true) {
                const reason = failureText(result === null || result === undefined ? undefined : result.error)
                return { ok: false, error: reason.length === 0 ? t('commandFailed') : `${t('commandFailed')}: ${reason}` }
              }
              const execution = result.value
              if (execution === undefined) return { ok: false, error: t('commandMissing') }
              const outcome = execution.result === undefined ? {} : execution.result
              const text = typeof outcome.text === 'string' ? outcome.text : ''
              try {
                const parsed = JSON.parse(text)
                if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
                  return { ok: false, error: t('commandFailed') }
                }
                return { ok: true, data: parsed }
              } catch {
                return { ok: false, error: text.length === 0 ? t('commandFailed') : text }
              }
            } catch (error) {
              if (ticket !== sequence.current) return null
              const reason = failureText(error)
              return { ok: false, error: reason.length === 0 ? t('commandFailed') : reason }
            }
          }

          const runVerify = async () => {
            if (!hasSession) {
              setMessage(t('noSession'))
              return
            }
            setBusy('verify')
            setMessage(null)
            const response = await executeJson('/ue-verify --json')
            if (response === null) return
            setBusy(null)
            if (!response.ok) {
              setMessage(response.error)
              return
            }
            setInfo(response.data)
          }

          // A new session starts clean: stale results from the previous one must not be shown.
          React.useEffect(() => {
            sequence.current += 1
            setOpen(false)
            setInfo(null)
            setBusy(null)
            setMode('idle')
            setMessage(null)
            setPortValue('8000')
            setPosition(null)
            typed.current = false
          }, [sessionId])

          const closePanel = () => {
            const active = typeof document === 'undefined' ? null : document.activeElement
            const restore = panelRef.current !== null && active instanceof Node && panelRef.current.contains(active)
            setOpen(false)
            setMode('idle')
            setMessage(null)
            setPosition(null)
            if (restore && pillRef.current !== null) pillRef.current.focus()
          }

          const openPanel = () => {
            focusCardPending.current = true
            setOpen(true)
            setMode('idle')
            setMessage(null)
            // Show the current state at a glance: check once when nothing has succeeded yet.
            if ((info === null || info.ok !== true) && busy === null) void runVerify()
          }

          // Position the card above the pill, clamped into the viewport with a 12px inset; the
          // reference dialog anchors the same way (bottom = anchor top + 8px).
          React.useEffect(() => {
            if (!open) return
            const place = () => {
              const anchor = anchorRef.current
              if (anchor === null) return
              const rect = anchor.getBoundingClientRect()
              const width = Math.min(280, window.innerWidth - 24)
              const left = Math.max(12, Math.min(rect.left, window.innerWidth - width - 12))
              const bottom = Math.max(12, window.innerHeight - rect.top + 8)
              setPosition({ left, bottom })
            }
            place()
            window.addEventListener('resize', place)
            window.addEventListener('scroll', place, true)
            return () => {
              window.removeEventListener('resize', place)
              window.removeEventListener('scroll', place, true)
            }
          }, [open])

          // Move focus into the portaled card once it exists (Tab order would otherwise stay in
          // the slot subtree), and back into the card after a mode swap drops the focused control.
          React.useEffect(() => {
            if (!open || position === null || !focusCardPending.current) return
            focusCardPending.current = false
            const panel = panelRef.current
            if (panel !== null) panel.focus()
          }, [open, position, mode])

          // Outside pointer/click (keyboard activation fires click without pointerdown) and Escape
          // close the card; the pill toggles it.
          React.useEffect(() => {
            if (!open) return
            const inside = (target) => (anchorRef.current !== null && anchorRef.current.contains(target))
              || (panelRef.current !== null && panelRef.current.contains(target))
            const onPointerDown = (event) => {
              const target = event.target
              if (target instanceof Node && !inside(target)) closePanel()
            }
            const onClick = (event) => {
              const target = event.target
              if (target instanceof Node && !inside(target)) closePanel()
            }
            const onKeyDown = (event) => {
              if (event.key !== 'Escape') return
              closePanel()
              if (pillRef.current !== null) pillRef.current.focus()
            }
            document.addEventListener('pointerdown', onPointerDown, true)
            document.addEventListener('click', onClick, true)
            document.addEventListener('keydown', onKeyDown)
            return () => {
              document.removeEventListener('pointerdown', onPointerDown, true)
              document.removeEventListener('click', onClick, true)
              document.removeEventListener('keydown', onKeyDown)
            }
          }, [open])

          React.useEffect(() => {
            if (mode === 'port' && inputRef.current !== null) {
              inputRef.current.focus()
              inputRef.current.select()
            }
          }, [mode])

          const startPort = async () => {
            setMode('port')
            setMessage(null)
            typed.current = false
            if (info !== null && info.port !== undefined) {
              setPortValue(String(info.port))
              return
            }
            if (busy !== null) {
              // A check is in flight; its JSON carries the port. Start from the documented default.
              setPortValue('8000')
              return
            }
            setBusy('load')
            const response = await executeJson('/ue-port --json')
            if (response === null) return
            setBusy(null)
            if (response.ok && response.data.ok !== false && !typed.current && response.data.port !== undefined) {
              setPortValue(String(response.data.port))
            }
          }

          const cancelPort = () => {
            setMode('idle')
            setMessage(null)
            focusCardPending.current = true
          }

          const applyPort = async () => {
            if (busy !== null) return
            const value = String(portValue).trim()
            if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 65535) {
              setMessage(t('portInvalid'))
              return
            }
            setBusy('save')
            setMessage(null)
            const response = await executeJson(`/ue-port ${value} --json`)
            if (response === null) return
            setBusy(null)
            if (!response.ok) {
              setMessage(response.error)
              return
            }
            const data = response.data
            if (data.ok === false) {
              setMessage(data.action === 'invalid'
                ? t('portInvalid')
                : (typeof data.message === 'string' && data.message.length > 0 ? data.message : t('commandFailed')))
              return
            }
            // The old status belonged to the old port: show the new port as unverified, then verify
            // it. A command-level verification failure therefore cannot leave "connected" behind.
            setInfo({ ok: null, port: data.port, portSource: data.portSource, url: data.url })
            setMode('idle')
            focusCardPending.current = true
            setBusy('verify')
            const verify = await executeJson('/ue-verify --json')
            if (verify === null) return
            setBusy(null)
            if (verify.ok) setInfo(verify.data)
            else setMessage(verify.error)
          }

          const state = busy === 'verify'
            ? 'checking'
            : info === null || info.ok === null || info.ok === undefined
              ? 'idle'
              : info.ok === true
                ? 'ok'
                : 'failed'
          const statusText = state === 'checking'
            ? t('checking')
            : state === 'idle'
              ? t('notChecked')
              : state === 'ok'
                ? t('connected')
                : `${t('failedPrefix')}${(() => {
                  switch (info.failure) {
                    case 'unreachable': return t('failUnreachable')
                    case 'auth': return t('failAuth')
                    case 'protocol': return t('failProtocol')
                    case 'timeout': return t('failTimeout')
                    case 'empty': return t('failEmpty')
                    case 'cancelled': return t('failCancelled')
                    default: return t('failUnknown')
                  }
                })()}`
          const detail = info !== null && typeof info.detail === 'string' && info.detail.length > 0 ? info.detail : undefined
          const summary = info !== null && info.port !== undefined
            ? `:${info.port}`
            : state === 'checking'
              ? t('summaryChecking')
              : state === 'idle'
                ? t('summaryNotChecked')
                : state === 'ok'
                  ? t('summaryConnected')
                  : t('summaryNotConnected')
          const dash = t('unknownValue')
          const portText = info !== null && info.port !== undefined ? String(info.port) : dash
          const serviceText = info !== null && typeof info.service === 'string' && info.service.length > 0 ? info.service : dash
          const serviceTitle = info !== null && typeof info.service === 'string'
            ? [info.service, info.version].filter((part) => typeof part === 'string' && part.length > 0).join(' ')
            : undefined
          const protocolText = info !== null && typeof info.protocol === 'string' && info.protocol.length > 0 ? info.protocol : dash
          const toolsText = info !== null && typeof info.tools === 'number'
            ? `${info.tools}${t('toolsSuffix')}`
            : dash
          const trimmedPort = String(portValue).trim()
          const invalidPort = mode === 'port' && trimmedPort.length > 0 && !/^\d+$/.test(trimmedPort)
          const actionsIdle = busy !== null

          const anchor = h('span', { key: 'anchor', ref: anchorRef, className: 'ue-mcp-anchor' }, h('button', {
            ref: pillRef,
            type: 'button',
            className: 'ue-mcp-pill',
            onClick: open ? closePanel : openPanel,
            title: t('pillHint'),
            'aria-haspopup': 'dialog',
            'aria-expanded': open ? 'true' : 'false',
            'aria-controls': panelId,
            'data-ue-mcp': 'pill',
          }, [icon(14), h('span', { key: 'label' }, t('pill'))]))

          if (!open || position === null) {
            return h(React.Fragment, null, [h('style', { key: 'css' }, CSS), anchor])
          }

          const kvRows = [
            h('dt', { key: 'status-k' }, t('labelStatus')),
            h('dd', { key: 'status-v', title: detail === undefined ? statusText : `${statusText} — ${detail}`, 'data-ue-mcp': 'status' },
              h('span', { className: 'ue-mcp-state' }, [
                h('span', { key: 'dot', className: `ue-mcp-dot ue-mcp-dot-${state}`, 'aria-hidden': 'true' }),
                h('span', { key: 'text', className: 'ue-mcp-state-text' }, statusText),
              ])),
            h('dt', { key: 'port-k' }, t('labelPort')),
            h('dd', { key: 'port-v' }, mode === 'port'
              ? h('input', {
                ref: inputRef,
                id: inputId,
                type: 'text',
                inputMode: 'numeric',
                pattern: '[0-9]*',
                autoComplete: 'off',
                value: portValue,
                onChange: (event) => {
                  typed.current = true
                  setPortValue(event.target.value)
                  if (message !== null) setMessage(null)
                },
                onKeyDown: (event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    void applyPort()
                  } else if (event.key === 'Escape') {
                    event.stopPropagation()
                    cancelPort()
                  }
                },
                'aria-label': t('labelPort'),
                'aria-invalid': invalidPort ? 'true' : 'false',
                ...(message === null ? {} : { 'aria-describedby': messageId }),
                'data-ue-mcp': 'port-input',
                className: 'ue-mcp-input',
              })
              : h('span', { className: 'ue-mcp-num', 'data-ue-mcp': 'port' }, portText)),
            h('dt', { key: 'service-k' }, t('labelService')),
            h('dd', { key: 'service-v', title: serviceTitle, 'data-ue-mcp': 'service' }, serviceText),
            h('dt', { key: 'protocol-k' }, t('labelProtocol')),
            h('dd', { key: 'protocol-v', 'data-ue-mcp': 'protocol' }, protocolText),
            h('dt', { key: 'tools-k' }, t('labelTools')),
            h('dd', { key: 'tools-v', className: 'ue-mcp-num', 'data-ue-mcp': 'tools' }, toolsText),
          ]

          const actions = mode === 'port'
            ? [
              h('button', {
                key: 'apply',
                type: 'button',
                className: 'ue-mcp-action ue-mcp-action-accent',
                onClick: () => void applyPort(),
                'aria-disabled': busy !== null ? 'true' : 'false',
                'data-ue-mcp': 'port-apply',
              }, busy === 'save' ? t('saving') : t('confirm')),
              h('button', {
                key: 'cancel',
                type: 'button',
                className: 'ue-mcp-action',
                onClick: cancelPort,
                'data-ue-mcp': 'port-cancel',
              }, t('cancel')),
            ]
            : [
              h('button', {
                key: 'verify',
                type: 'button',
                className: 'ue-mcp-action',
                onClick: () => {
                  if (busy === null) void runVerify()
                },
                'aria-disabled': busy !== null ? 'true' : 'false',
                'data-ue-mcp': 'verify',
              }, busy === 'verify' ? t('verifying') : t('verify')),
              h('button', {
                key: 'port',
                type: 'button',
                className: 'ue-mcp-action',
                onClick: () => void startPort(),
                'data-ue-mcp': 'set-port',
              }, t('setPort')),
            ]

          const card = h('div', {
            key: 'card',
            ref: panelRef,
            id: panelId,
            role: 'dialog',
            'aria-label': t('title'),
            'aria-busy': busy !== null ? 'true' : 'false',
            tabIndex: -1,
            'data-ue-mcp': 'panel',
            className: 'ue-mcp-card',
            style: { left: `${position.left}px`, bottom: `${position.bottom}px` },
          }, [
            h('div', { key: 'head', className: 'ue-mcp-head' }, [
              h('span', { key: 'left', className: 'ue-mcp-head-left' }, [icon(16), h('span', { key: 'title', className: 'ue-mcp-title' }, t('title'))]),
              h('span', { key: 'summary', className: 'ue-mcp-summary', 'data-ue-mcp': 'summary' }, summary),
            ]),
            h('div', { key: 'rule', className: 'ue-mcp-rule' }),
            h('dl', { key: 'kv', className: 'ue-mcp-kv' }, kvRows),
            ...(message === null ? [] : [h('div', { key: 'message', id: messageId, className: 'ue-mcp-message', role: 'alert', 'data-ue-mcp': 'message' }, message)]),
            h('div', { key: 'actions', className: 'ue-mcp-actions' }, actions),
          ])

          return h(React.Fragment, null, [
            h('style', { key: 'css' }, CSS),
            anchor,
            ReactDOM.createPortal(card, document.body),
          ])
        }

        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock',
          id: 'unreal-engine-connection',
          order: 5,
          locale: NS,
        }, UnrealEngineControl))
      },
    }
  },
})
