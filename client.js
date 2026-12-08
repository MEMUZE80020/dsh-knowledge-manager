window.__ModuleLoader__.load({
  id: 'dsh-knowledge-manager',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useCallback, useRef } = React

    // Responsive hook — measures the container itself, so the same component
    // adapts whether it renders on the main page or inside the right sidebar.
    function useResponsive() {
      const ref = useRef(null)
      const [w, setW] = useState(typeof window !== 'undefined' ? Math.max(0, window.innerWidth - 208) : 1400)
      useEffect(() => {
        if (typeof window === 'undefined') return undefined
        const measure = () => {
          const el = ref.current
          const width = el && el.clientWidth ? el.clientWidth : Math.max(0, window.innerWidth - 208)
          setW((prev) => (Math.abs(prev - width) < 2 ? prev : width))
        }
        measure()
        let ro = null
        if (typeof ResizeObserver !== 'undefined') {
          ro = new ResizeObserver(measure)
          if (ref.current) ro.observe(ref.current)
        }
        window.addEventListener('resize', measure)
        return () => {
          window.removeEventListener('resize', measure)
          if (ro) ro.disconnect()
        }
      }, [])
      const isMobile = w < 640
      const isTablet = w < 1024 && !isMobile
      return { ref, w, isMobile, isTablet }
    }

    const PANEL_ID = 'dsh-knowledge-manager'
    let KB_VERSION = '0.3.7'
    const API = `${(typeof window !== 'undefined' && window.__KB_API_BASE__) || ''}/kb-api`

    let pendingSection = ''
    let cachedUpdate = null
    let updateTimer = null
    // An update that has been written to disk but is not running yet. Kept in
    // localStorage so reopening the panel (or a fresh browser tab) still says
    // so, instead of silently showing the old build and the update badge again.
    const PENDING_KEY = 'kb-pending-update'
    function readPendingUpdate() {
      try {
        const raw = window.localStorage.getItem(PENDING_KEY)
        if (!raw) return null
        const value = JSON.parse(raw)
        return value && typeof value.version === 'string' ? value : null
      } catch {
        return null
      }
    }
    function writePendingUpdate(value) {
      try {
        if (!value) window.localStorage.removeItem(PENDING_KEY)
        else window.localStorage.setItem(PENDING_KEY, JSON.stringify(value))
      } catch {
        /* private mode or a hostile host: the in-memory state still works */
      }
    }
    function checkUpdateGlobal(force) {
      if (!force && cachedUpdate && Date.now() - cachedUpdate.at < 10 * 60 * 1000) return Promise.resolve(cachedUpdate)
      // The answer names the version on disk, so it must never come from a
      // browser cache: right after an update it would still say the old one.
      return fetch(`${API}/update-check?t=${Date.now()}`)
        .then((r) => r.json())
        .then((data) => {
          const latest = String(data?.latest || '')
          // The server reads the installed package.json, so the label cannot drift
          // from the build the way a hard-coded constant did (0.3.3 shipped with
          // 0.3.2 here and kept offering an update to itself).
          const current = String(data?.current || KB_VERSION)
          KB_VERSION = current
          const hasNew = latest ? cmpVersion(latest, current) > 0 : false
          cachedUpdate = { at: Date.now(), current, latest, url: data?.url || '', body: data?.body || '', hasNew }
          try {
            window.dispatchEvent(new CustomEvent('kb-update', { detail: cachedUpdate }))
          } catch {
            /* ignore */
          }
          return cachedUpdate
        })
        .catch(() => null)
    }
    function startUpdateWatcher() {
      checkUpdateGlobal(false)
      if (updateTimer) clearInterval(updateTimer)
      updateTimer = setInterval(() => checkUpdateGlobal(true), 10 * 60 * 1000)
    }
    let pendingFlashId = ''
    function flashEntryRow(id) {
      try {
        for (const el of document.querySelectorAll('.kb-flash')) el.classList.remove('kb-flash')
        const target = document.querySelector(`[data-kb-id="${id}"]`)
        if (!target) return false
        target.scrollIntoView({ block: 'center', behavior: 'smooth' })
        void target.offsetWidth
        target.classList.add('kb-flash')
        return true
      } catch {
        return false
      }
    }

    function openKnowledgePage(section = 'entries', flashId = '', deleted = false) {
      pendingSection = deleted ? 'trash' : section
      pendingFlashId = flashId
      try {
        window.dispatchEvent(new CustomEvent('dsh-kb-section', { detail: { section: pendingSection, flashId } }))
      } catch {
        /* ignore */
      }
      try {
        window.__KB_OPEN_TAB__?.()
      } catch {
        /* right tab may be unavailable */
      }
    }
    function broadcastSection(section, flashId = '') {
      pendingSection = section
      pendingFlashId = flashId
      try {
        window.dispatchEvent(new CustomEvent('dsh-kb-section', { detail: { section, flashId } }))
      } catch {
        /* ignore */
      }
    }

    async function api(path, options = {}, timeoutMs = 30000) {
      let signal = options.signal
      let timer = null
      if (!signal && timeoutMs > 0 && typeof AbortController === 'function') {
        const controller = new AbortController()
        signal = controller.signal
        timer = setTimeout(() => controller.abort(), timeoutMs)
      }
      try {
        const res = await fetch(`${API}/${path}`, { ...options, signal })
        if (!res.ok) throw new Error(`${res.status} ${res.statusText}`)
        return res.json()
      } catch (error) {
        if (error?.name === 'AbortError') throw new Error(`请求超时（${Math.round(timeoutMs / 1000)} 秒）`)
        throw error
      } finally {
        if (timer) clearTimeout(timer)
      }
    }
    // Syncs and uploads can legitimately take minutes, so POSTs opt out of the timeout.
    const post = (path, body, signal) =>
      api(
        path,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
          signal,
        },
        0,
      )

    const NAV = [
      {
        group: '知识',
        items: [
          { key: 'entries', label: '条目管理', hint: '搜索、筛选、详情与历史' },
          { key: 'trash', label: '已删除条目', hint: '墓碑与还原' },
          { key: 'added', label: '新增记录', hint: '常规浅绿 / 敏感浅红' },
          { key: 'uncertain', label: '疑似记录', hint: '待归类，批量处理' },
        ],
      },
      {
        group: '库',
        items: [
          { key: 'libs', label: '本地库', hint: '本机的知识库与占用' },
          { key: 'cloud', label: '云端库', hint: '连接地址与云端副本' },
          { key: 'sync', label: '备份与恢复', hint: '手动备份、导入与回滚' },
          { key: 'settings', label: '设置', hint: '同步、备份、注入与安全' },
        ],
      },
      {
        group: '帮助',
        items: [
          { key: 'guide', label: '教学文档', hint: '部署、接入与排障' },
          { key: 'stats', label: '统计', hint: '条数与分布' },
        ],
      },
    ]

    const muted = { opacity: 0.6, fontSize: 12 }
    const hair = '1px solid color-mix(in srgb, currentColor 13%, transparent)'
    const strong = 'color-mix(in srgb, currentColor 12%, transparent)'
    const soft = 'color-mix(in srgb, currentColor 6%, transparent)'
    const GREEN = 'color-mix(in srgb, #2e9a6a 16%, transparent)'
    const RED = 'color-mix(in srgb, #c0392b 16%, transparent)'

    const shell = { display: 'flex', height: '100%', minHeight: 0, fontSize: 13, lineHeight: 1.5 }
    const nav = {
      width: 208,
      flex: '0 0 208px',
      borderRight: hair,
      padding: '18px 10px',
      display: 'flex',
      flexDirection: 'column',
      gap: 14,
      overflow: 'auto',
      boxSizing: 'border-box',
    }
    const content = { flex: 1, minWidth: 0, padding: '20px 24px', overflow: 'auto', boxSizing: 'border-box' }
    const navItem = (active) => ({
      display: 'flex',
      flexDirection: 'column',
      gap: 2,
      padding: '8px 10px',
      borderRadius: 8,
      border: 'none',
      background: active ? strong : 'transparent',
      color: 'inherit',
      textAlign: 'left',
      cursor: 'pointer',
      font: 'inherit',
      width: '100%',
    })
    const card = { border: hair, borderRadius: 10, padding: '14px 16px', display: 'flex', flexDirection: 'column', gap: 8 }
    const btn = {
      border: hair,
      borderRadius: 8,
      background: 'transparent',
      color: 'inherit',
      font: 'inherit',
      padding: '5px 12px',
      cursor: 'pointer',
    }
    const btnPrimary = { ...btn, background: strong, borderColor: 'transparent' }
    const input = {
      padding: '6px 9px',
      borderRadius: 7,
      border: hair,
      background: 'transparent',
      color: 'inherit',
      font: 'inherit',
      outline: 'none',
    }
    const rowStyle = (bg) => ({
      border: hair,
      background: bg || 'transparent',
      borderRadius: 8,
      padding: '8px 10px',
      display: 'flex',
      flexDirection: 'column',
      gap: 3,
      cursor: 'pointer',
    })
    const chip = (text) => h('span', { style: { ...muted, border: hair, borderRadius: 999, padding: '0 7px' } }, text)
    const warnChip = (text = '疑似') =>
      h(
        'span',
        {
          style: {
            background: '#f4b942',
            color: '#3a2c00',
            border: '1px solid #d9a52f',
            borderRadius: 999,
            padding: '1px 8px',
            fontSize: 11,
            fontWeight: 600,
            lineHeight: 1.6,
          },
        },
        text,
      )
    const sensitiveChip = (text = '敏感') =>
      h(
        'span',
        {
          style: {
            background: '#c0392b',
            color: '#ffffff',
            border: '1px solid #a93226',
            borderRadius: 999,
            padding: '1px 8px',
            fontSize: 11,
            fontWeight: 600,
            lineHeight: 1.6,
          },
        },
        text,
      )

    function useApi(path, deps = []) {
      const [data, setData] = useState(null)
      const [error, setError] = useState('')
      const [loading, setLoading] = useState(true)
      const reload = useCallback(async () => {
        setLoading(true)
        try {
          setData(await api(path))
          setError('')
        } catch (e) {
          setError(String(e.message || e))
        } finally {
          setLoading(false)
        }
      }, deps)
      useEffect(() => {
        reload()
      }, [reload])
      return { data, error, loading, reload }
    }

    function Section({ title, desc, children, actions }) {
      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 12 } },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'flex-start', gap: 10, flexWrap: 'wrap', position: 'sticky', top: 0, zIndex: 10, padding: '8px 0', background: 'var(--dsd-canvas, Canvas)', borderBottom: '1px solid var(--dsd-border, rgba(0,0,0,.08))' } },
          h(
            'div',
            { style: { flex: 1, minWidth: 160 } },
            h('div', { style: { fontSize: 16, fontWeight: 600 } }, title),
            desc ? h('div', { style: { ...muted, marginTop: 2 } }, desc) : null,
          ),
          actions ? h('div', { style: { display: 'flex', gap: 8 } }, actions) : null,
        ),
        children,
      )
    }

    function Empty({ text }) {
      return h('div', { style: { ...card, ...muted } }, text)
    }

    function BatchBar({ count, onClear, children, gate }) {
      const kids = Array.isArray(children) ? children : children == null ? [] : [children]
      return h(
        'div',
        { style: { ...card, flexDirection: 'row', alignItems: 'center', gap: 10, flexWrap: 'wrap' } },
        h('div', { style: { minWidth: 90 } }, `已选 ${count} 条`),
        ...kids,
        count ? h('button', { style: btn, onClick: onClear }, '取消选择') : null,
        gate && !gate.ready ? h('span', { style: muted }, `删除需等待 ${gate.left}s`) : null,
      )
    }

    // ---------------------------------------------------------------- confirm gate
    // useCountdown removed: recoverable delete only needs a second confirmation, no wait

    function Popover({ open, onClose, children, placement = 'auto', title }) {
      useEffect(() => {
        if (!open) return undefined
        const onDown = (event) => {
          const el = event.target
          if (el instanceof Element && el.closest('[data-kb-popover]')) return
          onClose?.()
        }
        const onKey = (event) => {
          if (event.key === 'Escape') onClose?.()
        }
        window.addEventListener('mousedown', onDown)
        window.addEventListener('keydown', onKey)
        return () => {
          window.removeEventListener('mousedown', onDown)
          window.removeEventListener('keydown', onKey)
        }
      }, [open, onClose])
      if (!open) return null
      const style = {
        position: 'absolute',
        left: '50%',
        transform: 'translateX(-50%)',
        ...(placement === 'above' ? { bottom: 'calc(100% + 8px)' } : { top: 'calc(100% + 8px)' }),
        width: 340,
        background: 'Canvas',
        color: 'CanvasText',
        border: hair,
        borderRadius: 10,
        boxShadow: '0 10px 28px rgba(0,0,0,.28)',
        padding: '8px 10px',
        zIndex: 9999,
        fontSize: 12,
      }
      return h(
        'div',
        { 'data-kb-popover': '1', style, onClick: (e) => e.stopPropagation() },
        title ? h('div', { style: { fontWeight: 600, padding: '0 0 6px' } }, title) : null,
        h('div', { style: { maxHeight: 240, overflow: 'auto', display: 'flex', flexDirection: 'column' } }, children),
      )
    }

    function ConfirmDialog({ open, title, desc, confirmLabel, onConfirm, onClose }) {
      if (!open) return null
      return h(
        'div',
        { style: { position: 'fixed', inset: 0, background: 'rgba(0,0,0,.35)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 10000 } },
        h(
          'div',
          { style: { background: 'Canvas', color: 'CanvasText', borderRadius: 12, padding: '16px 18px', width: 360, border: hair, boxShadow: '0 12px 40px rgba(0,0,0,.3)', display: 'flex', flexDirection: 'column', gap: 10 } },
          h('div', { style: { fontWeight: 600, fontSize: 14 } }, title),
          desc ? h('div', { style: muted }, desc) : null,
          h(
            'div',
            { style: { display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 4 } },
            h('button', { style: btn, onClick: onClose }, '取消'),
            h('button', { style: btnPrimary, onClick: onConfirm }, confirmLabel || '确认'),
          ),
        ),
      )
    }

    // ---------------------------------------------------------------- entry view modal
    function EntryViewModal({ library, id, onClose }) {
      const { data, reload } = useApi(`entry?lib=${encodeURIComponent(library)}&id=${encodeURIComponent(id)}`)
      const [body, setBody] = useState(null)
      const [title, setTitle] = useState('')
      const [tags, setTags] = useState('')
      const [busy, setBusy] = useState(false)
      const [saved, setSaved] = useState(false)
      const [saveError, setSaveError] = useState('')
      useEffect(() => {
        if (!data?.entry) return
        if (body === null) {
          setBody(data.entry.body || '')
          setTitle(data.entry.title || '')
          setTags(data.entry.tags || '')
        }
      }, [data])
      if (!data) return null
      const entry = data.entry
      const doSave = async () => {
        setBusy(true)
        setSaveError('')
        try {
          const res = await post('modify', { lib: library, id, title, body, tags })
          if (res.ok) {
            reload()
            onClose()
          } else {
            setSaveError(res.error || '保存失败')
          }
        } catch (e) {
          console.error('EntryViewModal doSave error:', e)
          setSaveError(e.message || String(e))
        }
        setBusy(false)
      }
      return h(
        'div',
        { style: { position: 'fixed', inset: 0, background: 'rgba(0,0,0,.55)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 10000 } },
        h(
          'div',
          { style: { background: 'Canvas', color: 'CanvasText', borderRadius: 12, padding: '20px 24px', width: 'min(680px, 92vw)', maxHeight: '88vh', display: 'flex', flexDirection: 'column', boxShadow: '0 16px 48px rgba(0,0,0,.3)' } },
          h('div', { style: { fontWeight: 600, fontSize: 15 } }, entry.title || '(无标题)'),
          h('div', { style: { ...muted, display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 4 } },
            chip(library), chip(entry.tier), entry.sensitivity === 'sensitive' ? sensitiveChip() : chip(entry.sensitivity), chip(entry.source),
            entry.deleted ? h('span', { style: { background: '#8a8a8a', color: '#fff', borderRadius: 6, padding: '0 6px', fontSize: 11 } }, '已删除') : null,
          ),
          h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8, marginTop: 12 } },
            h('div', { style: { display: 'flex', gap: 8, alignItems: 'center' } },
              h('label', { style: { ...muted, width: 60 } }, '标题'),
              h('input', { value: title, onChange: (e) => setTitle(e.target.value), style: { ...input, flex: 1 } })),
            h('div', { style: { display: 'flex', gap: 8, alignItems: 'flex-start' } },
              h('label', { style: { ...muted, width: 60, paddingTop: 10 } }, '正文'),
              h('textarea', { value: body ?? '', onChange: (e) => setBody(e.target.value), style: { ...input, flex: 1, minHeight: 200, fontFamily: 'inherit' } })),
            h('div', { style: { display: 'flex', gap: 8, alignItems: 'center' } },
              h('label', { style: { ...muted, width: 60 } }, '标签'),
              h('input', { value: tags, onChange: (e) => setTags(e.target.value), style: { ...input, flex: 1 } })),
          ),
          saveError ? h('div', { style: { ...muted, color: '#c0392b', marginTop: 10 } }, saveError) : null,
          h('div', { style: { display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 14, alignItems: 'center' } },
            saved ? h('span', { style: { ...muted, color: '#2e9a6a' } }, '已保存') : null,
            h('button', { style: btn, disabled: busy, onClick: onClose }, '关闭'),
            h('button', { style: btnPrimary, disabled: busy, onClick: doSave }, busy ? '保存中…' : '保存'),
          ),
        ),
      )
    }

    // ---------------------------------------------------------------- entries
    function EntryRow({ item, library, onOpen, selected, onSelect, background, highlight, onClassify, onToggleSensitive, badge, onView, onDelete, isMobile }) {
      return h(
        'div',
        { 'data-kb-id': item.id, style: rowStyle(background), onClick: () => (selected !== undefined ? onSelect(item.id) : onOpen({ library, id: item.id })) },
        isMobile
          ? h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
              h(
                'div',
                { style: { display: 'flex', gap: 6, alignItems: 'center' } },
                selected !== undefined
                  ? h('input', {
                      type: 'checkbox',
                      checked: selected,
                      onClick: (e) => e.stopPropagation(),
                      onChange: () => onSelect(item.id),
                    })
                  : null,
                h('div', { style: { fontWeight: 600, flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, item.title || '(无标题)'),
                item.deleted ? h('span', { style: { background: '#8a8a8a', color: '#fff', borderRadius: 6, padding: '0 6px', fontSize: 11, lineHeight: '18px' } }, '已删除') : null,
                item.sensitivity === 'sensitive' ? sensitiveChip() : item.sensitivity === 'uncertain' ? warnChip() : null,
              ),
              h('div', { style: { ...muted, fontSize: 11 } }, String(item.updatedAt || '').slice(0, 19)),
              h('div', { style: { whiteSpace: 'pre-wrap', fontSize: 12, color: 'inherit', marginTop: 2, lineHeight: '18px', maxHeight: '36px', overflow: 'hidden' } }, item.snippet || ''),
              item.tags ? h('div', { style: { ...muted, fontSize: 11 } }, `标签：${item.tags}`) : null,
              (onDelete || onView || onToggleSensitive || (item.sensitivity === 'uncertain' && onClassify))
                ? h(
                    'div',
                    { style: { display: 'flex', gap: 4, marginTop: 4, flexWrap: 'wrap' } },
                    onToggleSensitive
                      ? h('button', {
                          style: { ...btn, padding: '4px 10px', fontSize: 12 },
                          onClick: (e) => { e.stopPropagation(); onToggleSensitive(item.sensitivity === 'sensitive' ? 'safe' : 'sensitive') },
                        }, item.sensitivity === 'sensitive' ? '设为普通' : '设为敏感')
                      : null,
                    onDelete ? h('button', { style: { ...btn, padding: '4px 10px', fontSize: 12, color: '#c0392b' }, onClick: (e) => { e.stopPropagation(); onDelete(item.id, library) } }, '删除') : null,
                    onView ? h('button', { style: { ...btnPrimary, padding: '4px 10px', fontSize: 12, background: '#3a6ea5', color: '#fff' }, onClick: (e) => { e.stopPropagation(); onView({ library, id: item.id }) } }, '详情') : null,
                    item.sensitivity === 'uncertain' && onClassify
                      ? h(
                          'span',
                          { style: { display: 'flex', gap: 4 } },
                          h(
                            'button',
                            { style: { ...btn, padding: '4px 10px', fontSize: 12 }, onClick: (e) => { e.stopPropagation(); onClassify('safe') } },
                            '通过',
                          ),
                          h(
                            'button',
                            { style: { ...btn, padding: '4px 10px', fontSize: 12 }, onClick: (e) => { e.stopPropagation(); onClassify('sensitive') } },
                            '设为敏感',
                          ),
                        )
                      : null,
                  )
                : null,
            )
          : h(
              'div',
              { style: { display: 'flex', gap: 10, alignItems: 'flex-start' } },
              h('div', { style: { flex: 1, minWidth: 0 } },
                h(
                  'div',
                  { style: { display: 'flex', gap: 8, alignItems: 'center' } },
                  selected !== undefined
                    ? h('input', {
                        type: 'checkbox',
                        checked: selected,
                        onClick: (e) => e.stopPropagation(),
                        onChange: () => onSelect(item.id),
                      })
                    : null,
                  h('div', { style: { fontWeight: 600, flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, item.title || '(无标题)'),
                  item.deleted ? h('span', { style: { background: '#8a8a8a', color: '#fff', borderRadius: 6, padding: '0 6px', fontSize: 11, lineHeight: '18px' } }, '已删除') : null,
                  item.sensitivity === 'sensitive' ? sensitiveChip() : item.sensitivity === 'uncertain' ? warnChip() : null,
                  chip(library),
                ),
                h('div', { style: { ...muted, fontSize: 11 } }, String(item.updatedAt || '').slice(0, 19)),
                h('div', { style: { whiteSpace: 'pre-wrap', fontSize: 12, color: 'inherit', marginTop: 4, lineHeight: '18px', maxHeight: '38px', overflow: 'hidden' } }, item.snippet || ''),
                item.tags ? h('div', { style: { ...muted, fontSize: 11 } }, `标签：${item.tags}`) : null,
                item.sensitivity === 'uncertain' && onClassify
                  ? h(
                      'div',
                      { style: { display: 'flex', gap: 6, marginTop: 2 } },
                      h(
                        'button',
                        { style: { ...btn, padding: '1px 10px', fontSize: 12 }, onClick: (e) => { e.stopPropagation(); onClassify('safe') } },
                        '通过',
                      ),
                      h(
                        'button',
                        { style: { ...btn, padding: '1px 10px', fontSize: 12 }, onClick: (e) => { e.stopPropagation(); onClassify('sensitive') } },
                        '设为敏感',
                      ),
                    )
                  : null,
              ),
              h('div', { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
                onToggleSensitive
                  ? h('button', {
                      style: { ...btn, padding: '1px 8px', fontSize: 12 },
                      onClick: (e) => { e.stopPropagation(); onToggleSensitive(item.sensitivity === 'sensitive' ? 'safe' : 'sensitive') },
                    }, item.sensitivity === 'sensitive' ? '设为普通' : '设为敏感')
                  : null,
                onDelete ? h('button', { style: { ...btn, padding: '1px 8px', fontSize: 12, color: '#c0392b' }, onClick: (e) => { e.stopPropagation(); onDelete(item.id, library) } }, '删除') : null,
                onView ? h('button', { style: { ...btnPrimary, padding: '1px 8px', fontSize: 12, background: '#3a6ea5', color: '#fff' }, onClick: (e) => { e.stopPropagation(); onView({ library, id: item.id }) } }, '详情') : null,
              ),
            ),
      )
    }

    function fmtBytes(n) {
      const size = Number(n) || 0
      if (size < 1024) return `${size} B`
      if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`
      return `${(size / 1024 / 1024).toFixed(1)} MB`
    }

    function attachmentUrl(library, id, inline) {
      return `${API}/attachment?lib=${encodeURIComponent(library)}&id=${encodeURIComponent(id)}&inline=${inline ? 1 : 0}`
    }

    function AttachmentLightbox({ item, library, onClose }) {
      useEffect(() => {
        if (!item) return undefined
        const onKey = (event) => {
          if (event.key === 'Escape') onClose()
        }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [item?.id])
      if (!item) return null
      return h(
        'div',
        {
          style: { position: 'fixed', inset: 0, background: 'rgba(0,0,0,.78)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 10000, cursor: 'zoom-out' },
          onClick: onClose,
        },
        h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: 10, alignItems: 'center' } },
          h('img', {
            src: attachmentUrl(library, item.id, true),
            alt: item.name,
            title: '右键可另存为',
            style: { maxWidth: '90vw', maxHeight: '82vh', borderRadius: 8, background: '#fff', cursor: 'default' },
          }),
          h('div', { style: { color: '#fff', fontSize: 12, opacity: 0.85 } }, `${item.name} · ${fmtBytes(item.bytes)} · 右键可另存，Esc 关闭`),
          h('button', { style: { ...btn, background: 'rgba(255,255,255,.14)', borderColor: 'rgba(255,255,255,.35)', color: '#fff' }, onClick: onClose }, '关闭'),
        ),
      )
    }

    function EntryDetail({ library, id, onBack }) {
      const { data, reload } = useApi(`entry?lib=${encodeURIComponent(library)}&id=${encodeURIComponent(id)}`)
      const [lightbox, setLightbox] = useState(null)
      const [editOpen, setEditOpen] = useState(false)
      const [editTitle, setEditTitle] = useState('')
      const [editBody, setEditBody] = useState('')
      const [editTags, setEditTags] = useState('')
      const [editBusy, setEditBusy] = useState(false)
      const [editSaved, setEditSaved] = useState(false)
      useEffect(() => {
        if (!data?.entry) return
        if (!editOpen) {
          setEditTitle(data.entry.title || '')
          setEditBody(data.entry.body || '')
          setEditTags(data.entry.tags || '')
          setEditSaved(false)
        }
      }, [data, editOpen])
      const attachments = data?.attachments ?? []
      const doEditSave = async () => {
        setEditBusy(true)
        try {
          const res = await post('modify', {
            lib: library,
            id,
            title: editTitle,
            body: editBody,
            tags: editTags,
          })
          if (res.ok) {
            setEditOpen(false)
            setEditSaved(true)
            reload()
            setTimeout(() => setEditSaved(false), 2000)
          }
        } catch { /* ignore */ }
        setEditBusy(false)
      }
      return h(
        Section,
        { title: '条目详情', desc: id, actions: [
          h('button', { style: btn, onClick: onBack }, '← 返回列表'),
          data?.entry?.deleted ? h('button', { style: btn, onClick: () => openKnowledgePage('entries', id, true) }, '定位已删除条目') : null,
          data?.entry && !data.entry.deleted ? h('button', { style: btn, onClick: () => setEditOpen(!editOpen) }, editOpen ? '收起编辑' : '修改条目') : null,
          editSaved ? h('span', { style: { ...muted, color: '#2e9a6a' } }, '已保存') : null,
        ] },
        !data ? h(Empty, { text: '加载中…' }) : null,
        data?.entry
          ? h(
              'div',
              { style: card },
              h('div', { style: { fontSize: 15, fontWeight: 600 } }, data.entry.title),
              h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
                data.entry.deleted ? h('span', { style: { background: '#8a8a8a', color: '#fff', borderRadius: 6, padding: '0 6px', fontSize: 11 } }, '已删除') : null,
                chip(library), chip(data.entry.tier), data.entry.sensitivity === 'sensitive' ? sensitiveChip() : chip(data.entry.sensitivity), chip(data.entry.source)),
              h('pre', { style: { whiteSpace: 'pre-wrap', margin: 0, font: 'inherit' } }, data.entry.body),
              data.entry.tags ? h('div', { style: muted }, `标签：${data.entry.tags}`) : null,
              data.entry.deleted ? h('div', { style: { ...muted, color: '#c0392b' } }, '这个条目已删除；可在「已删除条目」里还原。') : null,
            )
          : h(Empty, { text: '条目不存在' }),
        editOpen && data?.entry
          ? h(
              'div',
              { style: card },
              h('div', { style: { fontWeight: 600, fontSize: 14 } }, '修改条目'),
              h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8, marginTop: 8 } },
                h('div', { style: { display: 'flex', gap: 8, alignItems: 'center' } },
                  h('label', { style: { ...muted, width: 60 } }, '标题'),
                  h('input', { value: editTitle, onChange: (e) => setEditTitle(e.target.value), style: { ...input, flex: 1 } })),
                h('div', { style: { display: 'flex', gap: 8, alignItems: 'flex-start' } },
                  h('label', { style: { ...muted, width: 60, paddingTop: 10 } }, '正文'),
                  h('textarea', { value: editBody, onChange: (e) => setEditBody(e.target.value), style: { ...input, flex: 1, minHeight: 120, fontFamily: 'inherit' } })),
                h('div', { style: { display: 'flex', gap: 8, alignItems: 'center' } },
                  h('label', { style: { ...muted, width: 60 } }, '标签'),
                  h('input', { value: editTags, onChange: (e) => setEditTags(e.target.value), style: { ...input, flex: 1 } })),
              ),
              h('div', { style: { display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 10 } },
                h('button', { style: btn, disabled: editBusy, onClick: () => setEditOpen(false) }, '取消'),
                h('button', { style: btnPrimary, disabled: editBusy, onClick: doEditSave }, editBusy ? '保存中…' : '保存修改')),
            )
          : null,
        attachments.length
          ? h(
              'div',
              { style: card },
              h('div', { style: { fontWeight: 600 } }, `附件（${attachments.length}）`),
              h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 10 } },
                ...attachments.map((att) =>
                  att.kind === 'image'
                    ? h(
                        'button',
                        {
                          key: att.id,
                          title: `${att.name} · ${fmtBytes(att.bytes)} · 点击放大`,
                          onClick: () => setLightbox(att),
                          style: { padding: 0, border: hair, borderRadius: 10, overflow: 'hidden', background: 'transparent', cursor: 'zoom-in', lineHeight: 0 },
                        },
                        h('img', { src: attachmentUrl(library, att.id, true), alt: att.name, loading: 'lazy', style: { display: 'block', width: 150, height: 110, objectFit: 'cover' } }),
                      )
                    : h(
                        'div',
                        { key: att.id, style: { border: hair, borderRadius: 10, padding: '8px 10px', display: 'flex', gap: 10, alignItems: 'center', minWidth: 220 } },
                        h('div', { style: { flex: 1, minWidth: 0 } },
                          h('div', { style: { fontWeight: 500, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }, title: att.name }, att.name),
                          h('div', { style: muted }, fmtBytes(att.bytes)),
                        ),
                        h('a', { href: attachmentUrl(library, att.id, false), download: att.name, style: { ...btn, textDecoration: 'none', color: 'inherit', whiteSpace: 'nowrap' } }, '下载'),
                      ),
                ),
              ),
            )
          : null,
        data?.revisions?.length
          ? h(
              'div',
              { style: card },
              h('div', { style: { fontWeight: 600 } }, `历史版本（${data.revisions.length}）`),
              ...data.revisions.map((rev) =>
                h('div', { key: rev.version, style: { borderTop: hair, paddingTop: 6 } }, h('div', { style: muted }, `v${rev.version} · ${rev.reason || '修订'} · ${String(rev.updatedAt).slice(0, 19)}`), h('div', { style: { whiteSpace: 'pre-wrap' } }, rev.body)),
              ),
            )
          : null,
        h(AttachmentLightbox, { item: lightbox, library, onClose: () => setLightbox(null) }),
      )
    }

    const ENTRIES_PAGE_SIZE = 10

    function EntriesPage({ onOpen, flashId, clearFlash }) {
      const [q, setQ] = useState('')
      const [page, setPage] = useState(0)
      const [total, setTotal] = useState(0)
      const [viewEntry, setViewEntry] = useState(null)
      const listRef = useRef(null)
      useEffect(() => {
        if (!flashId) return undefined
        let alive = true
        const params = new URLSearchParams({ q, ...filters, limit: '1000', offset: '0' })
        api(`search?${params.toString()}`)
          .then((data) => {
            if (!alive) return
            const ids = (data.groups || []).flatMap((g) => g.hits.map((h) => h.id))
            const index = ids.indexOf(flashId)
            if (index >= 0) setPage(Math.floor(index / ENTRIES_PAGE_SIZE))
          })
          .catch(() => {})
        const timer = setTimeout(() => {
          if (!alive) return
          flashEntryRow(flashId)
          clearFlash?.()
        }, 600)
        return () => {
          alive = false
          clearTimeout(timer)
        }
      }, [flashId])
      const [filters, setFilters] = useState({ sessionId: '', tag: '', from: '', to: '', source: '', sensitivity: '', sort: 'created' })
      const [selected, setSelected] = useState([])
      const [confirmOpen, setConfirmOpen] = useState(false)
      const [groups, setGroups] = useState([])
      const [error, setError] = useState('')
      const [busy, setBusy] = useState(false)
      const prevPageRef = useRef(0)

      const load = useCallback(async () => {
        const preserveScroll = prevPageRef.current === page
        const scrollPos = preserveScroll && listRef.current ? listRef.current.scrollTop : 0
        prevPageRef.current = page
        setBusy(true)
        try {
          const params = new URLSearchParams({ q, ...filters, limit: String(ENTRIES_PAGE_SIZE + 1), offset: String(page * ENTRIES_PAGE_SIZE) })
          const data = await api(`search?${params.toString()}`)
          const raw = data.groups || []
          // Filter out deleted entries: they are only visible in the trash page
          const clean = raw.map((g) => ({ ...g, hits: g.hits.filter((h) => !h.deleted) }))
            .filter((g) => g.hits.length)
          const total = data.total ?? 0
          let remain = ENTRIES_PAGE_SIZE
          const trimmed = clean
            .map((g) => {
              const hits = g.hits.slice(0, Math.max(remain, 0))
              remain -= hits.length
              return { ...g, hits }
            })
            .filter((g) => g.hits.length)
          setGroups(trimmed)
          setTotal(total)
          setError('')
        } catch (e) {
          setError(String(e.message || e))
        } finally {
          setBusy(false)
          if (preserveScroll) {
            requestAnimationFrame(() => {
              if (listRef.current) listRef.current.scrollTop = scrollPos
            })
          }
        }
      }, [q, filters, page])

      useEffect(() => {
        load()
      }, [load])

      useEffect(() => {
        if (listRef.current) listRef.current.scrollTop = 0
      }, [page])

      const classifyRow = async (library, id, to) => {
        await post('classify', { lib: library, ids: [id], to })
        load()
        setTimeout(() => {
          if (!flashEntryRow(id)) openKnowledgePage('entries', id)
        }, 280)
      }
      const removeOne = async (id, library) => {
        await post('delete', { lib: library, ids: [id] })
        load()
      }
      const toggle = (id) => {
        setSelected((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]))
      }
      const removeSelected = async (library) => {
        await post('delete', { lib: library, ids: selected })
        setSelected([])
        load()
      }

      return h(
        Section,
        { title: '条目管理', desc: '关键词支持中文子串；3 字以上走全文索引' },
        h(
          'div',
          { style: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' } },
          h('input', { value: q, onChange: (e) => setQ(e.target.value), placeholder: '搜索知识…', style: { ...input, flex: '1 1 240px' } }),
          h('button', { style: btn, onClick: load }, busy ? '搜索中…' : '搜索'),
          h('button', { style: btn, onClick: load }, '刷新'),
        ),
        h(
          'div',
          { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
          h('label', { style: { ...muted, display: 'flex', gap: 6, alignItems: 'center' } }, '开始日期', h('input', { type: 'date', value: filters.from.slice(0, 10), onChange: (e) => setFilters({ ...filters, from: e.target.value ? `${e.target.value}T00:00:00.000Z` : '' }), style: { ...input, width: 140 } })),
          h('label', { style: { ...muted, display: 'flex', gap: 6, alignItems: 'center' } }, '结束日期', h('input', { type: 'date', value: filters.to.slice(0, 10), onChange: (e) => setFilters({ ...filters, to: e.target.value ? `${e.target.value}T23:59:59.999Z` : '' }), style: { ...input, width: 140 } })),
          h('select', { value: filters.source, onChange: (e) => setFilters({ ...filters, source: e.target.value }), style: input }, [['', '全部来源'], ['agent', 'Agent 记录'], ['human', '人工添加'], ['subagent', '子 Agent']].map(([v, l]) => h('option', { key: v, value: v }, l))),
          h('select', { value: filters.sensitivity, onChange: (e) => setFilters({ ...filters, sensitivity: e.target.value }), style: input }, [['', '全部敏感态'], ['safe', '普通'], ['uncertain', '疑似'], ['sensitive', '敏感']].map(([v, l]) => h('option', { key: v, value: v }, l))),
          h('select', { value: filters.sort, onChange: (e) => setFilters({ ...filters, sort: e.target.value }), style: input }, [['created', '创建时间'], ['time', '修改时间'], ['relevance', '相关度']].map(([v, l]) => h('option', { key: v, value: v }, l))),
        ),
        h(
          BatchBar,
          { count: selected.length, onClear: () => setSelected([]) },
          h('button', { style: btn, disabled: !selected.length, onClick: async () => { await post('classify', { lib: groups[0]?.library || 'dsh-main', ids: selected, to: 'sensitive' }); setSelected([]); load() } }, '批量设为敏感'),
          h('button', { style: btn, disabled: !selected.length, onClick: async () => { await post('classify', { lib: groups[0]?.library || 'dsh-main', ids: selected, to: 'safe' }); setSelected([]); load() } }, '批量设为普通'),
          h('button', { style: btnPrimary, disabled: !selected.length, onClick: () => setConfirmOpen(true) }, '删除所选'),
        ),
        error ? h(Empty, { text: `加载失败：${error}` }) : null,
        h(
          'div',
          { style: { display: 'flex', gap: 8, alignItems: 'center', justifyContent: 'space-between', margin: '6px 0' } },
          h('button', { style: btn, disabled: page === 0 || busy, onClick: () => setPage((p) => Math.max(0, p - 1)) }, '上一页'),
          h('span', { style: muted }, `当前第 ${page + 1} 页，共 ${Math.max(1, Math.ceil(total / ENTRIES_PAGE_SIZE))} 页`),
          h('button', { style: btn, disabled: page + 1 >= Math.max(1, Math.ceil(total / ENTRIES_PAGE_SIZE)) || busy, onClick: () => setPage((p) => p + 1) }, '下一页'),
        ),
        h(
          'div',
          { ref: listRef, style: { display: 'flex', flexDirection: 'column', gap: 6, maxHeight: 'calc(100vh - 420px)', minHeight: 200, overflowY: 'auto', paddingRight: 4 } },
          ...groups.map((group) =>
          h(
            'div',
            { key: group.library, style: { display: 'flex', flexDirection: 'column', gap: 6 } },
            h('div', { style: { ...muted, marginTop: 4 } }, `${group.library} · ${group.hits.length} 条`),
            ...group.hits.map((item) =>
              h(EntryRow, {
                key: item.id,
                item,
                library: group.library,
                onOpen,
                highlight: flashId === item.id,
                selected: selected.includes(item.id),
                onSelect: () => toggle(item.id),
                onClassify: (to) => classifyRow(group.library, item.id, to),
                onToggleSensitive: (to) => classifyRow(group.library, item.id, to),
                onView: (e) => setViewEntry(e),
                onDelete: (id, lib) => removeOne(id, lib),
              }),
            ),
          ),
        ),
        ),
        !groups.length && !error ? h(Empty, { text: '没有匹配的知识' }) : null,
        h(ConfirmDialog, {
          open: confirmOpen,
          title: '删除知识',
          desc: `确认删除所选 ${selected.length} 条？删除后可在「已删除」还原。`,
          confirmLabel: '确认删除',
          onClose: () => setConfirmOpen(false),
          onConfirm: async () => {
            setConfirmOpen(false)
            await removeSelected(groups[0]?.library || 'dsh-main')
          },
        }),
        viewEntry ? h(EntryViewModal, { library: viewEntry.library, id: viewEntry.id, onClose: () => setViewEntry(null) }) : null,
      )
    }

    // ---------------------------------------------------------------- added / uncertain
    function AddedPage({ onOpen }) {
      const since = new Date(new Date().setHours(0, 0, 0, 0)).toISOString()
      const [created, setCreated] = useState(null)
      const [updated, setUpdated] = useState([])
      const [states, setStates] = useState({})
      const reload = useCallback(() => {
        let alive = true
        setCreated(null)
        Promise.all([
          api(`recent?since=${encodeURIComponent(since)}`),
          api(`recent-updated?since=${encodeURIComponent(since)}`),
          api('snapshot-states'),
        ])
          .then(([recent, upd, snap]) => {
            if (!alive) return
            setCreated(recent?.groups ?? [])
            setUpdated(upd?.groups ?? [])
            setStates(snap?.states ?? {})
          })
          .catch(() => {
            if (alive) setCreated([])
          })
        return () => {
          alive = false
        }
      }, [])
      useEffect(() => {
        reload()
      }, [reload])
      const badgeFor = (item, labelOverride) => {
        const value = states[item.id] || item.sensitivity
        if (labelOverride) return { label: labelOverride, bg: '#2f6fd0' }
        if (value === 'sensitive') return { label: '敏感', bg: '#c0392b' }
        if (value === 'uncertain') return { label: '疑似', bg: '#d9a52f' }
        return { label: '新增', bg: '#2e9a6a' }
      }
      return h(
        Section,
        { title: '新增记录', desc: '今天新增与更新；状态按写入时的快照显示，手动改分类不影响这里', actions: h('button', { style: btn, onClick: reload }, '刷新') },
        !created ? h(Empty, { text: '加载中…' }) : null,
        ...(created ?? []).map((group) =>
          h(
            'div',
            { key: group.library, style: { display: 'flex', flexDirection: 'column', gap: 6 } },
            h('div', { style: muted }, group.library),
            ...group.items.map((item) =>
              h(EntryRow, { key: item.id, item, library: group.library, onOpen, badge: badgeFor(item) }),
            ),
          ),
        ),
        updated.length ? h('div', { style: { ...muted, marginTop: 8 } }, '今日更新') : null,
        ...updated.map((group) =>
          h(
            'div',
            { key: `updated-${group.library}`, style: { display: 'flex', flexDirection: 'column', gap: 6 } },
            h('div', { style: muted }, group.library),
            ...group.items.map((item) =>
              h(EntryRow, { key: `u-${item.id}`, item, library: group.library, onOpen, badge: badgeFor(item, '更新') }),
            ),
          ),
        ),
        !created?.length && !updated.length ? h(Empty, { text: '今天还没有新增或更新' }) : null,
      )
    }

    function UncertainPage({ onOpen, onJump }) {
      const { data, reload } = useApi('uncertain')
      const [selected, setSelected] = useState([])
      const [viewEntry, setViewEntry] = useState(null)
      const doClassify = async (library, to) => {
        await post('classify', { lib: library, ids: selected, to })
        setSelected([])
        reload()
      }
      const toggle = (id) => setSelected((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]))
      return h(
        Section,
        {
          title: '疑似记录',
          desc: '默认不推云端；通过后进待推队列并移入新增记录',
          actions: h('div', { style: { display: 'flex', gap: 8 } }, h('button', { style: btn, onClick: reload }, '刷新')),
        },
        h(
          BatchBar,
          { count: selected.length, onClear: () => setSelected([]) },
          h('button', { style: btnPrimary, disabled: !selected.length, onClick: () => doClassify(data.groups[0]?.library || 'dsh-main', 'safe') }, '通过（转普通）'),
          h('button', { style: btn, disabled: !selected.length, onClick: () => doClassify(data.groups[0]?.library || 'dsh-main', 'sensitive') }, '设为敏感'),
        ),
        !data ? h(Empty, { text: '加载中…' }) : null,
        ...(data?.groups ?? []).map((group) =>
          h(
            'div',
            { key: group.library, style: { display: 'flex', flexDirection: 'column', gap: 6 } },
            h('div', { style: muted }, group.library),
            ...group.items.map((item) =>
              h(EntryRow, {
                key: item.id,
                item,
                library: group.library,
                selected: selected.includes(item.id),
                onSelect: () => toggle(item.id),
                onOpen,
                onView: (e) => setViewEntry(e),
              }),
            ),
          ),
        ),
        data && !data.groups.length
          ? h('div', { style: card }, h('div', { style: muted }, '没有待归类的疑似记录；新记录会先出现在「新增记录」里。'))
          : null,
        viewEntry ? h(EntryViewModal, { library: viewEntry.library, id: viewEntry.id, onClose: () => setViewEntry(null) }) : null,
      )
    }

    // ---------------------------------------------------------------- libs / connect
    function SessionKnowledgePage({ onOpen }) {
      const { data, reload } = useApi('session-knowledge')
      return h(
        Section,
        { title: '本会话知识', desc: '本会话调用过或写入过的全部知识', actions: h('button', { style: btn, onClick: reload }, '刷新') },
        !data ? h(Empty, { text: '加载中…' }) : null,
        ...(data?.groups ?? []).map((group) =>
          h(
            'div',
            { key: group.library, style: { display: 'flex', flexDirection: 'column', gap: 6 } },
            h('div', { style: muted }, group.library),
            ...group.items.map((item) =>
              h(EntryRow, {
                key: item.id,
                item,
                library: group.library,
                onOpen: () => openKnowledgePage('entries', item.id, !!item.deleted),
              }),
            ),
          ),
        ),
        data && !data.groups.length ? h(Empty, { text: '本会话还没有涉及知识' }) : null,
      )
    }

    function LocalLibsPage() {
      const { data, error, reload } = useApi('state')
      return h(
        Section,
        { title: '本地库', desc: '知识先存在本机；同步会把每个库备份到云端，云端地址在「云端库」里配置', actions: h('button', { style: btn, onClick: reload }, '刷新') },
        !data && error
          ? h('div', { style: card }, h('div', { style: { color: '#c0392b' } }, `加载失败：${error}`), h('button', { style: btn, onClick: reload }, '重试'))
          : null,
        !data && !error ? h(Empty, { text: '加载中…' }) : null,
        ...(data?.libraries ?? []).map((lib) =>
          h(
            'div',
            { key: lib.library, style: card },
            h('div', { style: { fontWeight: 600 } }, lib.library),
            h('div', { style: muted }, `总知识（不含已删除） ${lib.total} · 普通知识 ${(lib.bySensitivity.find((r) => r.sensitivity === 'safe') || {}).n || 0} · 敏感 ${(lib.bySensitivity.find((r) => r.sensitivity === 'sensitive') || {}).n || 0} · 疑似 ${(lib.bySensitivity.find((r) => r.sensitivity === 'uncertain') || {}).n || 0} · 已删除 ${lib.tombstones || 0} · 修订 ${lib.revisions} · 附件 ${lib.attachments.bytes} B`),
            h('div', { style: muted }, lib.library === 'dsh-main' ? '主库；同步时备份到云端的 <前缀>main' : '同步时备份到云端的 <前缀><库名>'),
          ),
        ),
      )
    }

    function QueueDialog({ onClose }) {
      const [state, setState] = useState(null)
      const [error, setError] = useState('')
      useEffect(() => {
        let alive = true
        api('state')
          .then((data) => { if (alive) setState(data) })
          .catch((e) => { if (alive) setError(String(e?.message || e)) })
        return () => { alive = false }
      }, [])
      const rows = state?.queue ?? []
      return h(
        'div',
        { style: { position: 'fixed', inset: 0, background: 'rgba(0,0,0,.35)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 10000 } },
        h(
          'div',
          { style: { background: 'Canvas', color: 'CanvasText', borderRadius: 12, padding: '16px 18px', width: 560, maxWidth: '92vw', maxHeight: '80vh', overflow: 'auto', border: hair, display: 'flex', flexDirection: 'column', gap: 8 }, onClick: (e) => e.stopPropagation() },
          h('div', { style: { fontWeight: 600, fontSize: 15 } }, `同步队列${state ? `（${rows.length}）` : ''}`),
          error ? h('div', { style: { color: '#c0392b' } }, `读取失败：${error}`) : null,
          !state && !error ? h('div', { style: muted }, '加载中…') : null,
          ...(rows.length
            ? rows.map((row) =>
                h('div', { key: row.createdAt, style: { ...muted, borderTop: hair, paddingTop: 6 } },
                  h('div', null, `${row.lib} · ${row.op} · 尝试 ${row.attempts}`),
                  h('div', { style: { wordBreak: 'break-all' } }, row.lastError || '（无错误信息）'),
                ),
              )
            : [h('div', { key: 'none', style: muted }, state ? '没有待处理项' : '')]),
          h('div', { style: { display: 'flex', justifyContent: 'flex-end', marginTop: 4 } }, h('button', { style: btn, onClick: onClose }, '关闭')),
        ),
      )
    }

    function CloudLibsPage({ onConnect, onEdit }) {
      const [conns, setConns] = useState([])
      const [openList, setOpenList] = useState({})
      const [clouds, setClouds] = useState({})
      const [queueOpen, setQueueOpen] = useState(false)
      const [syncing, setSyncing] = useState(false)
      const [syncMsg, setSyncMsg] = useState('')
      const loadConns = () => fetch(`${API}/connections`).then((r) => r.json()).then((d) => setConns(d.connections || [])).catch(() => {})
      useEffect(() => {
        loadConns()
      }, [])
      const loadCloud = async (connectionId) => {
        setClouds((prev) => ({ ...prev, [connectionId]: { loading: true } }))
        try {
          const data = await api(`cloud-libraries?connectionId=${encodeURIComponent(connectionId)}`)
          setClouds((prev) => ({ ...prev, [connectionId]: { loading: false, ...data } }))
        } catch (error) {
          setClouds((prev) => ({ ...prev, [connectionId]: { loading: false, libraries: [], error: String(error?.message || error) } }))
        }
      }
      const toggle = (id) => {
        const next = !openList[id]
        setOpenList((prev) => ({ ...prev, [id]: next }))
        if (next && !clouds[id]) loadCloud(id)
      }
      const manualSync = async () => {
        setSyncing(true)
        setSyncMsg('正在同步…')
        try {
          const res = await post('sync', {})
          const results = res?.results ?? []
          const errors = results.filter((r) => r.error)
          const pushed = results.reduce((n, r) => n + Number(r.pushed || 0), 0)
          const pulled = results.reduce((n, r) => n + (typeof r.appliedCount === 'number' ? r.appliedCount : 0), 0)
          if (errors.length) setSyncMsg(`同步失败：${errors.map((e) => e.error).join('；')}`)
          else setSyncMsg(`同步完成：推送 ${pushed} 条，拉取 ${pulled} 条`)
          loadConns()
          if (openList[results[0]?.library] === undefined) {
            /* nothing to refresh */
          }
        } catch (error) {
          setSyncMsg(`同步失败：${error?.message || error}`)
        } finally {
          setSyncing(false)
        }
      }
      return h(
        Section,
        { title: '云端库', desc: '一个地址就是一个云端库；同步时每个本地库会写进该账号下以 dshkb_ 开头的独立数据库', actions: h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } }, h('button', { style: btn, onClick: () => setQueueOpen(true) }, '队列'), h('button', { style: btnPrimary, disabled: syncing, onClick: manualSync }, syncing ? '同步中…' : '手动同步'), h('button', { style: btn, onClick: onConnect }, '添加连接'), h('button', { style: btn, onClick: loadConns }, '刷新')) },
        syncMsg ? h('div', { style: muted }, syncMsg) : null,
        h('div', { style: { ...muted, marginTop: 4 } }, `连接（${conns.length}）`),
        ...conns.map((conn) =>
          h(
            'div',
            { key: conn.id, style: card },
            h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
              h('div', { style: { flex: 1, minWidth: 160 } },
                h('div', { style: { fontWeight: 600 } }, `${conn.host}:${conn.port} · ${conn.user}`),
                h('div', { style: muted }, `${conn.lastError ? `最近错误：${conn.lastError}` : conn.lastSyncAt ? `最近同步 ${String(conn.lastSyncAt).slice(0, 19)}` : '尚未同步'} · 附件同步：${conn.pushAttachments !== 0 ? '开' : '关'}`),
              ),
              h('button', { style: btn, onClick: () => toggle(conn.id) }, openList[conn.id] ? '收起云端库' : '查看云端库'),
              h('button', { style: btn, onClick: async () => { await post('sync', { connectionId: conn.id }); loadConns(); if (openList[conn.id]) loadCloud(conn.id) } }, '立即同步'),
              h('button', { style: btn, onClick: () => onEdit?.(conn) }, '编辑'),
              h('button', { style: btn, onClick: async () => { await post('disconnect', { id: conn.id }); loadConns() } }, '删除'),
            ),
            openList[conn.id]
              ? h(
                  'div',
                  { style: { marginTop: 8, borderTop: hair, paddingTop: 8, display: 'flex', flexDirection: 'column', gap: 6 } },
                  clouds[conn.id]?.loading
                    ? h('div', { style: muted }, '正在连接云端…')
                    : clouds[conn.id]?.error
                      ? h('div', { style: { color: '#c0392b' } }, `读取失败：${clouds[conn.id].error}`)
                      : (clouds[conn.id]?.libraries ?? []).length
                        ? clouds[conn.id].libraries.map((item) =>
                            h(
                              'div',
                              { key: item.db, style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
                              h('div', { style: { flex: 1, minWidth: 140 } },
                                h('div', null, item.db),
                                h('div', { style: muted }, `对应本地库：${item.library}`),
                              ),
                              null,
                            ),
                          )
                        : h('div', { style: muted }, '云端还没有这个插件的库，点「立即同步」创建'),
                )
              : null,
          ),
        ),
        queueOpen ? h(QueueDialog, { onClose: () => setQueueOpen(false) }) : null,
      )
    }

    function ConnectPage({ onBack, initial }) {
      const editing = Boolean(initial?.id)
      const [form, setForm] = useState({
        host: initial?.host || '',
        port: String(initial?.port || '3306'),
        user: initial?.user || '',
        password: '',
        tls: Boolean(initial?.tls),
        pushAttachments: initial ? initial.pushAttachments !== 0 : true,
        syncSensitive: initial ? initial.syncSensitive === true : false,
      })
      const [result, setResult] = useState(null)
      const [advanced, setAdvanced] = useState(false)
      const [pwdStatus, setPwdStatus] = useState(null)
      useEffect(() => {
        if (!initial?.id) return
        fetch(`${API}/credential-status?id=${encodeURIComponent(initial.id)}`)
          .then((r) => r.json())
          .then((data) => setPwdStatus(data))
          .catch(() => setPwdStatus(null))
      }, [])
      const set = (k) => (e) => setForm({ ...form, [k]: e.target.type === 'checkbox' ? e.target.checked : e.target.value })
      // A new connection starts from the global default; an edit already has its own value.
      useEffect(() => {
        if (initial) return
        fetch(`${API}/settings`)
          .then((r) => r.json())
          .then((d) => setForm((prev) => ({ ...prev, pushAttachments: d?.settings?.pushAttachments !== false })))
          .catch(() => {})
      }, [])
      const save = async () => {
        const res = await post('connect/save', { ...form, id: initial?.id || '', port: Number(form.port) || 3306 })
        setResult(res.ok ? { ok: true, saved: true, passwordSaved: Boolean(res.passwordSaved) } : { ok: false, error: res.error || '保存失败' })
        if (res.ok) {
          fetch(`${API}/credential-status?id=${encodeURIComponent(initial?.id || res.connection?.id || '')}`)
            .then((r) => r.json())
            .then(setPwdStatus)
            .catch(() => {})
        }
      }
      const test = async () => {
        setResult({ ok: null })
        const controller = typeof AbortController === 'function' ? new AbortController() : null
        const timer = setTimeout(() => controller?.abort(), 25000)
        try {
          const res = await post('test-connection', { ...form, id: initial?.id || '', port: Number(form.port) || 3306 }, controller?.signal)
          setResult(res)
        } catch (error) {
          const message = error?.name === 'AbortError' ? '测试超时（25 秒）：检查主机、端口与防火墙' : String(error?.message || error)
          setResult({ ok: false, error: message })
        } finally {
          clearTimeout(timer)
        }
      }
      return h(
        Section,
        {
          title: editing ? '编辑外部知识库' : '添加外部知识库',
          desc: editing ? '修改连接参数与附件同步设置；密码留空表示沿用已保存的密码' : '只填主机、端口、用户名、密码；库名由插件自动发现',
          actions: h('button', { style: btn, onClick: onBack }, '← 返回库列表'),
        },
        h(
          'div',
          { style: card },
          ...[
            ['主机', 'host', 'db.example.com'],
            ['端口', 'port', '3306'],
            ['用户名', 'user', '数据库账号'],
            ['密码', 'password', editing ? '留空表示不修改' : '只用于本次连接测试'],
          ].map(([label, key, placeholder]) =>
            h(
              'div',
              { key, style: { display: 'grid', gridTemplateColumns: '90px 1fr', gap: 10, alignItems: 'center' } },
              h('div', null, label),
              h(
                'div',
                null,
                h('input', { value: form[key], onChange: set(key), placeholder, type: key === 'password' ? 'password' : 'text', style: input }),
                key === 'password' && pwdStatus
                  ? h('div', { style: { ...muted, marginTop: 4, color: pwdStatus.saved ? '#2e9a6a' : '#c0392b' } },
                      pwdStatus.saved
                        ? '已保存在本机（不随云端同步）'
                        : '还没保存密码：填写后点保存，否则同步会以空密码连接',
                    )
                  : null,
              ),
            ),
          ),
          h(
            'div',
            { style: { display: 'flex', gap: 8, marginTop: 6, alignItems: 'center', flexWrap: 'wrap' } },
            h('button', { style: btnPrimary, onClick: save }, editing ? '保存修改' : '保存连接'),
            h('button', { style: btn, onClick: test }, '测试连接'),
            h('button', { style: btn, onClick: () => setAdvanced(!advanced) }, advanced ? '收起高级设置' : '高级设置'),
            h('label', { style: { ...muted, display: 'flex', gap: 6, alignItems: 'center' }, title: '打开后使用加密连接；自签证书会被接受' },
              h('input', { type: 'checkbox', checked: form.tls, onChange: set('tls') }), 'TLS'),
          ),
          h(
            'div',
            { style: { display: 'grid', gridTemplateColumns: '110px 1fr', gap: 10, alignItems: 'center', marginTop: 8, paddingTop: 8, borderTop: hair } },
            h('div', null, '附件同步'),
            h(
              'label',
              { style: { display: 'flex', gap: 6, alignItems: 'center', cursor: 'pointer' }, title: '开启后，附件文件本体随条目一起推送到这个云端库；关闭则只同步文本。默认开启。' },
              h('input', { type: 'checkbox', checked: form.pushAttachments, onChange: set('pushAttachments') }),
              '附件也推送到云端（默认开）',
            ),
          ),
          advanced
            ? h(
                'div',
                { style: { display: 'grid', gridTemplateColumns: '110px 1fr', gap: 10, alignItems: 'center', marginTop: 8 } },
                h('div', null, '连接超时（秒）'),
                h('input', { type: 'number', value: form.connectTimeoutSec ?? 8, onChange: set('connectTimeoutSec'), style: { ...input, width: 120 } }),
                h('div', null, '失败重试'),
                h('label', { style: { ...muted, display: 'flex', gap: 6, alignItems: 'center' } }, h('input', { type: 'checkbox', checked: Boolean(form.retryFailed), onChange: set('retryFailed') }), '连接失败时按退避重试'),
                h('div', null, '敏感数据'),
                h(
                  'label',
                  { style: { display: 'flex', gap: 6, alignItems: 'flex-start', cursor: 'pointer' } },
                  h('input', { type: 'checkbox', checked: Boolean(form.syncSensitive), onChange: set('syncSensitive') }),
                  h('span', null, h('div', null, '同步敏感数据'), h('div', { style: muted }, '开启后，这条连接会把它同步的库里的敏感 / 疑似条目和附件也传到云端；默认关闭。')),
                ),
              )
            : null,
        ),
        result
          ? h(
              'div',
              { style: card },
              result.ok === null
                ? h('div', { style: muted }, '连接中…')
                : result.saved
                  ? h('div', null, `${editing ? '连接已更新。' : '连接已保存。'}${result.passwordSaved ? '密码已保存在本机；' : form.password ? '密码未能保存，请重试；' : '密码未填写（沿用已保存的密码）；'}可回到库列表点「立即同步」。`)
                  : result.ok
                    ? h('div', null, `连接成功，发现 ${result.databases.length} 个库：${result.databases.join('、') || '（无）'}`)
                    : h('div', { style: { color: 'crimson' } }, `失败：${result.error}`),
            )
          : null,
      )
    }

    const SETTINGS_DEFAULTS = {
      cloudAccess: false,
      pushAttachments: true,
      syncIntervalSec: 60,
      startupBackup: true,
      backupRetentionDays: 30,
      sensitiveKeywords: '',
      attachmentMaxMB: 20,
      attachmentMaxTotalMB: 1024,
      defaultSensitiveKeywords: ['密码','口令','token','密钥','身份证','手机号','合同','营收','客户名单'].join(String.fromCharCode(10)),
      injectMaxEntries: 3,
      injectMaxChars: 600,
    }

    function SettingsGroup({ title, desc, children }) {
      // A single child arrives as one element, not an array; spreading it throws
      // "children is not iterable" and blanks the whole page.
      const body = Array.isArray(children) ? children : children === undefined || children === null ? [] : [children]
      return h(
        'div',
        {
          style: {
            position: 'relative',
            border: hair,
            borderRadius: 14,
            padding: '20px 16px 14px',
            marginTop: 6,
            background: 'color-mix(in srgb, Canvas 94%, currentColor 6%)',
          },
        },
        h(
          'div',
          {
            style: {
              position: 'absolute',
              top: -10,
              left: 14,
              padding: '0 8px',
              background: 'Canvas',
              borderRadius: 6,
              fontSize: 12,
              fontWeight: 600,
              letterSpacing: 0.4,
            },
          },
          title,
        ),
        desc ? h('div', { style: { ...muted, marginBottom: 10 } }, desc) : null,
        ...body,
      )
    }

    function SettingsRow({ label, tip, children }) {
      return h(
        'div',
        { style: { display: 'grid', gridTemplateColumns: '200px 1fr', gap: 12, alignItems: 'center', padding: '5px 0' } },
        h(
          'div',
          {
            title: tip || '',
            style: {
              cursor: tip ? 'help' : 'default',
              borderBottom: tip ? '1px dotted color-mix(in srgb, currentColor 35%, transparent)' : 'none',
              width: 'fit-content',
            },
          },
          label,
        ),
        h('div', null, children),
      )
    }

    function highlightText(text, needle) {
      const source = String(text ?? '')
      const term = String(needle ?? '').trim()
      if (!term) return source
      const lower = source.toLowerCase()
      const target = term.toLowerCase()
      const parts = []
      let index = 0
      let key = 0
      while (index < source.length) {
        const hit = lower.indexOf(target, index)
        if (hit < 0) break
        if (hit > index) parts.push(source.slice(index, hit))
        parts.push(h('mark', { key: `hl-${key++}`, style: { background: '#ffe97a', color: 'inherit', padding: 0 } }, source.slice(hit, hit + target.length)))
        index = hit + target.length
      }
      parts.push(source.slice(index))
      return parts.length ? parts : source
    }

    function ArchivePreview({ preview, onClose }) {
      const [q, setQ] = useState('')
      const [openLibs, setOpenLibs] = useState({})
      const [openEntries, setOpenEntries] = useState({})
      const needle = q.trim().toLowerCase()
      const matches = (entry) => {
        if (!needle) return true
        return [entry.title, entry.tags, entry.body, ...(entry.attachments || []).map((att) => att.name)]
          .some((value) => String(value || '').toLowerCase().includes(needle))
      }
      const libraries = (preview?.libraries ?? []).map((lib) => ({ ...lib, entries: (lib.entries ?? []).filter(matches) }))
      const visibleLibs = needle ? libraries.filter((lib) => lib.entries.length) : libraries
      const shown = visibleLibs.reduce((n, lib) => n + lib.entries.length, 0)
      const badge = (text, background) => h('span', { style: { background, color: '#fff', borderRadius: 6, padding: '0 6px', fontSize: 11, lineHeight: '18px' } }, text)
      const tree = h(
        'div',
        { style: { height: '60vh', overflow: 'auto', border: hair, borderRadius: 8, padding: '8px 10px', display: 'flex', flexDirection: 'column', gap: 6 } },
        ...(visibleLibs.length
          ? visibleLibs.map((lib) => {
              const expanded = openLibs[lib.name] ?? true
              return h('div', { key: lib.name, style: { display: 'flex', flexDirection: 'column', gap: 2 } },
                h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', cursor: 'pointer' }, onClick: () => setOpenLibs((prev) => ({ ...prev, [lib.name]: !expanded })) },
                  h('span', { style: { width: 14 } }, expanded ? '▾' : '▸'),
                  h('span', { style: { fontWeight: 600 } }, lib.name),
                  h('span', { style: muted }, `${lib.entries.length} 条 · 附件 ${lib.counts.attachments} · 修订 ${lib.counts.revisions} · 墓碑 ${lib.counts.tombstones}`),
                ),
                expanded
                  ? h('div', { style: { marginLeft: 18, display: 'flex', flexDirection: 'column', gap: 2 } },
                      ...(lib.entries.length
                        ? lib.entries.slice(0, 500).map((entry) => {
                            // While searching, every matching entry is expanded regardless of
                            // any earlier manual collapse, so a hit inside the body is visible.
                            const opened = needle ? true : openEntries[entry.id] === true
                            return h('div', { key: entry.id, style: { borderTop: hair, paddingTop: 3 } },
                              h('div', { style: { display: 'flex', gap: 6, alignItems: 'baseline', cursor: 'pointer', flexWrap: 'wrap' }, onClick: () => setOpenEntries((prev) => ({ ...prev, [entry.id]: !opened })) },
                                h('span', { style: { width: 12 } }, opened ? '▾' : '▸'),
                                h('span', { style: { flex: 1, minWidth: 0 } }, highlightText(entry.title || '（无标题）', q)),
                                entry.deleted ? badge('已删除', '#8a8a8a') : null,
                                entry.sensitivity === 'sensitive' ? badge('敏感', '#c0392b') : entry.sensitivity === 'uncertain' ? badge('疑似', '#d9a52f') : null,
                                entry.tier === 'accepted' ? badge('已认可', '#2e9a6a') : null,
                              ),
                              opened
                                ? h('div', { style: { marginLeft: 18, display: 'flex', flexDirection: 'column', gap: 4, paddingBottom: 6 } },
                                    h('div', { style: { ...muted, display: 'flex', gap: 12, flexWrap: 'wrap' } },
                                      h('span', null, `创建 ${String(entry.createdAt || '—').slice(0, 19)}`),
                                      h('span', null, `修改 ${String(entry.updatedAt || '—').slice(0, 19)}`),
                                      h('span', null, `操作 ${String(entry.operatedAt || '—').slice(0, 19)}`),
                                      h('span', null, `来源 ${entry.source || '—'}`),
                                      h('span', null, `版本 v${entry.version}`),
                                    ),
                                    entry.tags ? h('div', { style: muted }, `标签：${highlightText(entry.tags, q)}`) : null,
                                    h('div', { style: { whiteSpace: 'pre-wrap', wordBreak: 'break-word' } }, highlightText(entry.body || '（没有正文）', q)),
                                    entry.attachments?.length
                                      ? h('div', { style: { ...muted, display: 'flex', flexDirection: 'column', gap: 2 } },
                                          h('div', null, `附件（${entry.attachments.length}）`),
                                          ...entry.attachments.map((att) => h('div', { key: att.name }, `${att.name} · ${fmtBytes(att.bytes)}`)),
                                        )
                                      : h('div', { style: muted }, '没有附件'),
                                    entry.revisions ? h('div', { style: muted }, `历史版本 ${entry.revisions} 个`) : null,
                                    entry.deleted ? h('div', { style: { ...muted, color: '#c0392b' } }, '这条在导入文件里是已删除状态') : null,
                                  )
                                : null,
                            )
                          })
                        : [h('div', { key: 'none', style: muted }, needle ? '没有匹配的条目' : '这个库没有条目')]),
                    )
                  : null,
              )
            })
          : [h('div', { key: 'none', style: muted }, preview ? '文件里没有库' : '加载预览…')]),
      )
      const body = h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
        h('input', { value: q, onChange: (e) => setQ(e.target.value), placeholder: '搜索标题 / 标签 / 正文 / 附件名…', style: input }),
        h('div', { style: muted }, preview ? `共 ${preview.libraries.length} 个库、${preview.total} 条知识${needle ? `，匹配 ${shown} 条` : ''}${preview.exportedAt ? ` · 导出时间 ${String(preview.exportedAt).slice(0, 19)}` : ''}` : '加载预览…'),
        tree,
      )
      if (!onClose) return body
      return h(
        'div',
        { style: { position: 'fixed', inset: 0, background: 'rgba(0,0,0,.35)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 10000 } },
        h(
          'div',
          { style: { background: 'Canvas', color: 'CanvasText', borderRadius: 12, padding: '16px 18px', width: 720, maxWidth: '96vw', border: hair, display: 'flex', flexDirection: 'column', gap: 10 }, onClick: (e) => e.stopPropagation() },
          h('div', { style: { fontWeight: 600, fontSize: 15 } }, '备份内容预览'),
          body,
          h('div', { style: { display: 'flex', justifyContent: 'flex-end' } }, h('button', { style: btn, onClick: onClose }, '关闭')),
        ),
      )
    }

    function ImportDialog({ filename, dataBase64, archive, onClose, onDone }) {
      const [preview, setPreview] = useState(null)
      const [previewError, setPreviewError] = useState('')
      const [showPreview, setShowPreview] = useState(true)
      useEffect(() => {
        let alive = true
        post('archive-preview', { dataBase64, archive })
          .then((res) => {
            if (!alive) return
            if (res?.ok) setPreview(res.preview)
            else setPreviewError(res?.error || '无法读取文件')
          })
          .catch((e) => { if (alive) setPreviewError(String(e?.message || e)) })
        return () => { alive = false }
      }, [])
      const MODES = [
        { key: 'replace', label: '替换', hint: '删除本机现有全部内容，再写入导入文件' },
        { key: 'overwrite', label: '覆盖', hint: '多出的内容导入；相同的内容以导入文件为准，不比较时间' },
        { key: 'merge', label: '增量', hint: '多出的内容导入；相同的内容保留修改时间更新的那一份' },
      ]
      const [mode, setMode] = useState('merge')
      const [left, setLeft] = useState(3)
      const [running, setRunning] = useState(false)
      const [progress, setProgress] = useState(0)
      const [done, setDone] = useState(null)
      const [error, setError] = useState('')
      const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
      const base = String(filename || '导入').replace(/\.(dshk|dsht\.json|json)$/i, '')
      const backupName = `${stamp}-${base}-备份`
      useEffect(() => {
        if (running || done) return undefined
        if (left <= 0) return undefined
        const timer = setTimeout(() => setLeft((n) => n - 1), 1000)
        return () => clearTimeout(timer)
      }, [left, running, done])
      useEffect(() => {
        if (!running) return undefined
        const timer = setInterval(() => setProgress((p) => (p < 90 ? p + 6 : p)), 250)
        return () => clearInterval(timer)
      }, [running])
      const run = async () => {
        setRunning(true)
        setError('')
        try {
          const res = await post('import', { filename, dataBase64, archive, mode })
          if (!res?.ok) {
            setError(res?.error || '导入失败')
            setRunning(false)
            return
          }
          setProgress(100)
          // Push the imported rows to the cloud and refresh their operation time.
          let syncError = ''
          try {
            await post('sync', {})
          } catch (e) {
            syncError = String(e?.message || e)
          }
          setDone({ backup: res.backup, stats: res.stats, syncError })
        } catch (e) {
          setError(String(e?.message || e))
        } finally {
          setRunning(false)
        }
      }
      const modeInfo = MODES.find((m) => m.key === mode)
      return h(
        'div',
        { style: { position: 'fixed', inset: 0, background: 'rgba(0,0,0,.35)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 10000 } },
        h(
          'div',
          { style: { background: 'Canvas', color: 'CanvasText', borderRadius: 12, padding: '16px 18px', width: 560, maxWidth: '92vw', maxHeight: '86vh', overflow: 'auto', border: hair, display: 'flex', flexDirection: 'column', gap: 10 } },
          h('div', { style: { fontWeight: 600, fontSize: 15 } }, `导入数据 · ${base}`),
          done
            ? h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
                h('div', { style: { color: '#2e9a6a', fontWeight: 600 } }, '已完成'),
                h('div', { style: muted }, `库 ${done.stats?.libraries ?? 0} 个、条目 ${done.stats?.entries ?? 0} 条、附件 ${done.stats?.attachments ?? 0} 个。`),
                h('div', { style: muted }, `导入前的备份：${done.backup?.name || backupName}（设置 → 数据管理 → 备份列表里可以回滚/下载）`),
                done.syncError ? h('div', { style: { color: '#c0392b' } }, `已导入，但同步云端失败：${done.syncError}`) : h('div', { style: muted }, '已尝试同步到云端。'),
              )
            : h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: 10 } },
                h('button', { style: { ...btn, alignSelf: 'flex-start' }, onClick: () => setShowPreview((v) => !v) }, showPreview ? '收起文件预览' : '预览文件内容'),
                showPreview
                  ? (previewError
                      ? h('div', { style: { color: '#c0392b' } }, previewError)
                      : h(ArchivePreview, { preview: preview }))
                  : null,
                h('div', { style: muted }, '先选择处理方式。鼠标悬停可看说明；确认按钮 3 秒后可用。'),
                ...MODES.map((item) =>
                  h(
                    'label',
                    {
                      key: item.key,
                      title: `${item.label}：${item.hint}`,
                      style: { display: 'flex', gap: 8, alignItems: 'flex-start', border: hair, borderRadius: 8, padding: '8px 10px', cursor: 'pointer', background: mode === item.key ? 'color-mix(in srgb, currentColor 6%, transparent)' : 'transparent' },
                    },
                    h('input', { type: 'radio', name: 'mode', checked: mode === item.key, onChange: () => setMode(item.key) }),
                    h('span', null, h('div', { style: { fontWeight: 600 } }, item.label), h('div', { style: muted }, item.hint)),
                  ),
                ),
                h('div', { style: { ...muted, borderTop: hair, paddingTop: 8 } },
                  h('div', null, `将自动创建备份：${backupName}`),
                  h('div', null, '回滚位置：设置 → 数据管理 → 备份列表'),
                  h('div', null, `本次操作：${modeInfo?.hint || ''}`),
                ),
                running
                  ? h('div', { style: { height: 8, background: 'color-mix(in srgb, currentColor 10%, transparent)', borderRadius: 4, overflow: 'hidden' } },
                      h('div', { style: { height: '100%', width: `${progress}%`, background: '#2f6fd0', transition: 'width .25s' } }))
                  : null,
                error ? h('div', { style: { color: '#c0392b' } }, error) : null,
              ),
          h(
            'div',
            { style: { display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 4 } },
            h('button', { style: btn, onClick: onClose, disabled: running }, done ? '关闭' : '取消'),
            done
              ? null
              : h('button', { style: btnPrimary, disabled: running || left > 0, onClick: run }, running ? '导入中…' : left > 0 ? `${left} 秒后可执行` : '确认执行'),
          ),
        ),
      )
    }

    function fileToBase64(file) {
      return new Promise((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => {
          const bytes = new Uint8Array(reader.result)
          let binary = ''
          const step = 0x8000
          for (let i = 0; i < bytes.length; i += step) {
            binary += String.fromCharCode(...bytes.subarray(i, i + step))
          }
          resolve(btoa(binary))
        }
        reader.onerror = () => reject(reader.error || new Error('读取文件失败'))
        reader.readAsArrayBuffer(file)
      })
    }

    function DataTools({ onClear, clearMsg }) {
      const [msg, setMsg] = useState('')
      const [pending, setPending] = useState(null)
      const pickFile = async (event) => {
        const file = event.target.files?.[0]
        event.target.value = ''
        if (!file) return
        try {
          const dataBase64 = await fileToBase64(file)
          setPending({ filename: file.name, dataBase64 })
        } catch (e) {
          setMsg(`无法读取：${e?.message || e}`)
        }
      }
      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 10 } },
        h(
          'div',
          { style: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' } },
          h('a', { href: `${API}/export`, download: 'dsh-knowledge.dshk', style: { ...btn, textDecoration: 'none', color: 'inherit' } }, '导出全部数据'),
          h('label', { style: { ...btn, cursor: 'pointer', margin: 0 } }, '导入数据', h('input', { type: 'file', accept: '.dshk,application/octet-stream', style: { display: 'none' }, onChange: pickFile })),
          h('button', { style: { ...btn, background: '#c0392b', borderColor: '#c0392b', color: '#fff' }, onClick: onClear }, '清除插件全部数据'),
        ),
        h('div', { style: muted }, '导出是单个 .dshk 文件，包含所有库、表结构、条目与附件；导出不会产生备份记录。备份的管理在「同步与备份」页。'),
        msg ? h('div', { style: muted }, msg) : null,
        clearMsg ? h('div', { style: muted }, clearMsg) : null,
        pending
          ? h(ImportDialog, {
              filename: pending.filename,
              dataBase64: pending.dataBase64,
              onClose: () => setPending(null),
              onDone: () => setPending(null),
            })
          : null,
      )
    }

    function RenameDialog({ initial, onCancel, onSave }) {
      const [value, setValue] = useState(initial || '')
      const busy = value.trim().length === 0
      return h(
        'div',
        { style: { position: 'fixed', inset: 0, background: 'rgba(0,0,0,.35)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 10000 } },
        h(
          'div',
          { style: { background: 'Canvas', color: 'CanvasText', borderRadius: 12, padding: '16px 18px', width: 420, maxWidth: '92vw', border: hair, display: 'flex', flexDirection: 'column', gap: 10 }, onClick: (e) => e.stopPropagation() },
          h('div', { style: { fontWeight: 600, fontSize: 15 } }, '重命名备份'),
          h('input', {
            value,
            autoFocus: true,
            onChange: (e) => setValue(e.target.value),
            onKeyDown: (e) => { if (e.key === 'Enter' && !busy) onSave(value.trim()); if (e.key === 'Escape') onCancel() },
            style: input,
          }),
          h('div', { style: muted }, '不需要写 .dshk 后缀，保存时自动加。'),
          h('div', { style: { display: 'flex', gap: 8, justifyContent: 'flex-end' } },
            h('button', { style: btn, onClick: onCancel }, '取消'),
            h('button', { style: btnPrimary, disabled: busy, onClick: () => onSave(value.trim()) }, '保存'),
          ),
        ),
      )
    }

    function BackupPanel() {
      const [rows, setRows] = useState([])
      const [page, setPage] = useState(0)
      const [selected, setSelected] = useState([])
      const [msg, setMsg] = useState('')
      const [busy, setBusy] = useState('')
      const [pending, setPending] = useState(null)
      const [renaming, setRenaming] = useState(null)
      const [previewData, setPreviewData] = useState(null)
      const [previewError, setPreviewError] = useState('')
      const PAGE = 10
      const load = () => fetch(`${API}/backups`).then((r) => r.json()).then((d) => setRows(d.backups || [])).catch(() => {})
      useEffect(() => { load() }, [])
      const pages = Math.max(1, Math.ceil(rows.length / PAGE))
      const view = rows.slice(page * PAGE, page * PAGE + PAGE)
      const toggle = (path) => setSelected((prev) => (prev.includes(path) ? prev.filter((p) => p !== path) : [...prev, path]))
      const toggleAll = () => setSelected(view.every((r) => selected.includes(r.path)) ? selected.filter((p) => !view.some((r) => r.path === p)) : [...new Set([...selected, ...view.map((r) => r.path)])])
      const viewBackup = async (backup) => {
        setPreviewError('')
        setPreviewData({ loading: true })
        try {
          const res = await api(`backup/preview?path=${encodeURIComponent(backup.path)}`)
          if (res?.ok) setPreviewData(res.preview)
          else { setPreviewData(null); setPreviewError(res?.error || '无法读取备份') }
        } catch (error) {
          setPreviewData(null)
          setPreviewError(String(error?.message || error))
        }
      }
      const removeOne = async (backup) => {
        if (!window.confirm(`删除备份 ${String(backup.path).split(/[\\/]/).pop()}？`)) return
        await post('backup/delete', { path: backup.path })
        setSelected((prev) => prev.filter((p) => p !== backup.path))
        load()
      }
      const removeSelected = async () => {
        if (!selected.length) return
        if (!window.confirm(`删除选中的 ${selected.length} 个备份？`)) return
        setBusy('delete')
        try {
          for (const path of selected) await post('backup/delete', { path })
          setSelected([])
          setMsg(`已删除 ${selected.length} 个备份`)
          load()
        } finally {
          setBusy('')
        }
      }
      const rename = (backup) => {
        setRenaming({
          backup,
          initial: String(backup.path).split(/[\\/]/).pop().replace(/\.dshk$/, ''),
        })
      }
      const doRename = async (name) => {
        const target = renaming?.backup
        if (!target) return
        try {
          await post('backup/rename', { path: target.path, name })
          setRenaming(null)
          load()
        } catch (error) {
          setMsg(`重命名失败：${error?.message || error}`)
        }
      }
      const restore = async (backup) => {
        if (!window.confirm('用这个备份替换当前全部内容？替换前不会再自动备份。')) return
        setBusy('restore')
        try {
          await post('restore-backup', { path: backup.path })
          setMsg('已回滚，建议刷新页面')
        } catch (e) {
          setMsg(`回滚失败：${e?.message || e}`)
        } finally {
          setBusy('')
        }
      }
      return h(
        'div',
        { style: card },
        h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
          h('div', { style: { fontWeight: 600, flex: 1 } }, `备份（${rows.length}）`),
          h('button', { style: btn, disabled: busy === 'backup', onClick: async () => {
            setBusy('backup')
            try {
              const res = await post('backup/create', { label: '手动' })
              setMsg(res?.ok ? `已创建备份：${res.backup?.name || ''}` : '备份失败')
              load()
            } catch (e) {
              setMsg(`备份失败：${e?.message || e}`)
            } finally {
              setBusy('')
            }
          } }, busy === 'backup' ? '备份中…' : '立即备份'),
          h('label', { style: { ...btn, cursor: 'pointer', margin: 0 } }, '导入', h('input', {
            type: 'file',
            accept: '.dshk,application/octet-stream',
            style: { display: 'none' },
            onChange: async (event) => {
              const file = event.target.files?.[0]
              event.target.value = ''
              if (!file) return
              try {
                const dataBase64 = await fileToBase64(file)
                setPending({ filename: file.name, dataBase64 })
              } catch (e) {
                setMsg(`无法读取：${e?.message || e}`)
              }
            },
          })),
          h('button', { style: btn, onClick: toggleAll }, view.length && view.every((r) => selected.includes(r.path)) ? '取消本页' : '全选本页'),
          h('button', { style: btn, disabled: !selected.length || busy === 'delete', onClick: removeSelected }, `删除所选（${selected.length}）`),
        ),
        msg ? h('div', { style: muted }, msg) : null,
        ...(view.length
          ? view.map((backup) =>
              h(
                'div',
                { key: backup.path, style: { ...muted, display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', borderTop: hair, paddingTop: 6 } },
                h('input', { type: 'checkbox', checked: selected.includes(backup.path), onChange: () => toggle(backup.path) }),
                h('span', { style: { flex: 1, minWidth: 160, wordBreak: 'break-all' } }, String(backup.path).split(/[\\/]/).pop()),
                h('span', null, String(backup.createdAt).slice(0, 19)),
                h('button', { style: { ...btn, padding: '2px 8px', fontSize: 12 }, onClick: () => viewBackup(backup) }, '查看'),
                h('a', { href: `${API}/backup/download?path=${encodeURIComponent(backup.path)}`, download: true, style: { ...btn, textDecoration: 'none', color: 'inherit', padding: '2px 8px', fontSize: 12 } }, '下载'),
                h('button', { style: { ...btn, padding: '2px 8px', fontSize: 12 }, onClick: () => rename(backup) }, '重命名'),
                h('button', { style: { ...btn, padding: '2px 8px', fontSize: 12 }, disabled: busy === 'restore', onClick: () => restore(backup) }, '回滚'),
                h('button', { style: { ...btn, padding: '2px 8px', fontSize: 12 }, onClick: () => removeOne(backup) }, '删除'),
              ),
            )
          : [h('div', { key: 'none', style: muted }, '还没有备份；导入数据时才会自动生成')]),
        pending
          ? h(ImportDialog, { filename: pending.filename, dataBase64: pending.dataBase64, onClose: () => setPending(null), onDone: () => { setPending(null); load() } })
          : null,
        renaming
          ? h(RenameDialog, { initial: renaming.initial, onCancel: () => setRenaming(null), onSave: doRename })
          : null,
        previewData
          ? h(ArchivePreview, {
              preview: previewData.loading ? null : previewData,
              onClose: () => { setPreviewData(null); setPreviewError('') },
            })
          : null,
        previewError ? h('div', { style: { color: '#c0392b' } }, previewError) : null,
        h('div', { style: { display: 'flex', gap: 8, justifyContent: 'flex-end', alignItems: 'center' } },
          h('button', { style: btn, disabled: page <= 0, onClick: () => setPage((p) => Math.max(0, p - 1)) }, '上一页'),
          h('span', { style: muted }, `${page + 1} / ${pages}`),
          h('button', { style: btn, disabled: page >= pages - 1, onClick: () => setPage((p) => Math.min(pages - 1, p + 1)) }, '下一页'),
        ),
      )
    }

    function SettingsPage() {
      const [form, setForm] = useState(null)
      const [saved, setSaved] = useState(false)
      const [applyMsg, setApplyMsg] = useState('')
      useEffect(() => {
        fetch(`${API}/settings`).then((r) => r.json()).then((d) => setForm({ ...SETTINGS_DEFAULTS, ...(d.settings || {}) })).catch(() => setForm({ ...SETTINGS_DEFAULTS }))
      }, [])
      const setField = (k, v) => setForm((prev) => ({ ...prev, [k]: v }))
      const [clearOpen, setClearOpen] = useState(false)
      const [riskOpen, setRiskOpen] = useState(false)
      const [clearMsg, setClearMsg] = useState('')
      const save = async () => {
        await post('settings', { settings: form })
        setSaved(true)
        setTimeout(() => setSaved(false), 2000)
      }
      const applyAttachmentsToAll = async () => {
        const res = await post('settings', { settings: { pushAttachments: Boolean(form.pushAttachments) }, applyToConnections: Boolean(form.pushAttachments) })
        setApplyMsg(res?.ok ? `已把「${form.pushAttachments ? '推送' : '不推送'}」应用到 ${(res.connections || []).length} 个连接` : '应用失败')
        setTimeout(() => setApplyMsg(''), 4000)
      }
      if (!form) return h(Section, { title: '设置' }, h(Empty, { text: '加载中…' }))
      const field = (key, type) =>
        type === 'checkbox'
          ? h('input', { type: 'checkbox', checked: Boolean(form[key]), onChange: (e) => setField(key, e.target.checked) })
          : type === 'textarea'
            ? h('textarea', {
                value: form[key] ?? '',
                onChange: (e) => setField(key, e.target.value),
                rows: 3,
                style: { ...input, width: '100%', minHeight: 64, resize: 'vertical', fontFamily: 'inherit' },
              })
            : h('input', {
                type: type === 'number' ? 'number' : 'text',
                value: form[key] ?? '',
                onChange: (e) => setField(key, type === 'number' ? Number(e.target.value) : e.target.value),
                style: { ...input, width: '100%', minWidth: 180 },
              })
      return h(
        Section,
        { title: '设置', desc: '全局配置；修改后保存，标注“重启生效”的需重启 DSH', actions: h('div', { style: { display: 'flex', gap: 8 } }, h('button', { style: btn, onClick: () => fetch(`${API}/settings`).then((r) => r.json()).then((d) => setForm({ ...SETTINGS_DEFAULTS, ...(d.settings || {}) })).catch(() => {}) }, '刷新'), h('button', { style: btnPrimary, onClick: save }, saved ? '已保存' : '保存')) },

        h(
          SettingsGroup,
          { title: '同步与云端', desc: '外部库（MariaDB / MySQL）的轮询节奏，以及哪些内容会离开本机' },
          h(SettingsRow, { label: '同步间隔（秒，最小 30）', tip: '后台轮询云端的间隔，最小 30 秒，重启后生效' }, field('syncIntervalSec', 'number')),
          h(
            SettingsRow,
            {
              label: '默认推送附件',
              tip: '开启后，附件文件本体随条目一起推送到云端库；关闭则只同步文本。这里改的是新连接的默认值，已有连接可在「库与连接」里逐个改，或点右侧按钮统一应用。',
            },
            h(
              'div',
              { style: { display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' } },
              h('label', { style: { display: 'flex', gap: 6, alignItems: 'center' } }, field('pushAttachments', 'checkbox'), '同步附件到云端（默认开）'),
              h('button', { style: btn, onClick: applyAttachmentsToAll }, '应用到所有已有连接'),
              applyMsg ? h('span', { style: muted }, applyMsg) : null,
            ),
          ),
          h(
            SettingsRow,
            { label: '云端 AI 读取敏感知识', tip: '默认关闭：敏感知识不进入模型上下文；开启后云端 AI 可读取敏感条目' },
            h(
              'label',
              { style: { display: 'flex', gap: 6, alignItems: 'center' } },
              h('input', {
                type: 'checkbox',
                checked: Boolean(form.cloudAccess),
                onChange: (e) => {
                  if (e.target.checked) setRiskOpen(true)
                  else setField('cloudAccess', false)
                },
              }),
              '允许云端 AI 读取敏感条目',
            ),
          ),
        ),

        h(
          SettingsGroup,
          { title: '敏感词', desc: '命中后把条目标为疑似 / 敏感，敏感条目不进入云端' },
          h(SettingsRow, { label: '默认敏感词（每行一个）', tip: '内置敏感词，用于把命中条目标为疑似/敏感' }, field('defaultSensitiveKeywords', 'textarea')),
          h(SettingsRow, { label: '自定义敏感词（每行一个）', tip: '额外补充的敏感词，每行一个' }, field('sensitiveKeywords', 'textarea')),
        ),

        h(
          SettingsGroup,
          { title: '附件', desc: '附件大小与单库容量；是否上传云端在上面的「同步与云端」里控制' },
          h(SettingsRow, { label: '附件单件上限（MB，0 = 不限）', tip: '单个附件允许的最大体积' }, field('attachmentMaxMB', 'number')),
          h(SettingsRow, { label: '附件单库上限（MB，0 = 不限）', tip: '单个库附件总量上限，超出后新附件会被拒绝' }, field('attachmentMaxTotalMB', 'number')),
        ),

        h(
          SettingsGroup,
          { title: '注入', desc: '每轮回答前自动带进上下文的检索结果规模' },
          h(SettingsRow, { label: '注入每轮最多条数', tip: '每轮回答最多注入的知识条数' }, field('injectMaxEntries', 'number')),
          h(SettingsRow, { label: '注入每轮最多字数', tip: '每轮回答最多注入的字数' }, field('injectMaxChars', 'number')),
        ),

        h(
          SettingsGroup,
          { title: '数据管理', desc: '备份、导出、导入与清除；备份只存在本机' },
          h(DataTools, { onClear: () => setClearOpen(true), clearMsg }),
        ),

        h(ConfirmDialog, {
          open: riskOpen,
          title: '允许云端 AI 读取敏感知识？',
          desc: '云端 AI 需要读取数据后才能为你总结，这会导致敏感数据发送到模型服务商，可能导致泄露；也不排除云端 AI 会以此作为训练语料。确认开启后，kb_search 将把敏感条目返回给模型。取消可随时点击。',
          confirmLabel: '确认开启',
          onClose: () => setRiskOpen(false),
          onConfirm: () => {
            setRiskOpen(false)
            setField('cloudAccess', true)
          },
        }),
        h(ConfirmDialog, {
          open: clearOpen,
          title: '清除全部数据',
          desc: '将删除所有知识、附件、修订、备份，以及设置项与外部连接配置，且不可恢复。',
          confirmLabel: '确认清除',
          onClose: () => setClearOpen(false),
          onConfirm: async () => {
            setClearOpen(false)
            await post('wipe-all', {})
            setClearMsg('全部数据已清除，建议重启 DSH')
          },
        }),
      )
    }

    // ---------------------------------------------------------------- sync / trash / stats / guide
    function SyncPage() {
      return h(
        Section,
        { title: '备份与恢复', desc: '备份只存在本机；导入、回滚与多选管理都在这里' },
        h(BackupPanel),
      )
    }

    function TrashPage({ flashId, clearFlash }) {
      const { data, reload } = useApi('trash')
      const [viewEntry, setViewEntry] = useState(null)
      useEffect(() => {
        if (!flashId) return undefined
        let alive = true
        const timer = setTimeout(() => {
          if (!alive) return
          flashEntryRow(flashId)
          clearFlash?.()
        }, 600)
        return () => { alive = false; clearTimeout(timer) }
      }, [flashId])
      return h(
        Section,
        { title: '已删除条目', desc: '墓碑永久保留，可一键还原并双向传播', actions: h('button', { style: btn, onClick: reload }, '刷新') },
        !data ? h(Empty, { text: '加载中…' }) : null,
        ...(data?.groups ?? []).map((group) =>
          h(
            'div',
            { key: group.library, style: { display: 'flex', flexDirection: 'column', gap: 6 } },
            h('div', { style: muted }, group.library),
            ...group.items.map((item) =>
              h(
                'div',
                { key: item.id, 'data-kb-id': item.id, style: { ...rowStyle(), cursor: 'default', flexDirection: 'row', alignItems: 'flex-start', gap: 10 } },
                h('div', { style: { flex: 1, minWidth: 0 } },
                  h('div', { style: { fontWeight: 600 } }, item.title || item.id),
                  h('div', { style: muted }, String(item.deletedAt).slice(0, 19)),
                  item.body ? h('div', { style: { whiteSpace: 'pre-wrap', fontSize: 12, color: 'inherit', marginTop: 4, lineHeight: '18px', maxHeight: '38px', overflow: 'hidden' } }, item.body) : null,
                  item.tags ? h('div', { style: { ...muted, fontSize: 11 } }, `标签：${item.tags}`) : null,
                ),
                h('div', { style: { display: 'flex', gap: 6 } },
                  h('button', { style: { ...btnPrimary, padding: '1px 10px', fontSize: 12, background: '#3a6ea5', color: '#fff' }, onClick: (e) => { e.stopPropagation(); setViewEntry({ library: group.library, id: item.id }) } }, '详情'),
                  h('button', { style: btn, onClick: async () => { await post('restore', { lib: group.library, ids: [item.id] }); reload() } }, '还原'),
                ),
              ),
            ),
          ),
        ),
        data && !data.groups.length ? h(Empty, { text: '没有已删除条目' }) : null,
        viewEntry ? h(EntryViewModal, { library: viewEntry.library, id: viewEntry.id, onClose: () => setViewEntry(null) }) : null,
      )
    }

    function StatsPage() {
      const { data, reload } = useApi('state')
      return h(
        Section,
        { title: '统计', desc: '各库条数与体积、tier 与敏感分布、附件占用、修订数', actions: h('button', { style: btn, onClick: reload }, '刷新') },
        !data ? h(Empty, { text: '加载中…' }) : null,
        ...(data?.libraries ?? []).map((lib) =>
          h(
            'div',
            { key: lib.library, style: card },
            h('div', { style: { fontWeight: 600 } }, lib.library),
            h('div', null, `总条目 ${lib.total} · 修订 ${lib.revisions} · 墓碑 ${lib.tombstones}`),
            h('div', { style: muted }, (lib.byTier || []).map((r) => `${r.tier === 'accepted' ? '明确认可' : '默许认可'} ${r.n}`).join(' · ') || '无'),
            h('div', { style: muted }, (lib.bySensitivity || []).map((r) => `${r.sensitivity === 'safe' ? '普通' : r.sensitivity === 'uncertain' ? '疑似' : '敏感'} ${r.n}`).join(' · ') || '无'),
            h('div', { style: muted }, `附件 ${lib.attachments?.n ?? 0} 个 · ${lib.attachments?.bytes ?? 0} B`),
          ),
        ),
      )
    }

    function renderInline(text, keyPrefix) {
      const parts = []
      const pattern = /(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\([^)]+\)|~~[^~]+~~)/g
      let last = 0
      let match
      let index = 0
      while ((match = pattern.exec(text)) !== null) {
        if (match.index > last) parts.push(text.slice(last, match.index))
        const token = match[0]
        if (token.startsWith('~~')) parts.push(h('del', { key: `${keyPrefix}-d-${index}` }, token.slice(2, -2)))
        else if (token.startsWith('**')) parts.push(h('strong', { key: `${keyPrefix}-b-${index}` }, token.slice(2, -2)))
        else if (token.startsWith('`')) parts.push(h('code', { key: `${keyPrefix}-c-${index}`, style: { background: 'color-mix(in srgb, currentColor 10%, transparent)', padding: '0 4px', borderRadius: 4 } }, token.slice(1, -1)))
        else {
          const m = /\[([^\]]+)\]\(([^)]+)\)/.exec(token)
          parts.push(h('a', { key: `${keyPrefix}-a-${index}`, href: m[2], target: '_blank', rel: 'noreferrer', style: { color: 'inherit', textDecoration: 'underline' } }, m[1]))
        }
        index += 1
        last = match.index + token.length
      }
      if (last < text.length) parts.push(text.slice(last))
      return parts
    }

    function MarkdownView({ text }) {
      const NL = String.fromCharCode(10)
      const lines = String(text || '').split(NL)
      const blocks = []
      const isSep = (line) => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(line)
      const cells = (line) => line.replace(/^\s*\||\|\s*$/g, '').split('|').map((c) => c.trim())
      let i = 0
      while (i < lines.length) {
        const line = lines[i]
        if (line.startsWith('```')) {
          const code = []
          i += 1
          while (i < lines.length && !lines[i].startsWith('```')) {
            code.push(lines[i])
            i += 1
          }
          i += 1
          blocks.push(h('pre', { key: 'code-' + i, style: { border: hair, borderRadius: 8, padding: '8px 10px', overflow: 'auto', margin: '6px 0', fontSize: 12 } }, h('code', null, code.join(NL))))
          continue
        }
        if (/^\s*$/.test(line)) { i += 1; continue }
        if (line.includes('|') && i + 1 < lines.length && isSep(lines[i + 1])) {
          const header = cells(line)
          const rows = []
          i += 2
          while (i < lines.length && lines[i].includes('|') && lines[i].trim()) {
            rows.push(cells(lines[i]))
            i += 1
          }
          blocks.push(
            h('div', { key: 'table-' + i, style: { overflow: 'auto', margin: '8px 0' } },
              h('table', { style: { borderCollapse: 'collapse', fontSize: 12, width: '100%' } },
                h('thead', null, h('tr', null, ...header.map((c, ci) => h('th', { key: ci, style: { border: hair, padding: '4px 8px', textAlign: 'left', background: 'color-mix(in srgb, currentColor 6%, transparent)' } }, ...renderInline(c, 'th-' + ci))))),
                h('tbody', null, ...rows.map((row, ri) => h('tr', { key: ri }, ...row.map((c, ci) => h('td', { key: ci, style: { border: hair, padding: '4px 8px' } }, ...renderInline(c, 'td-' + ri + '-' + ci)))))),
              ),
            ),
          )
          continue
        }
        const heading = /^(#{1,4})\s+(.*)$/.exec(line)
        if (heading) {
          const level = heading[1].length
          blocks.push(h('h' + Math.min(level + 1, 5), { key: 'h-' + i, style: { margin: '10px 0 4px', fontSize: level === 1 ? 18 : level === 2 ? 16 : 14 } }, ...renderInline(heading[2], 'h-' + i)))
          i += 1
          continue
        }
        if (/^(---|\*\*\*)\s*$/.test(line)) {
          blocks.push(h('hr', { key: 'hr-' + i, style: { border: 0, borderTop: hair, margin: '12px 0' } }))
          i += 1
          continue
        }
        if (line.startsWith('>')) {
          const quote = []
          while (i < lines.length && lines[i].startsWith('>')) {
            quote.push(lines[i].replace(/^>\s?/, ''))
            i += 1
          }
          blocks.push(h('blockquote', { key: 'bq-' + i, style: { margin: '6px 0', paddingLeft: 10, borderLeft: '3px solid color-mix(in srgb, currentColor 30%, transparent)' } }, ...quote.map((q, qi) => h('p', { key: qi, style: { margin: '2px 0' } }, ...renderInline(q, 'bq-' + i + '-' + qi)))))
          continue
        }
        if (/^\s*[-*]\s+/.test(line)) {
          const items = []
          while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
            items.push(lines[i].replace(/^\s*[-*]\s+/, ''))
            i += 1
          }
          blocks.push(h('ul', { key: 'ul-' + i, style: { margin: '4px 0', paddingLeft: 18 } }, ...items.map((it, ii) => h('li', { key: ii }, ...renderInline(it, 'ul-' + i + '-' + ii)))))
          continue
        }
        if (/^\s*\d+\.\s+/.test(line)) {
          const items = []
          while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
            items.push(lines[i].replace(/^\s*\d+\.\s+/, ''))
            i += 1
          }
          blocks.push(h('ol', { key: 'ol-' + i, style: { margin: '4px 0', paddingLeft: 20 } }, ...items.map((it, ii) => h('li', { key: ii }, ...renderInline(it, 'ol-' + i + '-' + ii)))))
          continue
        }
        blocks.push(h('p', { key: 'p-' + i, style: { margin: '4px 0' } }, ...renderInline(line, 'p-' + i)))
        i += 1
      }
      return h('div', { style: { display: 'flex', flexDirection: 'column' } }, ...blocks)
    }

    function GuidePage() {
      const [text, setText] = useState('')
      useEffect(() => {
        fetch(`${API}/deploy`).then((r) => (r.ok ? r.text() : '部署手册暂不可用')).then(setText).catch(() => setText('部署手册暂不可用'))
      }, [])
      return h(
        Section,
        {
          title: '教学文档',
          desc: '部署步骤 + 附件 / 同步设置 + 排障',
          actions: [
            h('a', { key: 'dl', href: `${API}/deploy`, download: '部署手册.md', style: { ...btn, textDecoration: 'none', display: 'inline-block' } }, '下载部署手册'),
            h('button', { key: 'refresh', style: btn, onClick: () => fetch(`${API}/deploy`).then((r) => (r.ok ? r.text() : '部署手册暂不可用')).then(setText).catch(() => setText('部署手册暂不可用')) }, '刷新'),
          ],
        },
        h('div', { style: { ...card, overflow: 'auto' } }, text ? h(MarkdownView, { text }) : h('div', { style: muted }, '加载中…')),
      )
    }


    // ---------------------------------------------------------------- per-message knowledge
    // 调用记录：跟在消息按钮后面的一颗小按钮
    function probeProps(kind, props) {
      try {
        const info = { kind, at: new Date().toISOString(), keys: Object.keys(props || {}) }
        try {
          info.turn = typeof props?.turn === 'object' ? Object.keys(props.turn || {}) : String(props?.turn)
        } catch {
          /* ignore */
        }
        try {
          info.message = typeof props?.message === 'object' ? Object.keys(props.message || {}) : typeof props?.message
        } catch {
          /* ignore */
        }
      } catch {
        /* ignore */
      }
    }

    function collectSearchIds(value) {
      const out = new Set()
      const seen = new Set()
      const walk = (node, depth) => {
        if (!node || depth > 4 || out.size >= 30) return
        if (typeof node === 'string') {
          if (node.includes('"hits"') || node.includes('kb_search')) {
            const matches = node.match(/"id"\s*:\s*"([0-9a-fA-F-]{36})"/g) || []
            for (const m of matches) out.add(m.replace(/.*"([0-9a-fA-F-]{36})".*/, '$1'))
          }
          return
        }
        if (typeof node !== 'object') return
        if (seen.has(node)) return
        seen.add(node)
        try {
          if (Array.isArray(node)) {
            for (const item of node.slice(0, 50)) walk(item, depth + 1)
            return
          }
          for (const key of ['message', 'turn', 'parts', 'content', 'toolCalls', 'tool_calls', 'calls', 'node', 'data', 'result', 'output', 'items', 'blocks']) {
            if (key in node) walk(node[key], depth + 1)
          }
        } catch {
          /* ignore hostile getters */
        }
      }
      try {
        walk(value, 0)
      } catch {
        /* ignore */
      }
      return out
    }

    function KnowledgeTail() {
      return null
    }

    function KnowledgeTailDisabled(props) {
      const { messageId, sessionId } = props
      const [data, setData] = useState(null)
      useEffect(() => {
        if (!messageId) return undefined
        let alive = true
        fetch(`${API}/turn?messageId=${encodeURIComponent(messageId)}`)
          .then((r) => (r.ok ? r.json() : null))
          .then((value) => {
            if (alive) setData(value)
          })
          .catch(() => {})
        return () => {
          alive = false
        }
      }, [messageId])
      const toolIds = Array.from(collectSearchIds(props))
      const [toolEntries, setToolEntries] = useState(null)
      useEffect(() => {
        if (!toolIds.length) return undefined
        let alive = true
        fetch(`${API}/entries-by-ids?ids=${encodeURIComponent(toolIds.join(','))}`)
          .then((r) => r.json())
          .then((res) => {
            if (alive) setToolEntries(res?.entries ?? [])
          })
          .catch(() => {})
        return () => {
          alive = false
        }
      }, [toolIds.join(',')])
      const citedIds = toolIds.length ? toolIds : data?.turn?.cited ?? []
      const cited = citedIds.length
      const [open, setOpen] = useState(false)
      const entries = toolIds.length ? (toolEntries ?? []) : (data?.entries ?? []).filter((e) => citedIds.includes(e.entry.id))
      if ((!messageId && !toolIds.length) || !cited) return null
      return h(
        'span',
        { style: { display: 'inline-flex', alignItems: 'center', position: 'relative' } },
        h(
          'button',
          {
            style: { ...btn, borderRadius: 999, padding: '2px 10px', fontSize: 12 },
            title: '本轮引用的知识',
            onClick: () => setOpen(true),
          },
          `引用 ${cited} 条`,
        ),
        h(
          Popover,
          { open, onClose: () => setOpen(false), title: `本轮引用 ${cited} 条` },
          ...entries.map(({ entry, library }) =>
            h(
              'div',
              {
                key: entry.id,
                className: 'kb-pop-item',
                style: { cursor: 'pointer', padding: '5px 6px', borderRadius: 6, display: 'flex', gap: 6, alignItems: 'center' },
                onClick: () => {
                  setOpen(false)
                  openKnowledgePage('entries', entry.id, !!entry.deleted)
                },
              },
              h('span', { style: { opacity: 0.6, flex: '0 0 auto' } }, '·'),
              h('span', { style: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, `${entry.title}（${library}）`),
            ),
          ),
        ),
      )
    }

    // 本轮新增：独立区域展示
    function scanTurnTools(turn) {
      const created = new Set()
      const cited = new Set()
      const seen = new Set()
      const idsOf = (text) => text.match(/"id"\s*:\s*"([0-9a-fA-F-]{36})"/g) || []
      const walk = (node, depth) => {
        if (!node || depth > 5) return
        if (typeof node === 'string') {
          if (node.includes('kb_search')) {
            for (const raw of idsOf(node)) {
              const id = raw.replace(/.*"([0-9a-fA-F-]{36})".*/, '$1')
              cited.add(id)
            }
          }
          return
        }
        if (typeof node !== 'object' || seen.has(node)) return
        seen.add(node)
        if (Array.isArray(node)) {
          for (const item of node.slice(0, 80)) walk(item, depth + 1)
          return
        }
        const name = node.name || node.toolName || node.tool || ''
        if (typeof name === 'string' && (name.includes('kb_record') || name.includes('kb_search'))) {
          const isSearch = name.includes('kb_search')
          let text = ''
          try {
            text = JSON.stringify(node)
          } catch {
            text = ''
          }
          for (const raw of idsOf(text)) {
            const id = raw.replace(/.*"([0-9a-fA-F-]{36})".*/, '$1')
            if (isSearch) cited.add(id)
            else created.add(id)
          }
        }
        for (const key of ['data', 'steps', 'content', 'result', 'output', 'message', 'parts', 'calls', 'toolCalls', 'turn']) {
          if (key in node) walk(node[key], depth + 1)
        }
      }
      try {
        walk(turn, 0)
      } catch {
        /* ignore */
      }
      for (const id of created) cited.delete(id)
      return { created: Array.from(created), cited: Array.from(cited) }
    }

    function toIso(value) {
      if (!value) return ''
      const raw = typeof value === 'object' ? value.time ?? value.at ?? value.ts : value
      if (raw === undefined || raw === null || raw === '') return ''
      if (typeof raw === 'number') return new Date(raw > 1e12 ? raw : raw * 1000).toISOString()
      const t = Date.parse(raw)
      return Number.isFinite(t) ? new Date(t).toISOString() : ''
    }

    function KnowledgeTailInTurn(props) {
      const turn = props?.turn
      const sessionId = props?.sessionId || ''
      const start = toIso(turn?.start)
      const end = toIso(turn?.end)
      const fallback = scanTurnTools(turn)
      const [ids, setIds] = useState({ created: [], updated: [], cited: [], states: {} })
      useEffect(() => {
        try {
        } catch {
          /* ignore */
        }
      }, [])
      const [rows, setRows] = useState(null)
      const [rowsError, setRowsError] = useState(false)
      const [rowsTry, setRowsTry] = useState(0)
      const [open, setOpen] = useState(false)
      const [dir, setDir] = useState('below')
      useEffect(() => {
        let alive = true
        let timer = null
        const attempt = (round) => {
          if (sessionId && start && end) {
            fetch(`${API}/turn-window?sessionId=${encodeURIComponent(sessionId)}&from=${encodeURIComponent(start)}&to=${encodeURIComponent(end)}`)
              .then((r) => r.json())
              .then((data) => {
                if (!alive) return
                if (data && (data.created?.length || data.updated?.length || data.cited?.length)) {
                  setIds({ created: data.created ?? [], updated: data.updated ?? [], cited: data.cited ?? [], states: data.states ?? {} })
                  return
                }
                if (round < 5) timer = setTimeout(() => attempt(round + 1), 1200)
                else setIds({ created: [], updated: [], cited: fallback.cited })
              })
              .catch(() => {
                if (alive) timer = setTimeout(() => attempt(round + 1), 1500)
              })
            return
          }
          setIds({ created: [], updated: [], cited: fallback.cited })
        }
        attempt(0)
        return () => {
          alive = false
          if (timer) clearTimeout(timer)
        }
      }, [sessionId, start, end, turn?.status])
      useEffect(() => {
        const all = [...ids.created, ...ids.updated, ...ids.cited]
        if (!all.length) return undefined
        let alive = true
        setRowsError(false)
        fetch(`${API}/entries-by-ids?ids=${encodeURIComponent(all.join(','))}`)
          .then((r) => r.json())
          .then((res) => {
            if (!alive) return
            const list = res?.entries ?? []
            setRows(list)
            if (!list.length) setRowsError(true)
          })
          .catch(() => {
            if (alive) setRowsError(true)
          })
        return () => {
          alive = false
        }
      }, [ids.created.join(','), ids.updated.join(','), ids.cited.join(','), rowsTry])
      if (!ids.created.length && !ids.updated.length && !ids.cited.length) return null
      const all = rows ?? []
      const created = all.filter((r) => ids.created.includes(r.entry.id))
      const updated = all.filter((r) => ids.updated.includes(r.entry.id))
      const citedCount = ids.cited.length
      return h(
        'div',
        { style: { marginTop: 8, border: hair, borderRadius: 10, padding: '8px 10px', display: 'flex', flexDirection: 'column', gap: 6 } },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
          h('span', { style: { fontWeight: 600 } }, '本轮知识'),
          ids.created.length ? h('span', { style: muted }, `新增 ${ids.created.length} 条`) : null,
          ids.updated.length ? h('span', { style: muted }, `更新 ${ids.updated.length} 条`) : null,
          citedCount
            ? h(
                'span',
                { style: { position: 'relative', display: 'inline-flex' } },
                h('button', {
                  style: { ...btn, borderRadius: 999, padding: '1px 8px', fontSize: 12 },
                  onClick: (event) => {
                    const rect = event.currentTarget.getBoundingClientRect()
                    setDir(window.innerHeight - rect.bottom < 280 ? 'above' : 'below')
                    setOpen(true)
                  },
                }, `引用 ${citedCount} 条`),
                h(
                  Popover,
                  { open, onClose: () => setOpen(false), title: `本轮引用 ${citedCount} 条`, placement: dir },
                  ...all
                    .filter((r) => ids.cited.includes(r.entry.id))
                    .map((r) =>
                      h(
                        'div',
                        { key: r.entry.id, className: 'kb-pop-item', style: { cursor: 'pointer', padding: '5px 6px', borderRadius: 6, display: 'flex', gap: 6, alignItems: 'center' }, onClick: () => { setOpen(false); openKnowledgePage('entries', r.entry.id, !!r.entry.deleted) } },
                        h('span', { style: { flex: '0 0 auto', opacity: 0.6 } }, '·'),
                        h('span', { style: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, r.entry.title),
                      ),
                    ),
                ),
              )
            : null,
        ),
        rowsError && (ids.created.length || ids.updated.length)
          ? h(
              'div',
              { style: { ...muted, display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
              '条目内容没取到（可能有库读不出来）',
              h('button', { style: btn, onClick: () => setRowsTry((n) => n + 1) }, '重试'),
            )
          : null,
        ...[...created, ...updated].map(({ entry, library }) => {
          const snap = ids.states?.[entry.id] || entry.sensitivity
          const kind = ids.updated.includes(entry.id)
            ? { label: '更新', bg: '#2f6fd0' }
            : snap === 'sensitive'
              ? { label: '敏感', bg: '#c0392b' }
              : snap === 'uncertain'
                ? { label: '疑似', bg: '#d9a52f' }
                : { label: '新增', bg: '#2e9a6a' }
          return h(
            'div',
            { key: entry.id, onClick: () => openKnowledgePage('entries', entry.id, !!entry.deleted), style: { cursor: 'pointer', borderRadius: 6, padding: '4px 8px', background: 'transparent', display: 'flex', alignItems: 'center', gap: 8, overflow: 'hidden' }, title: `${entry.title}（${library}）` },
            h('span', { style: { flex: '0 0 auto', background: kind.bg, color: '#fff', borderRadius: 999, padding: '0 8px', fontSize: 11, fontWeight: 600, lineHeight: '18px' } }, kind.label),
            h('span', { style: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, entry.title),
          )
        }),
      )
    }

    // ---------------------------------------------------------------- knowledge chip
    function KnowledgeChip(props) {
      const [data, setData] = useState(null)
      const [open, setOpen] = useState(false)
      useEffect(() => {
        let alive = true
        const sid = props?.sessionId || props?.session?.id || ''
        const load = () =>
          fetch(`${API}/session-knowledge?sessionId=${encodeURIComponent(sid)}`)
            .then((r) => (r.ok ? r.json() : null))
            .then((value) => {
              if (alive) setData(value)
            })
            .catch(() => {})
        load()
        const timer = setInterval(load, 5000)
        const onVisible = () => {
          if (document.visibilityState === 'visible') load()
        }
        window.addEventListener('focus', onVisible)
        document.addEventListener('visibilitychange', onVisible)
        return () => {
          alive = false
          clearInterval(timer)
          window.removeEventListener('focus', onVisible)
          document.removeEventListener('visibilitychange', onVisible)
        }
      }, [])
      const groups = data?.groups ?? []
      const total = groups.reduce((sum, g) => sum + g.items.length, 0)
      if (!total) return null
      return h(
        'span',
        { style: { display: 'inline-flex', alignItems: 'center', position: 'relative' } },
        h(
          'button',
          {
            style: {
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              border: hair,
              borderRadius: 999,
              background: 'transparent',
              color: 'inherit',
              font: 'inherit',
              fontSize: 12,
              padding: '3px 10px',
              cursor: 'pointer',
              marginRight: 6,
            },
            title: '本会话涉及的知识',
            onClick: () => setOpen(true),
          },
          h('span', null, `知识 ${total} 条`),
        ),
        h(
          Popover,
          { open, onClose: () => setOpen(false), placement: 'above', title: `本会话知识 ${total} 条` },
          ...groups.flatMap((group) =>
            group.items.map((item) =>
              h(
                'div',
                {
                  key: `${group.library}:${item.id}`,
                  className: 'kb-pop-item',
                style: { cursor: 'pointer', padding: '5px 6px', borderRadius: 6, display: 'flex', gap: 6, alignItems: 'center' },
                  onClick: () => {
                    setOpen(false)
                    openKnowledgePage('entries', item.id, !!item.deleted)
                  },
                },
                h('span', { style: { flex: '0 0 auto', opacity: 0.6 } }, '·'),
                h('span', { style: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, item.title),
              ),
            ),
          ),
        ),
      )
    }

    // ---------------------------------------------------------------- shell
    function cmpVersion(a, b) {
      const pa = String(a || '').replace(/^v/, '').split('.').map((n) => Number(n) || 0)
      const pb = String(b || '').replace(/^v/, '').split('.').map((n) => Number(n) || 0)
      for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
        const d = (pa[i] || 0) - (pb[i] || 0)
        if (d !== 0) return d > 0 ? 1 : -1
      }
      return 0
    }

    function KnowledgePage(props) {
      const measured = useResponsive()
      const ref = measured.ref
      // The right sidebar is always cramped, whatever the window width says.
      const isMobile = props?.forceMobile ? true : measured.isMobile
      const isTablet = props?.forceMobile ? false : measured.isTablet
      const w = measured.w
      const [active, setActive] = useState(pendingSection || 'entries')
      // Responsive styles
      const rShell = isMobile
        ? { display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0, fontSize: 13, lineHeight: 1.5 }
        : { display: 'flex', height: '100%', minHeight: 0, fontSize: 13, lineHeight: 1.5 }
      const rNav = isMobile
        ? {
            display: 'flex',
            flexDirection: 'row',
            gap: 4,
            overflowX: 'auto',
            overflowY: 'hidden',
            padding: '8px 10px',
            borderBottom: hair,
            background: 'Canvas',
            boxSizing: 'border-box',
          }
        : {
            width: 208,
            flex: '0 0 208px',
            borderRight: hair,
            padding: '18px 10px',
            display: 'flex',
            flexDirection: 'column',
            gap: 14,
            overflow: 'auto',
            boxSizing: 'border-box',
          }
      const rContent = isMobile
        ? { flex: 1, minWidth: 0, padding: '0 10px', overflowY: 'auto', overflowX: 'hidden', boxSizing: 'border-box', background: 'Canvas' }
        : { flex: 1, minWidth: 0, padding: '0 24px', overflowY: 'auto', overflowX: 'hidden', boxSizing: 'border-box', background: 'Canvas' }
      const rBody = { paddingTop: isMobile ? 12 : 20, paddingBottom: isMobile ? 12 : 20, boxSizing: 'border-box' }
      const [update, setUpdate] = useState(cachedUpdate)
      const [updateOpen, setUpdateOpen] = useState(false)
      const [updateBusy, setUpdateBusy] = useState(false)
      const [updateMsg, setUpdateMsg] = useState('')
      const [pendingUpdate, setPendingUpdate] = useState(readPendingUpdate)
      // Once the running server reports the version that was written to disk,
      // the restart already happened: the reminder has done its job.
      useEffect(() => {
        if (!pendingUpdate || !update?.current) return undefined
        if (cmpVersion(update.current, pendingUpdate.version) >= 0) {
          writePendingUpdate(null)
          setPendingUpdate(null)
        }
        return undefined
      }, [pendingUpdate?.version, update?.current])
      const updateReady = pendingUpdate !== null
      useEffect(() => {
        const onUpdate = (event) => setUpdate(event.detail)
        window.addEventListener('kb-update', onUpdate)
        if (cachedUpdate) setUpdate(cachedUpdate)
        return () => window.removeEventListener('kb-update', onUpdate)
      }, [])
      const checkUpdate = () => checkUpdateGlobal(true)
      const [detail, setDetail] = useState(null)
      const [flashId, setFlashId] = useState(pendingFlashId || '')
      useEffect(() => {
        pendingSection = ''
        pendingFlashId = ''
        const onSection = (event) => {
          const section = event?.detail?.section
          if (!section) return
          setDetail(null)
          setActive(section)
          setFlashId(event?.detail?.flashId || '')
        }
        window.addEventListener('dsh-kb-section', onSection)
        return () => window.removeEventListener('dsh-kb-section', onSection)
      }, [])
      const open = (d) => setDetail(d)
      const back = () => {
        const id = detail?.id
        setDetail(null)
        if (id) setFlashId(id)
      }

      let body
      if (detail?.type === 'entry') body = h(EntryDetail, { library: detail.library, id: detail.id, onBack: back })
      else if (detail?.type === 'connect') body = h(ConnectPage, { onBack: () => setDetail(null), initial: detail.connection })
      else if (active === 'entries') body = h(EntriesPage, { onOpen: open, flashId, clearFlash: () => setFlashId(''), isMobile })
      else if (active === 'added') body = h(AddedPage, { onOpen: open, isMobile })
      else if (active === 'uncertain') body = h(UncertainPage, { onOpen: open, onJump: (section) => { setDetail(null); setActive(section) }, isMobile })
      else if (active === 'libs') body = h(LocalLibsPage)
      else if (active === 'cloud') body = h(CloudLibsPage, { onConnect: () => setDetail({ type: 'connect' }), onEdit: (conn) => setDetail({ type: 'connect', connection: conn }) })
      else if (active === 'sync') body = h(SyncPage)
      else if (active === 'trash') body = h(TrashPage, { flashId, clearFlash: () => setFlashId('') })
      else if (active === 'settings') body = h(SettingsPage)
      else if (active === 'guide') body = h(GuidePage)
      else body = h(StatsPage)

      return h(
        'div',
        { style: rShell, ref },
        h(
          'div',
          { style: rNav },
          isMobile ? h(
                'div',
                { style: { display: 'flex', gap: 4, overflowX: 'auto', overflowY: 'hidden', paddingBottom: 2 } },
                [
                  ...NAV.flatMap((g) => g.items).map((item) =>
                    h(
                      'button',
                      {
                        key: item.key,
                        style: {
                          padding: '4px 10px',
                          borderRadius: 6,
                          border: 'none',
                          background: active === item.key && !detail ? strong : 'transparent',
                          color: 'inherit',
                          cursor: 'pointer',
                          fontSize: 12,
                          whiteSpace: 'nowrap',
                        },
                        onClick: () => { setDetail(null); setActive(item.key) },
                        title: item.hint,
                      },
                      item.label,
                    ),
                  ),
                ],
              ) : h(
                'div',
                {
                  style: { fontSize: 15, fontWeight: 600, padding: '0 8px 4px', display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' },
                  title: update?.hasNew ? `发现新版本 ${update.latest}，点击查看` : '点击检查更新',
                  onClick: async () => {
                    const fresh = await checkUpdateGlobal(true)
                    if (fresh) setUpdate(fresh)
                    if (fresh?.hasNew) setUpdateOpen(true)
                  },
                },
                [
                  h('span', null, `知识管理 v${update?.current || KB_VERSION}`),
                  update?.hasNew
                    ? h(
                        'span',
                        {
                          className: 'kb-update-badge',
                          style: { background: '#c0392b', color: '#fff', borderRadius: 6, padding: '0 7px', fontSize: 11, fontWeight: 600, lineHeight: '18px', display: 'inline-block' },
                        },
                        '更新',
                      )
                    : null,
                ],
              ),
          !isMobile ? [
            ...NAV.map((group) =>
              h(
                'div',
                { key: group.group, style: { display: 'flex', flexDirection: 'column', gap: 2 } },
                h('div', { style: { ...muted, padding: '0 8px' } }, group.group),
                [
                  ...group.items.map((item) =>
                    h(
                      'button',
                      {
                        key: item.key,
                        style: navItem(active === item.key && !detail),
                        onClick: () => {
                          setDetail(null)
                          setActive(item.key)
                        },
                        title: item.hint,
                      },
                      h('span', null, item.label),
                      h('span', { style: muted }, item.hint),
                    ),
                  ),
                ],
              ),
            ),
          ] : null,
        ),
        h(
          'div',
          { style: rContent },
          h(
            'div',
            { style: rBody },
            updateReady
              ? h(
                  'div',
                  { style: { margin: '0 0 12px', padding: '10px 12px', borderRadius: 8, background: '#c0392b', color: '#fff', fontWeight: 600, display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap' } },
                  h(
                    'span',
                    null,
                    `v${pendingUpdate?.version || update?.latest || ''} 已下载到本机，重启 DSH 后生效`,
                  ),
                  h('button', { style: { ...btn, background: '#fff', color: '#c0392b' }, onClick: () => { writePendingUpdate(null); setPendingUpdate(null) } }, '知道了'),
                )
              : null,
            body,
          ),
        ),
        updateOpen
          ? h(
              'div',
              { style: { position: 'fixed', inset: 0, background: 'rgba(0,0,0,.35)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 10000 } },
              h(
                'div',
                { style: { background: 'Canvas', color: 'CanvasText', borderRadius: 12, padding: '16px 18px', width: 560, maxWidth: '92vw', maxHeight: '80vh', overflow: 'auto', border: hair, boxShadow: '0 12px 40px rgba(0,0,0,.3)', display: 'flex', flexDirection: 'column', gap: 10 } },
                h('div', { style: { fontWeight: 600, fontSize: 15 } }, `发现新版本 ${update?.latest || ''}`),
                h('div', { style: { fontSize: 12, opacity: 0.7 } }, `当前版本 v${update?.current || KB_VERSION}${update?.site ? ` · 来源 ${{ gitee: 'Gitee', github: 'GitHub' }[update.site] || update.site}` : ''}`),
                update?.body ? h(MarkdownView, { text: update.body }) : h('div', { style: muted }, '该版本没有填写更新说明。'),
                updateMsg ? h('div', { style: { ...muted, color: updateMsg.startsWith('更新失败') ? '#c0392b' : '#2e9a6a' } }, updateMsg) : null,
                h(
                  'div',
                  { style: { display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 4 } },
                  h('a', { href: update?.url || '#', target: '_blank', rel: 'noreferrer', style: { ...btn, textDecoration: 'none', color: 'inherit' } }, '打开发布页'),
                  h('button', {
                    style: btnPrimary,
                    onClick: async () => {
                      setUpdateBusy(true)
                      try {
                        const res = await api('self-update')
                        if (!res?.ok) {
                          setUpdateMsg(`更新失败：${res?.error || '未知错误'}`)
                        } else if (res?.reloaded) {
                          // The host swapped the modules in place: the new build is
                          // running already, so say that instead of asking for a
                          // restart nobody needs.
                          const version = String(res?.version || update?.latest || '')
                          writePendingUpdate(null)
                          setPendingUpdate(null)
                          const fresh = await checkUpdateGlobal(true)
                          if (fresh) setUpdate(fresh)
                          setUpdateMsg(`已更新到 v${version}，已生效，无需重启`)
                        } else {
                          // Hot swap unavailable: the files are on disk, the old
                          // module keeps running. Re-read the version from disk so
                          // the panel stops showing the old one, and keep the
                          // reminder visible after a reload of the page.
                          const version = String(res?.version || update?.latest || '')
                          const fresh = await checkUpdateGlobal(true)
                          if (fresh) setUpdate(fresh)
                          writePendingUpdate({ version, at: Date.now() })
                          setPendingUpdate({ version, at: Date.now() })
                          setUpdateMsg(`已下载到本机，DSH 不支持热替换，重启后生效`)
                        }
                      } catch (e) {
                        setUpdateMsg(`更新失败：${e?.message || e}`)
                      } finally {
                        setUpdateBusy(false)
                      }
                    },
                    disabled: updateBusy,
                  }, updateBusy ? '更新中…' : '立即更新'),
                  h('button', { style: btn, onClick: () => setUpdateOpen(false) }, '关闭'),
                ),
              ),
            )
          : null,
      )
    }

    function SidebarIcon(props) {
      const size = typeof props?.size === 'number' && props.size > 0 ? props.size : 16
      return h(
        'svg',
        { width: size, height: size, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true, style: { display: 'block' } },
        h('path', {
          d: 'M3.2 3.1c0-.6 1.1-1.1 2.4-1.1s2.4.5 2.4 1.1v9.1c0 .6-1.1 1.1-2.4 1.1s-2.4-.5-2.4-1.1z',
          stroke: 'currentColor',
          strokeWidth: 1.2,
          strokeLinejoin: 'round',
        }),
        h('circle', { cx: 10.9, cy: 9.7, r: 2.6, stroke: 'currentColor', strokeWidth: 1.2 }),
        h('path', { d: 'M13.1 11.9l2.2 2.2', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round' }),
      )
    }

    const FLASH_CSS = `@keyframes kb-flash { 0%,100% { background: transparent } 50% { background: rgba(244,185,66,.45) } } .kb-flash { animation: kb-flash .5s ease-in-out 4 } @keyframes kb-update-badge { 0%,100% { transform: scale(1) rotate(0deg) } 25% { transform: scale(1.06) rotate(-2deg) } 75% { transform: scale(1.06) rotate(2deg) } } .kb-update-badge { animation: kb-update-badge 1.1s ease-in-out infinite; transform-origin: center } .kb-pop-item:hover { box-shadow: 0 2px 10px rgba(0,0,0,.22); background: color-mix(in srgb, currentColor 7%, transparent) }`
    function ensureFlashStyle() {
      if (typeof document === 'undefined') return
      if (document.getElementById('kb-flash-style')) return
      const style = document.createElement('style')
      style.id = 'kb-flash-style'
      style.textContent = FLASH_CSS
      document.head.appendChild(style)
    }

    return {
      inject: ['slots', 'sidebarRightTabs', 'sidebarRight'],
      apply(ctx) {
        ensureFlashStyle()
        try {
          startUpdateWatcher()
        } catch {
          /* ignore */
        }
        try {
          ctx.slots.inject('sidebar.panellist', () =>
            ctx.slots.register({ name: 'sidebar.panellist', id: PANEL_ID, order: 10, label: () => '知识管理' }, SidebarIcon),
          )
        } catch (error) {
          console.error('[dsh-knowledge-manager] sidebar row failed:', error)
        }
        try {
          ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL_ID }, KnowledgePage))
        } catch (error) {
          console.error('[dsh-knowledge-manager] main page failed:', error)
        }
        try {
          ctx.effect(() =>
            ctx.sidebarRightTabs.register({
              id: PANEL_ID,
              kind: 'knowledge',
              patterns: [],
              title: () => '知识管理',
            }),
          )
          ctx.slots.inject('sidebar.right.pane.tab', () =>
            ctx.slots.register(
              { name: 'sidebar.right.pane.tab', key: PANEL_ID },
              (props) => h(KnowledgePage, { ...props, forceMobile: true }),
            ),
          )
        } catch (error) {
          console.error('[dsh-knowledge-manager] right tab failed:', error)
        }
        window.__KB_OPEN_TAB__ = () => {
          try {
            ctx.sidebarRight.openTab('knowledge')
          } catch {
            /* right tab may be unavailable */
          }
        }
        const openKnowledge = (section = 'entries', flashId = '') => openKnowledgePage(section, flashId)
        try {
          const InTurn = (props) => h(KnowledgeTailInTurn, { ...props, openKnowledge })
          ctx.slots.inject('conversation.chat.turnTail', () =>
            ctx.slots.register(
              { name: 'conversation.chat.turnTail', id: 'kb-knowledge-in-turn', order: 400 },
              InTurn,
            ),
          )
        } catch (error) {
          console.error('[dsh-knowledge-manager] in-turn tail failed:', error)
        }
        try {
          const Tail = (props) => h(KnowledgeTail, { ...props, openKnowledge })
          ctx.slots.inject('conversation.chat.assistant-actions', () =>
            ctx.slots.register(
              { name: 'conversation.chat.assistant-actions', id: 'kb-knowledge-tail', order: 500 },
              Tail,
            ),
          )
        } catch (error) {
          console.error('[dsh-knowledge-manager] knowledge tail failed:', error)
        }
        try {
          const Chip = (props) => h(KnowledgeChip, { ...props, openKnowledge })
          ctx.slots.inject('conversation.composer.dock', () =>
            ctx.slots.register(
              { name: 'conversation.composer.dock', id: 'kb-knowledge-chip', order: 60 },
              Chip,
            ),
          )
        } catch (error) {
          console.error('[dsh-knowledge-manager] knowledge chip failed:', error)
        }
      }
    }
  },
})
