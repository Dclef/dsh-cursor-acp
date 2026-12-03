// @ts-nocheck — 浏览器运行时脚本，`require` / `window.__ModuleLoader__` 由 DSH 宿主注入，不参与 Node 类型检查。
/**
 * Cursor ACP 的 Web Client（手写 ESM，零构建、零外部 UI 依赖）。
 *
 * Host 侧挂自包含 HTML 面板，这里把同一页面以无边框自适应高度 iframe
 * 融入 `settings.section`；数据全部走本插件自有的 `/plugins/dsh-cursor-acp/api/*`，
 * 不依赖任何远程服务或客户端挂载。
 *
 * 额度药丸保留在 `conversation.input.right` 位置，采用 DSH 原生令牌
 * （`--dsw-alias-*`）渲染，点击可展开各模型池进度浮层。
 */
window.__ModuleLoader__.load({
  id: 'dsh-bundle-cursor-acp',
  factory: (require) => {
    const module = { exports: {} }
    const exports = module.exports
    const react = require('react')
    const reactDom = require('react-dom')
    const h = react.createElement

    const PANEL_BASE = '/plugins/dsh-cursor-acp/'
    const API = {
      status: '/plugins/dsh-cursor-acp/api/status',
      usage: '/plugins/dsh-cursor-acp/api/usage',
      models: '/plugins/dsh-cursor-acp/api/models',
      accounts: '/plugins/dsh-cursor-acp/api/accounts',
      settings: '/plugins/dsh-cursor-acp/api/settings',
    }
    const SETTINGS_ID = 'dsh-cursor-acp'
    const PROVIDER_ID = 'cursor-acp'
    const RESIZE_EVENT = 'dsh-cursor-acp:resize'

    const FONT = 'var(--dsw-font-family, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", system-ui, sans-serif)'
    const MONO = 'ui-monospace, "Cascadia Code", SFMono-Regular, Consolas, monospace'

    const CARD = {
      padding: '18px 20px',
      borderRadius: '12px',
      border: '1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.2))',
      background: 'var(--dsw-alias-bg-layer-1, rgba(127,127,127,.06))',
      font: `13px/1.6 ${FONT}`,
      color: 'var(--dsw-alias-label-primary, inherit)',
    }
    const CODE = {
      display: 'block',
      marginTop: '10px',
      padding: '10px 12px',
      maxHeight: '180px',
      overflow: 'auto',
      whiteSpace: 'pre-wrap',
      wordBreak: 'break-all',
      font: `12px/1.5 ${MONO}`,
      color: 'var(--dsw-alias-label-secondary, inherit)',
      background: 'var(--dsw-alias-bg-layer-2, rgba(127,127,127,.12))',
      border: '1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.18))',
      borderRadius: '8px',
    }
    const BUTTON = {
      marginTop: '12px',
      padding: '6px 14px',
      font: `500 12.5px/1.2 ${FONT}`,
      color: 'var(--dsw-alias-label-primary, inherit)',
      background: 'var(--dsw-alias-bg-layer-2, rgba(127,127,127,.16))',
      border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.28))',
      borderRadius: '8px',
      cursor: 'pointer',
    }

    /*
     * 应用内浮层。
     *
     * 之前「面板 ↗」是个 `target="_blank"` 的链接：DSH 桌面端是 Electron，
     * 渲染进程默认拒绝新窗口，点击后既不弹窗也不报错 —— 表现就是"点了没反应"。
     * 这里改成 portal 到 body 的自包含浮层，面板本体仍由 Host HTTP 路由提供。
     */
    const OVERLAY = {
      position: 'fixed',
      inset: '0',
      zIndex: 120,
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      padding: '32px 24px',
      background: 'rgba(0,0,0,.42)',
      backdropFilter: 'blur(2px)',
    }
    const OVERLAY_PANEL = {
      width: 'min(1080px, 100%)',
      height: 'min(880px, 100%)',
      display: 'flex',
      flexDirection: 'column',
      overflow: 'hidden',
      borderRadius: '14px',
      background: 'var(--dsw-alias-bg-overlay, var(--dsw-alias-bg-layer-1, #191c25))',
      border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.26))',
      boxShadow: 'var(--dsw-alias-shadow-lv2, 0 20px 56px rgba(0,0,0,.46))',
      color: 'var(--dsw-alias-label-primary, inherit)',
    }
    const OVERLAY_HEAD = {
      display: 'flex',
      alignItems: 'center',
      gap: '10px',
      padding: '10px 12px',
      borderBottom: '1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.2))',
      font: `600 13px/1.4 ${FONT}`,
      flex: 'none',
    }
    const OVERLAY_CLOSE = {
      marginLeft: 'auto',
      width: '26px',
      height: '26px',
      display: 'inline-flex',
      alignItems: 'center',
      justifyContent: 'center',
      padding: '0',
      font: '13px/1 -apple-system, system-ui, sans-serif',
      color: 'var(--dsw-alias-label-secondary, inherit)',
      background: 'transparent',
      border: '1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.24))',
      borderRadius: '7px',
      cursor: 'pointer',
    }
    const OVERLAY_FRAME = {
      flex: '1 1 auto',
      width: '100%',
      minHeight: '0',
      border: '0',
      display: 'block',
      background: 'transparent',
    }

    let localeService
    const langOf = () => {
      try {
        const active = localeService?.getSnapshot?.()?.active ?? localeService?.getLocale?.()?.active
        if (typeof active === 'string' && active.toLowerCase().startsWith('en')) return 'en'
        if (typeof active === 'string' && active.toLowerCase().startsWith('zh')) return 'zh'
      } catch {}
      const docLang = typeof document !== 'undefined' ? String(document.documentElement?.lang || '') : ''
      return docLang.toLowerCase().startsWith('en') ? 'en' : 'zh'
    }

    async function jsonGet(url) {
      const response = await fetch(url, { credentials: 'same-origin' })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      return response.json()
    }

    function remainPctOf(bucket) {
      if (!bucket || bucket.disabled) return undefined
      if (typeof bucket.remainingPct === 'number' && Number.isFinite(bucket.remainingPct)) {
        return Math.max(0, Math.min(100, bucket.remainingPct))
      }
      if (typeof bucket.remainingFraction === 'number' && Number.isFinite(bucket.remainingFraction)) {
        return Math.max(0, Math.min(100, bucket.remainingFraction * 100))
      }
      if (typeof bucket.usedPct === 'number' && Number.isFinite(bucket.usedPct)) {
        return Math.max(0, Math.min(100, 100 - bucket.usedPct))
      }
      return undefined
    }

    function toneColor(pct, failed) {
      if (failed) return 'var(--dsw-alias-state-error-primary, #f87171)'
      if (pct === undefined) return 'var(--dsw-alias-label-tertiary, rgba(127,127,127,.6))'
      if (pct <= 10) return 'var(--dsw-alias-state-error-primary, #f87171)'
      if (pct <= 25) return 'var(--dsw-alias-state-warn-primary, #f59e0b)'
      return 'var(--dsw-alias-state-success-primary, #34d399)'
    }

    function formatShortDate(iso) {
      if (!iso) return ''
      const d = new Date(iso)
      if (Number.isNaN(d.getTime())) return ''
      const m = String(d.getMonth() + 1).padStart(2, '0')
      const day = String(d.getDate()).padStart(2, '0')
      const hh = String(d.getHours()).padStart(2, '0')
      const mm = String(d.getMinutes()).padStart(2, '0')
      return `${m}/${day} ${hh}:${mm}`
    }

    /** 无边框自适应高度 iframe：面板不可达时给出清晰诊断而不是空白。 */
    function HostFrame(props) {
      const [probe, setProbe] = react.useState(null)
      const [attempt, setAttempt] = react.useState(0)
      const [frameHeight, setFrameHeight] = react.useState(760)
      const frameRef = react.useRef(null)
      const lang = props.lang || 'zh'

      react.useEffect(() => {
        let alive = true
        const controller = new AbortController()
        fetch(API.status, { credentials: 'same-origin', signal: controller.signal })
          .then(async (response) => {
            const text = await response.text()
            if (alive) setProbe({ ok: response.ok, status: response.status, text: text.slice(0, 4000) })
          })
          .catch((error) => {
            if (alive) setProbe({ ok: false, status: 0, text: String((error && error.message) || error) })
          })
        return () => { alive = false; controller.abort() }
      }, [attempt])

      react.useEffect(() => {
        const onMessage = (event) => {
          if (event.origin !== window.location.origin) return
          if (frameRef.current && event.source !== frameRef.current.contentWindow) return
          const payload = event.data
          if (!payload || payload.type !== RESIZE_EVENT) return
          const next = Number(payload.height)
          if (Number.isFinite(next) && next > 120) {
            setFrameHeight(Math.max(360, Math.min(4800, Math.ceil(next) + 6)))
          }
        }
        window.addEventListener('message', onMessage)
        return () => window.removeEventListener('message', onMessage)
      }, [])

      if (probe === null) {
        return h('div', { style: Object.assign({}, CARD, { display: 'flex', alignItems: 'center', gap: '10px', opacity: .82 }) },
          h('span', {
            style: {
              width: '8px', height: '8px', borderRadius: '50%',
              background: 'var(--dsw-alias-brand-primary, #6366f1)',
            },
          }),
          h('span', null, lang === 'en' ? 'Connecting to Cursor ACP…' : '正在连接 Cursor ACP 面板…'))
      }
      if (!probe.ok) {
        return h('div', { style: CARD },
          h('div', { style: { fontWeight: 600, fontSize: '14px' } }, lang === 'en' ? 'Panel unavailable' : '面板暂不可用'),
          h('div', { style: { color: 'var(--dsw-alias-label-secondary, inherit)', opacity: .8, marginTop: '4px' } },
            lang === 'en'
              ? `The host HTTP surface did not answer (HTTP ${probe.status}). Restart DSH once to mount the routes.`
              : `宿主 HTTP 路由未响应（HTTP ${probe.status}）。重启一次 DSH 以挂载路由。`),
          h('pre', { style: CODE }, probe.text),
          h('button', { type: 'button', style: BUTTON, onClick: () => { setProbe(null); setAttempt((n) => n + 1) } },
            lang === 'en' ? 'Retry' : '重试'))
      }
      return h('iframe', {
        ref: frameRef,
        src: `${PANEL_BASE}?lang=${lang === 'en' ? 'en' : 'zh'}&embed=1`,
        title: props.title || 'Cursor ACP',
        style: Object.assign({
          width: '100%',
          height: `${frameHeight}px`,
          border: '0',
          display: 'block',
          background: 'transparent',
          overflow: 'hidden',
        }, props.style),
      })
    }

    /** 设置页：无外框嵌套，直接融入 DSH 设置滚动区。 */
    function CursorAcpSettings() {
      const lang = langOf()
      return h('div', { style: { width: '100%', minHeight: '360px' } },
        h(HostFrame, { title: 'Cursor ACP', lang }))
    }

    /** 输入框旁额度药丸：原生令牌胶囊 + 点击展开各池明细浮层。 */
    function CursorAcpQuotaPill(props) {
      const store = props.store
      const snapshot = react.useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
      const isCursor = snapshot?.current?.provider === PROVIDER_ID
      const [quota, setQuota] = react.useState(null)
      const [open, setOpen] = react.useState(false)
      const [hovered, setHovered] = react.useState(false)
      const [busy, setBusy] = react.useState(false)
      const [panelOpen, setPanelOpen] = react.useState(false)
      const wrapRef = react.useRef(null)
      const lang = langOf()

      const fetchUsage = react.useCallback((force) => {
        setBusy(true)
        return jsonGet(`${API.usage}${force ? '?force=1' : ''}`)
          .then((data) => { setQuota(data) })
          .catch(() => { setQuota({ status: 'error', groups: [], error: { message: 'unavailable' } }) })
          .finally(() => { setBusy(false) })
      }, [])

      react.useEffect(() => {
        if (!isCursor) {
          setOpen(false)
          return undefined
        }
        let alive = true
        const load = () => {
          jsonGet(API.usage)
            .then((data) => { if (alive) setQuota(data) })
            .catch(() => { if (alive) setQuota({ status: 'error', groups: [], error: { message: 'unavailable' } }) })
        }
        load()
        const timer = setInterval(load, 300000)
        return () => { alive = false; clearInterval(timer) }
      }, [isCursor])

      react.useEffect(() => {
        if (!open) return undefined
        const onDown = (ev) => {
          if (wrapRef.current && !wrapRef.current.contains(ev.target)) setOpen(false)
        }
        const onKey = (ev) => {
          if (ev.key === 'Escape') setOpen(false)
        }
        document.addEventListener('mousedown', onDown)
        document.addEventListener('keydown', onKey)
        return () => {
          document.removeEventListener('mousedown', onDown)
          document.removeEventListener('keydown', onKey)
        }
      }, [open])

      // 面板浮层：开启时锁住滚动、Escape 关闭，避免和页面滚动互相打架。
      react.useEffect(() => {
        if (!panelOpen) return undefined
        const onKey = (ev) => {
          if (ev.key === 'Escape') {
            ev.stopPropagation()
            setPanelOpen(false)
          }
        }
        const previousOverflow = document.body.style.overflow
        document.body.style.overflow = 'hidden'
        document.addEventListener('keydown', onKey, true)
        return () => {
          document.body.style.overflow = previousOverflow
          document.removeEventListener('keydown', onKey, true)
        }
      }, [panelOpen])

      if (!isCursor) return null
      const failed = quota?.status === 'error'
      const groups = (quota && Array.isArray(quota.groups)) ? quota.groups : []
      let pct
      for (const group of groups) {
        for (const bucket of group.buckets || []) {
          const val = remainPctOf(bucket)
          if (val !== undefined) pct = pct === undefined ? val : Math.min(pct, val)
        }
      }
      const rounded = pct === undefined ? undefined : Math.round(pct)
      const dotColor = toneColor(pct, failed)
      const label = failed
        ? (lang === 'en' ? 'Cursor · offline' : 'Cursor · 不可用')
        : rounded === undefined
          ? (lang === 'en' ? 'Cursor ···' : 'Cursor ···')
          : `Cursor ${rounded}%`

      const pillStyle = {
        display: 'inline-flex',
        alignItems: 'center',
        gap: '6px',
        height: '24px',
        padding: '0 9px',
        font: `500 12px/1 ${FONT}`,
        fontVariantNumeric: 'tabular-nums',
        color: hovered || open
          ? 'var(--dsw-alias-label-primary, inherit)'
          : 'var(--dsw-alias-label-secondary, inherit)',
        background: hovered || open
          ? 'var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,.18))'
          : 'var(--dsw-alias-bg-layer-2, rgba(127,127,127,.12))',
        border: `1px solid ${open
          ? 'var(--dsw-alias-border-l2, rgba(127,127,127,.32))'
          : 'var(--dsw-alias-border-l1, rgba(127,127,127,.20))'}`,
        borderRadius: '999px',
        whiteSpace: 'nowrap',
        cursor: 'pointer',
        transition: 'background .15s ease, border-color .15s ease, color .15s ease',
      }

      const popover = open ? h('div', {
        role: 'dialog',
        'aria-label': lang === 'en' ? 'Cursor quota details' : 'Cursor 周期额度详情',
        style: {
          position: 'absolute',
          bottom: 'calc(100% + 8px)',
          right: '0',
          width: '264px',
          padding: '12px 14px',
          borderRadius: '12px',
          background: 'var(--dsw-alias-bg-overlay, var(--dsw-alias-bg-layer-1, #191c25))',
          border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.26))',
          boxShadow: 'var(--dsw-alias-shadow-lv2, 0 12px 32px rgba(0,0,0,.34))',
          color: 'var(--dsw-alias-label-primary, inherit)',
          font: `12px/1.45 ${FONT}`,
          zIndex: 95,
        },
      },
        h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', marginBottom: '10px' } },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0 } },
            h('strong', { style: { fontSize: '12.5px', fontWeight: 650 } }, lang === 'en' ? 'Cursor Quota' : 'Cursor 额度'),
            quota?.plan ? h('span', {
              style: {
                fontSize: '10.5px', padding: '1px 6px', borderRadius: '999px',
                background: 'var(--dsw-alias-bg-layer-2, rgba(127,127,127,.14))',
                color: 'var(--dsw-alias-label-secondary, inherit)',
              },
            }, quota.plan) : null),
          h('button', {
            type: 'button',
            disabled: busy,
            onClick: (ev) => { ev.stopPropagation(); fetchUsage(true) },
            style: {
              padding: '2px 8px', height: '22px', borderRadius: '6px',
              border: '1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.22))',
              background: 'transparent', color: 'var(--dsw-alias-label-secondary, inherit)',
              font: 'inherit', fontSize: '11px', cursor: busy ? 'default' : 'pointer', opacity: busy ? .55 : 1,
            },
          }, busy ? (lang === 'en' ? 'Refreshing…' : '刷新中…') : (lang === 'en' ? 'Refresh' : '刷新'))),

        failed
          ? h('div', { style: { color: 'var(--dsw-alias-state-error-primary, #f87171)', fontSize: '12px', padding: '4px 0' } },
              quota?.error?.message || (lang === 'en' ? 'Quota unavailable' : '无法获取额度'))
          : groups.length === 0
            ? h('div', { style: { color: 'var(--dsw-alias-label-tertiary, inherit)', padding: '6px 0' } },
                lang === 'en' ? 'Loading usage…' : '正在读取额度…')
            : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '9px' } },
                groups.map((group, idx) => {
                  const b = (group.buckets && group.buckets[0]) || null
                  const r = remainPctOf(b)
                  const barColor = toneColor(r, false)
                  return h('div', { key: group.id || idx },
                    h('div', { style: { display: 'flex', justifyContent: 'space-between', gap: '8px', marginBottom: '4px' } },
                      h('span', { style: { color: 'var(--dsw-alias-label-secondary, inherit)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
                        group.name || (b && b.name) || ''),
                      h('span', { style: { fontVariantNumeric: 'tabular-nums', fontWeight: 600 } },
                        r === undefined ? '—' : `${Math.round(r)}%`)),
                    h('div', {
                      style: {
                        height: '4px', borderRadius: '999px', overflow: 'hidden',
                        background: 'var(--dsw-alias-border-l1, rgba(127,127,127,.2))',
                      },
                    }, h('div', {
                      style: {
                        height: '100%', borderRadius: '999px',
                        width: `${r === undefined ? 0 : Math.round(r)}%`,
                        background: barColor,
                        transition: 'width .25s ease',
                      },
                    })))
                })),

        h('div', {
          style: {
            display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px',
            marginTop: '10px', paddingTop: '8px',
            borderTop: '1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.16))',
            fontSize: '11px', color: 'var(--dsw-alias-label-tertiary, inherit)',
          },
        },
          h('span', null, quota?.billingCycleEnd
            ? `${lang === 'en' ? 'Resets' : '重置'} ${formatShortDate(quota.billingCycleEnd)}`
            : ''),
          h('button', {
            type: 'button',
            onClick: (ev) => { ev.stopPropagation(); setPanelOpen(true) },
            title: lang === 'en' ? 'Open the Cursor ACP panel' : '打开 Cursor ACP 面板',
            style: {
              padding: '2px 8px',
              height: '22px',
              borderRadius: '6px',
              border: '1px solid transparent',
              background: 'transparent',
              color: 'var(--dsw-alias-brand-primary, #6366f1)',
              font: 'inherit',
              fontSize: '11px',
              fontWeight: 600,
              cursor: 'pointer',
            },
          }, lang === 'en' ? 'Panel' : '面板'))) : null

      // 浮层：portal 到 body，避开输入区祖先可能建立的包含块（transform/filter）。
      const panelOverlay = panelOpen ? reactDom.createPortal(
        h('div', {
          style: OVERLAY,
          role: 'presentation',
          onClick: (ev) => { if (ev.target === ev.currentTarget) setPanelOpen(false) },
        },
          h('div', {
            style: OVERLAY_PANEL,
            role: 'dialog',
            'aria-modal': 'true',
            'aria-label': lang === 'en' ? 'Cursor ACP panel' : 'Cursor ACP 面板',
          },
            h('div', { style: OVERLAY_HEAD },
              h('span', null, 'Cursor ACP'),
              h('button', {
                type: 'button',
                style: OVERLAY_CLOSE,
                'aria-label': lang === 'en' ? 'Close panel' : '关闭面板',
                title: lang === 'en' ? 'Close (Esc)' : '关闭（Esc）',
                onClick: () => setPanelOpen(false),
              }, '✕')),
            h('iframe', {
              src: `${PANEL_BASE}?lang=${lang === 'en' ? 'en' : 'zh'}`,
              title: 'Cursor ACP',
              style: OVERLAY_FRAME,
            }))),
        document.body) : null

      return h(react.Fragment, null,
        h('span', { ref: wrapRef, style: { position: 'relative', display: 'inline-flex', alignItems: 'center' } },
          h('button', {
            type: 'button',
            style: pillStyle,
            title: failed
              ? (quota?.error?.message || label)
              : (lang === 'en' ? 'Click to view Cursor billing-cycle quota' : '点击查看 Cursor 周期额度明细'),
            'aria-expanded': open ? 'true' : 'false',
            onMouseEnter: () => setHovered(true),
            onMouseLeave: () => setHovered(false),
            onClick: () => setOpen((v) => !v),
          },
            h('span', {
              style: {
                width: '6px', height: '6px', borderRadius: '50%',
                background: dotColor, flex: 'none',
              },
            }),
            h('span', null, label)),
          popover),
        panelOverlay)
    }

    function apply(ctx) {
      ctx.inject(['locale'], (injected) => {
        localeService = injected.get('locale')
        return undefined
      })
      const seats = []
      const slotsSeat = ctx.inject(['slots'], (injected) => {
        const slots = injected.get('slots')
        if (slots === undefined || typeof slots.register !== 'function' || typeof slots.inject !== 'function') {
          console.warn('[dsh-cursor-acp] slots 服务不可用，设置页与额度药丸未注册')
          return undefined
        }
        const seat = (slotName, order, label, component, inject) => {
          const meta = { name: slotName, id: SETTINGS_ID, order, label: () => label() }
          if (inject) meta.inject = inject
          const release = slots.inject(slotName, () => slots.register(meta, component))
          seats.push(release)
          return release
        }
        seat('settings.section', 63,
          () => (langOf() === 'en' ? 'Cursor ACP' : 'Cursor ACP 模型'),
          CursorAcpSettings, undefined)
        seat('conversation.input.right', 1003,
          () => 'Cursor ACP quota',
          CursorAcpQuotaPill,
          (sessionId) => {
            const dirs = ctx.get?.('modelDirectories')
            return { store: dirs?.directoryFor?.(sessionId)?.store }
          })
        return undefined
      })
      ctx.effect(() => () => {
        for (const release of seats) {
          try { release?.() } catch (error) {
            console.warn('[dsh-cursor-acp] releasing a Cursor ACP seat failed:', error)
          }
        }
        seats.length = 0
        try { slotsSeat?.() } catch (error) {
          console.warn('[dsh-cursor-acp] releasing the slots seat failed:', error)
        }
      })
    }

    exports.name = 'dsh-bundle-cursor-acp-client'
    exports.apply = apply
    exports.inject = []
    return module.exports
  },
})
