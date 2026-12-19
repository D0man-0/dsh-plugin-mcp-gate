/**
 * MCP gate, browser half.
 *
 * One `conversation.session.header.utilities` entry: a single compact button
 * that opens a dropdown list of every gated MCP server, each with a switch and
 * a tool count. Clicking a switch posts to the Host route
 * `api/mcp-gate/toggle`; the Host applies the same state as the model's
 * per-server gate tools, so both paths stay in sync.
 *
 * The list is built from the Host's configuration, so adding a server to the
 * bundle's `servers` map adds a row here without client changes.
 *
 * Status arrives from `api/mcp-gate/status` (the document-relative form of the
 * Connection exact Fetch path), polled while the page is visible.
 */
window.__ModuleLoader__.load({
  id: 'dsh-plugin-mcp-gate',
  factory(require) {
    const React = require('react')
    const { createPortal } = require('react-dom')
    const { useCallback, useEffect, useRef, useState } = React
    const h = React.createElement

    const NS = 'mcpGate'
    const STATUS = 'api/mcp-gate/status'
    const TOGGLE = 'api/mcp-gate/toggle'
    const POLL_MS = 4000
    const STYLE_ID = 'dsh-plugin-mcp-gate-styles'

    const en = {
      'open': 'MCP tool gate',
      'title': 'MCP tools',
      'hint': 'Choose which MCP servers the model can use',
      'empty': 'No MCP servers are configured.',
      'toggle': 'Give {name} tools to the model',
      'state.on': 'on',
      'state.off': 'off',
      'state.starting': 'starting…',
      'state.failed': 'failed',
      'count': '{visible} of {total}',
      'count.unknown': '—',
      'failed': 'MCP gate unavailable',
    }
    const ru = {
      'open': 'Шлюз инструментов MCP',
      'title': 'Инструменты MCP',
      'hint': 'Выберите, какие MCP-серверы доступны модели',
      'empty': 'MCP-серверы не настроены.',
      'toggle': 'Выдать модели инструменты {name}',
      'state.on': 'вкл',
      'state.off': 'выкл',
      'state.starting': 'запуск…',
      'state.failed': 'ошибка',
      'count': '{visible} из {total}',
      'count.unknown': '—',
      'failed': 'Шлюз MCP недоступен',
    }

    const CSS = `
.mg-trigger { display: inline-flex; align-items: center; gap: 6px; height: 26px; padding: 0 8px;
  border: 1px solid var(--dsw-alias-border-l2); border-radius: 6px; background: transparent;
  color: var(--dsw-alias-label-secondary); font: inherit; font-size: 12px; line-height: 1;
  cursor: pointer; white-space: nowrap; }
.mg-trigger:hover { background: var(--dsw-alias-interactive-bg-hover); }
.mg-trigger:focus-visible { outline: 2px solid var(--dsw-alias-label-primary-bluish); outline-offset: 1px; }
.mg-trigger[data-any='true'] { color: var(--dsw-alias-label-primary); }
.mg-dot { width: 7px; height: 7px; border-radius: 50%; flex: none;
  background: var(--dsw-alias-label-tertiary); }
.mg-trigger[data-any='true'] .mg-dot { background: var(--dsw-alias-state-business-primary); }
.mg-panel { position: fixed; z-index: 3000; min-width: 240px; padding: 6px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, .35)); border-radius: 10px;
  background: var(--dsw-alias-bg-module-platform, var(--dsw-alias-bg-base, #1c1d21));
  box-shadow: 0 12px 32px rgba(0, 0, 0, .22); }
.mg-head { padding: 6px 8px 8px; color: var(--dsw-alias-label-secondary);
  font-size: 12px; font-weight: 500; }
.mg-hint { padding: 0 8px 6px; color: var(--dsw-alias-label-tertiary); font-size: 11px; }
.mg-row { display: flex; align-items: center; gap: 10px; width: 100%;
  padding: 6px 8px; border: 0; border-radius: 6px; background: transparent;
  color: var(--dsw-alias-label-primary); font: inherit; font-size: 13px; line-height: 1.2;
  text-align: left; cursor: pointer; }
.mg-row:hover { background: var(--dsw-alias-interactive-bg-hover); }
.mg-row:focus-visible { outline: 2px solid var(--dsw-alias-label-primary-bluish); outline-offset: -2px; }
.mg-row[data-busy='true'] { opacity: .55; cursor: progress; }
.mg-name { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.mg-count { flex: none; color: var(--dsw-alias-label-tertiary); font-size: 12px;
  font-variant-numeric: tabular-nums; }
.mg-switch { position: relative; flex: none; width: 34px; height: 20px; border-radius: 10px;
  background: var(--dsw-alias-border-l3, rgba(127, 127, 127, .45)); transition: background .15s ease; }
.mg-switch::after { content: ''; position: absolute; top: 2px; left: 2px; width: 16px; height: 16px;
  border-radius: 50%; background: var(--dsw-alias-label-on-color, #fff);
  transition: transform .15s ease; }
.mg-row[data-on='true'] .mg-switch { background: var(--dsw-alias-state-business-primary); }
.mg-row[data-on='true'] .mg-switch::after { transform: translateX(14px); }
`

    /** Attach the stylesheet once; the caller removes it on disposal. */
    function ensureStyles() {
      const existing = document.getElementById(STYLE_ID)
      if (existing !== null) return existing
      const tag = document.createElement('style')
      tag.id = STYLE_ID
      tag.textContent = CSS
      document.head.appendChild(tag)
      return tag
    }

    /**
     * Header trigger plus the anchored list of per-server switches.
     * @param {{ t?: (key: string, params?: Record<string, unknown>) => string }} props - slot props.
     * @returns {object} rendered trigger.
     */
    function GateMenu(props) {
      const t = typeof props?.t === 'function' ? props.t : (key) => key
      const sessionId = typeof props?.sessionId === 'string' ? props.sessionId : ''
      const statusUrl = sessionId.length > 0 ? `${STATUS}?session=${encodeURIComponent(sessionId)}` : ''
      const [servers, setServers] = useState(null)
      const [open, setOpen] = useState(false)
      const [anchor, setAnchor] = useState(null)
      const [busyKey, setBusyKey] = useState('')
      const triggerRef = useRef(null)
      const panelRef = useRef(null)
      const alive = useRef(true)

      const load = useCallback(async () => {
        if (statusUrl.length === 0) return
        try {
          const response = await fetch(statusUrl, { cache: 'no-store' })
          if (!response.ok) return
          const body = await response.json()
          if (!alive.current) return
          setServers(Array.isArray(body?.servers) ? body.servers : [])
        } catch {
          // Keep the last known state; the next poll retries.
        }
      }, [statusUrl])

      useEffect(() => {
        alive.current = true
        void load()
        const tick = () => {
          if (typeof document !== 'undefined' && document.hidden === true) return
          void load()
        }
        const timer = setInterval(tick, POLL_MS)
        document.addEventListener('visibilitychange', tick)
        return () => {
          alive.current = false
          clearInterval(timer)
          document.removeEventListener('visibilitychange', tick)
        }
      }, [load])

      const toggle = useCallback(async (key) => {
        if (sessionId.length === 0) return
        setBusyKey(key)
        try {
          const response = await fetch(TOGGLE, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ server: key, session: sessionId }),
            cache: 'no-store',
          })
          if (response.ok) {
            const body = await response.json()
            if (alive.current && Array.isArray(body?.servers)) setServers(body.servers)
          }
        } catch {
          // The next poll restores the authoritative state.
        } finally {
          if (alive.current) setBusyKey('')
        }
      }, [sessionId])

      // Switching chats shows that chat's own state: drop the previous list and
      // close the panel before the first read of the new Session completes.
      useEffect(() => {
        setServers(null)
        setOpen(false)
        setAnchor(null)
      }, [sessionId])

      // Anchor the panel to the trigger, and keep it inside the viewport.
      const show = useCallback(() => {
        const rect = triggerRef.current?.getBoundingClientRect()
        if (rect === undefined || rect === null) return
        const width = 240
        const left = Math.min(Math.max(8, rect.right - width), Math.max(8, window.innerWidth - width - 8))
        setAnchor({ left, top: rect.bottom + 6 })
        setOpen(true)
        void load()
      }, [load])

      useEffect(() => {
        if (!open) return undefined
        const onPointerDown = (event) => {
          const target = event.target
          if (panelRef.current?.contains(target) === true) return
          if (triggerRef.current?.contains(target) === true) return
          setOpen(false)
        }
        const onKeyDown = (event) => {
          if (event.key === 'Escape') {
            setOpen(false)
            triggerRef.current?.focus?.()
          }
        }
        const close = () => setOpen(false)
        document.addEventListener('pointerdown', onPointerDown, true)
        document.addEventListener('keydown', onKeyDown, true)
        window.addEventListener('resize', close)
        window.addEventListener('scroll', close, true)
        return () => {
          document.removeEventListener('pointerdown', onPointerDown, true)
          document.removeEventListener('keydown', onKeyDown, true)
          window.removeEventListener('resize', close)
          window.removeEventListener('scroll', close, true)
        }
      }, [open])

      if (sessionId.length === 0) return null
      const list = Array.isArray(servers) ? servers : []
      const anyOpen = list.some(server => server?.open === true)
      const triggerTitle = `${t('open')} · ${t('hint')}`

      const panel = open && anchor !== null && typeof document !== 'undefined'
        ? createPortal(
          h('div', {
            className: 'mg-panel',
            ref: panelRef,
            role: 'dialog',
            'aria-label': t('title'),
            style: { left: `${anchor.left}px`, top: `${anchor.top}px` },
          }, [
            h('div', { key: 'head', className: 'mg-head' }, t('title')),
            h('div', { key: 'hint', className: 'mg-hint' }, t('hint')),
            ...(list.length === 0
              ? [h('div', { key: 'empty', className: 'mg-hint' }, t('empty'))]
              : list.map(server => {
                const isOpen = server?.open === true
                const label = String(server?.label ?? server?.key ?? 'MCP')
                const total = Number(server?.total ?? 0)
                const remembered = Number(server?.remembered ?? 0)
                const connected = server?.connected === true
                const visible = isOpen ? Number(server?.visible ?? 0) : 0
                const state = String(server?.state ?? '')
                const shown = total > 0 ? total : remembered
                const countText = isOpen && connected !== true
                  ? state === 'failed' ? t('state.failed') : t('state.starting')
                  : shown > 0
                    ? t('count', { visible, total: shown })
                    : t('count.unknown')
                return h('button', {
                  key: String(server?.key ?? label),
                  type: 'button',
                  className: 'mg-row',
                  role: 'switch',
                  'aria-checked': isOpen,
                  'data-on': isOpen ? 'true' : 'false',
                  'data-busy': busyKey === server?.key ? 'true' : 'false',
                  title: `${t('toggle', { name: label })} · ${t(isOpen ? 'state.on' : 'state.off')}`,
                  onClick: () => { void toggle(String(server?.key)) },
                }, [
                  h('span', { key: 'name', className: 'mg-name' }, label),
                  h('span', { key: 'count', className: 'mg-count' }, countText),
                  h('span', { key: 'switch', className: 'mg-switch', 'aria-hidden': 'true' }),
                ])
              })),
          ]),
          document.body,
        )
        : null

      return h(React.Fragment, null, [
        h('button', {
          key: 'trigger',
          ref: triggerRef,
          type: 'button',
          className: 'mg-trigger',
          'data-any': anyOpen ? 'true' : 'false',
          'aria-haspopup': 'dialog',
          'aria-expanded': open,
          title: triggerTitle,
          'aria-label': triggerTitle,
          onClick: () => {
            if (open) setOpen(false)
            else show()
          },
        }, [
          h('span', { key: 'dot', className: 'mg-dot', 'aria-hidden': 'true' }),
          h('span', { key: 'label' }, 'MCP'),
        ]),
        panel === null ? null : h(React.Fragment, { key: 'panel' }, panel),
      ])
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => {
          const tag = ensureStyles()
          return () => {
            tag?.remove()
          }
        }, 'mcp-gate: styles')
        ctx.effect(() => ctx.locale.register(NS, { en, ru }), 'mcp-gate: dictionaries')
        ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
          name: 'conversation.session.header.utilities',
          id: 'mcp-gate',
          order: 1,
          locale: NS,
        }, GateMenu))
      },
    }
  },
})
