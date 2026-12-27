/**
 * dsh-xike-reflex-memory —— 浏览器半端（设置页里独立的一页「反射式记忆」）
 * ============================================================================
 * 自注册约定（照 dsh-xike-mood）：
 *     window.__ModuleLoader__.load({ id: '<包名>', factory: (require) => ({ inject, apply }) })
 *
 * 纯 JS，无 JSX、无打包、无外部资源；只用 require('react') 的 createElement。
 * 数据来自同源路由 /dsh-xike-reflex-memory/config（GET 读 / POST 保存）。
 * 保存后宿主原地更新 live cfg，下一次 pre-step / request 立即用新值，不用刷新或重启。
 * ============================================================================
 */
window.__ModuleLoader__.load({
  id: 'dsh-xike-reflex-memory',
  factory: (require) => {
    const React = require('react')
    const h = React.createElement
    const API = '/dsh-xike-reflex-memory/config'
    const BACKEND_API = '/dsh-xike-reflex-memory/backends'

    const REASONS = {
      hit: '命中，已注入旧对话',
      'no-hit': '没命中（或预算装不下），不注入',
      weak: '弱结果，已按设置过滤',
      timeout: '网关超时，这轮不想起',
      error: '出错，这轮不想起',
      short: '话太短，没去查',
      disabled: '总开关关着，什么都没做',
    }

    const CSS = `
[data-rm-wrap]{display:flex;flex-direction:column;gap:14px;padding:4px 2px 24px;color-scheme:light dark;max-width:720px;}
[data-rm-card]{display:flex;flex-direction:column;gap:8px;padding:12px 14px;border-radius:12px;background:rgba(127,127,127,.08);}
[data-rm-h]{font-size:13px;font-weight:600;opacity:.88;}
[data-rm-note]{font-size:12px;opacity:.66;line-height:1.55;}
[data-rm-grid]{display:grid;grid-template-columns:repeat(auto-fill,minmax(210px,1fr));gap:4px 14px;}
[data-rm-kv]{display:flex;gap:8px;font-size:12px;line-height:1.6;}
[data-rm-k]{opacity:.6;flex:0 0 auto;}
[data-rm-v]{opacity:.9;min-width:0;word-break:break-word;}
[data-rm-field]{display:flex;flex-direction:column;gap:4px;padding:8px 0;border-top:1px solid rgba(127,127,127,.16);}
[data-rm-field]:first-child{border-top:none;}
[data-rm-label]{font-size:13px;font-weight:500;}
[data-rm-wrap] input[type="number"]{width:120px;padding:5px 8px;border-radius:7px;border:1px solid rgba(127,127,127,.35);background:transparent;color:inherit;font-size:13px;}
[data-rm-wrap] input[type="text"],[data-rm-wrap] input[type="password"],[data-rm-wrap] select{width:100%;max-width:440px;padding:5px 8px;border-radius:7px;border:1px solid rgba(127,127,127,.35);background:transparent;color:inherit;font-size:13px;}
[data-rm-wrap] select option{color:#111;background:#fff;}
[data-rm-wrap] input[type="checkbox"]{width:16px;height:16px;margin:2px 0;accent-color:rgba(110,110,110,.9);}
[data-rm-sub]{font-size:12px;font-weight:600;opacity:.8;margin-top:6px;}
[data-rm-wrap] input:focus-visible,[data-rm-wrap] button:focus-visible{outline:2px solid rgba(120,140,200,.75);outline-offset:2px;}
[data-rm-warn]{font-size:12px;line-height:1.55;color:#b36b00;background:rgba(220,150,40,.12);border-radius:8px;padding:7px 9px;}
[data-rm-advbtn]{align-self:flex-start;padding:5px 10px;border-radius:7px;border:1px solid rgba(127,127,127,.35);background:transparent;color:inherit;font-size:13px;cursor:pointer;}
[data-rm-advbtn]:hover{background:rgba(127,127,127,.12);}
[data-rm-actions]{display:flex;align-items:center;gap:12px;flex-wrap:wrap;padding-top:4px;}
[data-rm-save]{padding:7px 18px;border-radius:8px;border:1px solid rgba(127,127,127,.45);background:rgba(127,127,127,.14);color:inherit;font-size:13px;font-weight:600;cursor:pointer;}
[data-rm-save]:hover{background:rgba(127,127,127,.22);}
[data-rm-save][disabled]{opacity:.5;cursor:default;}
[data-rm-msg]{font-size:12px;line-height:1.5;min-height:16px;}
[data-rm-msg][data-rm-err]{color:#d64545;}
[data-rm-msg][data-rm-ok]{opacity:.82;}
[data-rm-retry]{padding:5px 12px;border-radius:7px;border:1px solid rgba(127,127,127,.35);background:transparent;color:inherit;font-size:13px;cursor:pointer;}
`

    function fmtTime(value) {
      if (!value) return '—'
      const d = new Date(value)
      if (Number.isNaN(d.getTime())) return String(value)
      const pad = (n) => (n < 10 ? '0' + n : String(n))
      return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate())
        + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds())
    }

    function StatusView(props) {
      const status = props.status
      if (!status) {
        return h('div', { 'data-rm-card': '', 'data-rm-status': '', 'data-rm-empty': '' },
          h('div', { 'data-rm-h': '' }, '最近一次召回'),
          h('div', { 'data-rm-note': '' }, '还没有召回记录'))
      }
      const rows = [
        ['时间', fmtTime(status.at)],
        ['轮次', 'turn ' + status.turn + ' · step ' + status.step],
        ['耗时', String(status.ms) + ' ms'],
        ['命中', String(status.kept == null ? 0 : status.kept) + ' 段（网关返回 ' + String(status.results == null ? 0 : status.results) + ' 条）'],
        ['用掉字数', String(status.usedChars == null ? 0 : status.usedChars) + ' 字'],
        ['退旧', '成功 ' + String(status.retired == null ? 0 : status.retired)
          + ' / 待退 ' + String(status.retirePending == null ? 0 : status.retirePending)
          + ' / 失败 ' + String(status.retireFailed == null ? 0 : status.retireFailed)],
        ['上次原因', REASONS[status.reason] || String(status.reason || '—')],
      ]
      return h('div', { 'data-rm-card': '', 'data-rm-status': '' },
        h('div', { 'data-rm-h': '' }, '最近一次召回'),
        h('div', { 'data-rm-grid': '' },
          rows.map(function (row) {
            return h('div', { key: row[0], 'data-rm-kv': '' },
              h('span', { 'data-rm-k': '' }, row[0]),
              h('span', { 'data-rm-v': '' }, row[1]))
          })))
    }

    function Panel() {
      const [cfg, setCfg] = React.useState(null)
      const [draft, setDraft] = React.useState(null)
      const [status, setStatus] = React.useState(null)
      const [loading, setLoading] = React.useState(true)
      const [loadError, setLoadError] = React.useState('')
      const [saving, setSaving] = React.useState(false)
      const [msg, setMsg] = React.useState('')
      const [msgKind, setMsgKind] = React.useState('ok')
      const [advanced, setAdvanced] = React.useState(false)
      const [backend, setBackend] = React.useState(null)
      const [backendDraft, setBackendDraft] = React.useState(null)
      const [backendError, setBackendError] = React.useState('')
      const [backendMsg, setBackendMsg] = React.useState('')
      const [backendMsgKind, setBackendMsgKind] = React.useState('ok')
      const [backendSaving, setBackendSaving] = React.useState(false)

      const load = React.useCallback(async function () {
        setLoading(true)
        setLoadError('')
        try {
          const res = await fetch(API, { headers: { accept: 'application/json' } })
          let data = null
          try { data = await res.json() } catch (e) { data = null }
          if (!res.ok || !data || data.ok !== true) {
            throw new Error((data && data.error) || ('HTTP ' + res.status))
          }
          setCfg(data.config)
          setDraft(data.config)
          setStatus(data.status || null)
        } catch (e) {
          setLoadError('读取设置失败：' + ((e && e.message) || '未知错误'))
        } finally {
          setLoading(false)
        }
        // 后端配置独立加载：旧网关没有 /config 时只影响这一块，不影响上面的插件设置。
        setBackendError('')
        try {
          const bres = await fetch(BACKEND_API, { headers: { accept: 'application/json' } })
          let bdata = null
          try { bdata = await bres.json() } catch (e) { bdata = null }
          if (!bres.ok || !bdata || bdata.ok !== true) throw new Error((bdata && bdata.error) || ('HTTP ' + bres.status))
          setBackend(bdata.config)
          setBackendDraft(JSON.parse(JSON.stringify(bdata.config)))
        } catch (e) {
          setBackend(null)
          setBackendDraft(null)
          setBackendError('读取网关后端配置失败：' + ((e && e.message) || '未知错误'))
        }
      }, [])

      React.useEffect(function () { load() }, [load])

      const setField = function (key, value) {
        setDraft(function (d) {
          const next = Object.assign({}, d || {})
          next[key] = value
          return next
        })
        setMsg('')
      }

      const dirty = !!(cfg && draft && Object.keys(draft).some(function (k) { return draft[k] !== cfg[k] }))

      const save = async function () {
        if (!draft || saving) return
        const numeric = ['topN', 'maxChars', 'timeoutMs', 'minQueryChars']
        for (let i = 0; i < numeric.length; i++) {
          const k = numeric[i]
          if (typeof draft[k] !== 'number' || !Number.isFinite(draft[k])) {
            setMsgKind('err')
            setMsg('保存失败：请填写有效数字（' + k + '）')
            return
          }
        }
        if (draft.storageLocation === 'remote') {
          const u = String(draft.remoteUrl || '').trim()
          if (!u) { setMsgKind('err'); setMsg('保存失败：远程模式要填远程记忆网关地址'); return }
          if (!/^https?:\/\//i.test(u)) { setMsgKind('err'); setMsg('保存失败：远程记忆网关地址要以 http 或 https 开头'); return }
        }
        const patch = {}
        Object.keys(draft).forEach(function (k) {
          if (!cfg || draft[k] !== cfg[k]) patch[k] = draft[k]
        })
        if (Object.keys(patch).length === 0) {
          setMsgKind('ok')
          setMsg('没有改动')
          return
        }
        setSaving(true)
        setMsg('')
        try {
          const res = await fetch(API, {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify(patch),
          })
          let data = null
          try { data = await res.json() } catch (e) { data = null }
          if (!res.ok || !data || data.ok !== true) {
            throw new Error((data && data.error) || ('HTTP ' + res.status))
          }
          setCfg(data.config)
          setDraft(data.config)
          setMsgKind('ok')
          setMsg('已保存，立即生效')
        } catch (e) {
          setMsgKind('err')
          setMsg('保存失败：' + ((e && e.message) || '未知错误'))
        } finally {
          setSaving(false)
        }
      }

      const setBackendField = function (section, field, value) {
        setBackendDraft(function (d) {
          if (!d) return d
          const next = Object.assign({}, d)
          next[section] = Object.assign({}, d[section] || {})
          next[section][field] = value
          return next
        })
        setBackendMsg('')
      }

      const backendDirty = !!(backend && backendDraft && JSON.stringify(backend) !== JSON.stringify(backendDraft))

      const saveBackend = async function () {
        if (!backendDraft || backendSaving) return
        const patch = {}
        Object.keys(backendDraft).forEach(function (section) {
          const d = backendDraft[section] || {}
          const b = (backend && backend[section]) || {}
          const p = {}
          Object.keys(d).forEach(function (field) {
            if (field === 'apiKeySet' || field === 'apiKeyFileSet') return
            if (field === 'apiKey') {
              if (typeof d.apiKey === 'string' && d.apiKey.trim() !== '') p.apiKey = d.apiKey.trim()
              return
            }
            if (field === 'clearApiKey') {
              if (d.clearApiKey === true) p.clearApiKey = true
              return
            }
            if (d[field] !== b[field]) p[field] = d[field]
          })
          if (Object.keys(p).length) patch[section] = p
        })
        if (Object.keys(patch).length === 0) {
          setBackendMsgKind('ok')
          setBackendMsg('没有改动')
          return
        }
        setBackendSaving(true)
        setBackendMsg('')
        try {
          const res = await fetch(BACKEND_API, {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify(patch),
          })
          let data = null
          try { data = await res.json() } catch (e) { data = null }
          if (!res.ok || !data || data.ok !== true) throw new Error((data && data.error) || ('HTTP ' + res.status))
          setBackend(data.config)
          setBackendDraft(JSON.parse(JSON.stringify(data.config)))
          setBackendMsgKind('ok')
          setBackendMsg('已保存，网关后端配置已热更新')
        } catch (e) {
          setBackendMsgKind('err')
          setBackendMsg('保存失败：' + ((e && e.message) || '未知错误'))
        } finally {
          setBackendSaving(false)
        }
      }

      function bText(section, field, label, hint, opts) {
        opts = opts || {}
        const id = 'rm-b-' + section + '-' + field
        const val = backendDraft && backendDraft[section] ? (backendDraft[section][field] == null ? '' : backendDraft[section][field]) : ''
        return h('div', { key: id, 'data-rm-field': '' },
          h('label', { htmlFor: id, 'data-rm-label': '' }, label),
          h('input', {
            id: id, type: opts.secret ? 'password' : 'text', value: val,
            placeholder: opts.placeholder || '', autoComplete: 'off',
            onChange: function (e) { setBackendField(section, field, e.target.value) },
          }),
          h('div', { id: id + '-hint', 'data-rm-note': '' }, hint))
      }

      function bNum(section, field, label, hint, min, max, step) {
        const id = 'rm-b-' + section + '-' + field
        const val = backendDraft && backendDraft[section] && typeof backendDraft[section][field] === 'number' ? backendDraft[section][field] : ''
        return h('div', { key: id, 'data-rm-field': '' },
          h('label', { htmlFor: id, 'data-rm-label': '' }, label),
          h('input', {
            id: id, type: 'number', min: min, max: max, step: step, value: val,
            onChange: function (e) { setBackendField(section, field, e.target.value === '' ? '' : Number(e.target.value)) },
          }),
          h('div', { id: id + '-hint', 'data-rm-note': '' }, hint))
      }

      function bSelect(section, field, label, hint, options) {
        const id = 'rm-b-' + section + '-' + field
        const val = backendDraft && backendDraft[section] ? backendDraft[section][field] : ''
        return h('div', { key: id, 'data-rm-field': '' },
          h('label', { htmlFor: id, 'data-rm-label': '' }, label),
          h('select', { id: id, value: val, onChange: function (e) { setBackendField(section, field, e.target.value) } },
            options.map(function (o) { return h('option', { key: o[0], value: o[0] }, o[1]) })),
          h('div', { id: id + '-hint', 'data-rm-note': '' }, hint))
      }

      function bKey(section, label, hint) {
        const id = 'rm-b-' + section + '-apiKey'
        const d = (backendDraft && backendDraft[section]) || {}
        const b = (backend && backend[section]) || {}
        const val = d.apiKey == null ? '' : d.apiKey
        const set = !!b.apiKeySet
        return h('div', { key: id, 'data-rm-field': '' },
          h('label', { htmlFor: id, 'data-rm-label': '' }, label + (set ? '（已设置，留空不改）' : '（未设置）')),
          h('input', {
            id: id, type: 'password', value: val, autoComplete: 'new-password',
            placeholder: set ? '已保存，输入新值可替换' : '输入 API key',
            onChange: function (e) { setBackendField(section, 'apiKey', e.target.value) },
          }),
          set ? h('label', { 'data-rm-note': '', style: { display: 'flex', alignItems: 'center', gap: '6px' } },
            h('input', {
              type: 'checkbox', checked: d.clearApiKey === true,
              onChange: function (e) { setBackendField(section, 'clearApiKey', !!e.target.checked) },
            }), '保存时清除已设置的 API key') : null,
          h('div', { id: id + '-hint', 'data-rm-note': '' }, hint))
      }

      function numRow(key, label, hint, min, max, step) {
        const id = 'rm-' + key
        const value = draft && typeof draft[key] === 'number' ? draft[key] : ''
        return h('div', { key: key, 'data-rm-field': '' },
          h('label', { htmlFor: id, 'data-rm-label': '' }, label),
          h('input', {
            id: id,
            type: 'number',
            min: min,
            max: max,
            step: step,
            value: value,
            'aria-describedby': id + '-hint',
            onChange: function (e) { setField(key, e.target.value === '' ? '' : Number(e.target.value)) },
          }),
          h('div', { id: id + '-hint', 'data-rm-note': '' }, hint))
      }

      function boolRow(key, label, hint) {
        const id = 'rm-' + key
        return h('div', { key: key, 'data-rm-field': '' },
          h('label', { htmlFor: id, 'data-rm-label': '' }, label),
          h('input', {
            id: id,
            type: 'checkbox',
            checked: !!(draft && draft[key]),
            'aria-describedby': id + '-hint',
            onChange: function (e) { setField(key, !!e.target.checked) },
          }),
          h('div', { id: id + '-hint', 'data-rm-note': '' }, hint))
      }

      function selectRow(key, label, hint, options) {
        const id = 'rm-' + key
        const value = draft && typeof draft[key] === 'string' ? draft[key] : ''
        return h('div', { key: key, 'data-rm-field': '' },
          h('label', { htmlFor: id, 'data-rm-label': '' }, label),
          h('select', { id: id, value: value, 'aria-describedby': id + '-hint', onChange: function (e) { setField(key, e.target.value) } },
            options.map(function (o) { return h('option', { key: o[0], value: o[0] }, o[1]) })),
          h('div', { id: id + '-hint', 'data-rm-note': '' }, hint))
      }

      function textRow(key, label, hint, placeholder) {
        const id = 'rm-' + key
        const value = draft && typeof draft[key] === 'string' ? draft[key] : ''
        return h('div', { key: key, 'data-rm-field': '' },
          h('label', { htmlFor: id, 'data-rm-label': '' }, label),
          h('input', {
            id: id, type: 'text', value: value, placeholder: placeholder || '', autoComplete: 'off',
            'aria-describedby': id + '-hint', onChange: function (e) { setField(key, e.target.value) },
          }),
          h('div', { id: id + '-hint', 'data-rm-note': '' }, hint))
      }

      if (loading && !draft) {
        return h('div', { 'data-rm-wrap': '' },
          h('div', { 'data-rm-card': '' }, h('div', { 'data-rm-note': '', role: 'status' }, '正在读取设置…')))
      }
      if (loadError) {
        return h('div', { 'data-rm-wrap': '' },
          h('div', { 'data-rm-card': '' },
            h('div', { 'data-rm-h': '' }, '反射式记忆'),
            h('div', { 'data-rm-msg': '', 'data-rm-err': '', role: 'alert' }, loadError),
            h('button', { type: 'button', 'data-rm-retry': '', onClick: function () { load() } }, '重试')))
      }
      if (!draft) {
        return h('div', { 'data-rm-wrap': '' },
          h('div', { 'data-rm-card': '' }, h('div', { 'data-rm-note': '' }, '没有读到配置。')))
      }

      const main = [
        numRow('topN', '召回条数 topN', '每句话最多带几段旧对话（1–60，默认 3）。', 1, 60, 1),
        numRow('maxChars', '召回字数上限', '注入的总字数上限（含说明头和标签），装不下整块丢，不截半句（200–16000，默认 1600）。', 200, 16000, 100),
        boolRow('retireEnabled', '遮蔽开关（新的真人输入一到，把上一条自动召回遮掉）',
          '开着：模型只看得到最新那条自动召回。关掉：旧召回留在上下文里直到压缩，可能越积越多（只靠文字语义取代）。'),
        draft.retireEnabled === false
          ? h('div', { key: 'retire-warn', 'data-rm-warn': '', role: 'note' }, '遮蔽已关：旧召回不会退场，会留在上下文里直到压缩，可能堆积并占用 token。')
          : null,
      ]

      const adv = [
        boolRow('enabled', '总开关', '关掉整个功能：不检索、不注入、不退旧（设置页仍可用）。'),
        numRow('timeoutMs', '超时预算（毫秒）', '网关超过这个时间没回，这轮就不想起；旧召回仍按约定退（500–10000，默认 2500）。', 500, 10000, 100),
        numRow('minQueryChars', '最小查询字数', '太短的「嗯」「好呀」不去查网关，旧召回仍会退（2–20，默认 4）。', 2, 20, 1),
        boolRow('dropWeak', '过滤弱结果', '网关标了 weak 或 matched 为 0 时当没命中，不注入（默认开）。'),
        boolRow('debug', '调试日志', '只影响日志详细度；不会记录 token、查询原文或召回正文（默认关）。'),
      ]

      const storageUI = h('div', { key: 'storage-card', 'data-rm-card': '' },
        h('div', { 'data-rm-h': '' }, 'SQLite 位置'),
        selectRow('storageLocation', 'SQLite 数据库放在哪儿',
          '本地＝记忆网关与它的 SQLite 主库都跑在这台机器上（开源单机默认）；远程＝网关和 SQLite 在另一台机器，插件经 HTTP 访问它（不会跨机打开 SQLite 文件）。',
          [['local', '本地（本机 SQLite）'], ['remote', '远程（另一台机器上的网关）']]),
        draft.storageLocation === 'remote'
          ? textRow('remoteUrl', '远程记忆网关地址',
            '填 /kb/search 的完整 URL（要带 http 或 https 前缀）。凭据仍读宿主配置的凭据文件（默认 ~/.dsh/memory-gateway/credential.json）。',
            'memory.example.com:18000/kb/search')
          : h('div', { 'data-rm-note': '' },
            '本地模式：网关地址来自宿主配置（默认本机 127.0.0.1:18000/kb/search）；SQLite 文件路径由网关端 XIKE_SQLITE_PATH 决定（缺省放在 kb 目录下的 memory.sqlite3）。'))

      const backendUI = backendError
        ? h('div', { key: 'backend-err', 'data-rm-card': '' },
          h('div', { 'data-rm-h': '' }, '后端配置（网关）'),
          h('div', { 'data-rm-msg': '', 'data-rm-err': '', role: 'alert' }, backendError),
          h('button', { type: 'button', 'data-rm-retry': '', onClick: function () { load() } }, '重试读取'))
        : backendDraft ? [
          h('div', { key: 'backend-intro', 'data-rm-card': '' },
            h('div', { 'data-rm-h': '' }, '后端配置（经网关热更新）'),
            h('div', { 'data-rm-note': '' }, '三项后端各自可选本地或云端：BM25 本地进程内 / 远端 BM25 服务；Embedding 本地服务 / OpenAI 兼容 API；精排本地 / 远端 rerank；大模型抽取可填任意 OpenAI 兼容端点。API key 只写不读，留空表示不改；保存后网关热重建客户端，不用重启。'),
            backend.gateway ? h('div', { 'data-rm-note': '' }, '网关配置接口：' + backend.gateway) : null),
          h('div', { key: 'b-bm25', 'data-rm-card': '' },
            h('div', { 'data-rm-h': '' }, 'BM25'),
            bSelect('bm25', 'mode', '模式', 'local = 网关进程内 BM25（纯本地）；http = 独立 BM25 HTTP 服务。', [['local', 'local（进程内）'], ['http', 'http（远端服务）']]),
            bText('bm25', 'url', '服务地址', 'http 模式填完整 URL（含协议）和端口，如 127.0.0.1:8020 前加 http；local 模式不用。', { placeholder: '127.0.0.1:8020' }),
            bNum('bm25', 'timeoutSec', '超时（秒）', '远端 BM25 请求超时，1–3600。', 1, 3600, 1),
            bKey('bm25', 'BM25 API key', '远端 BM25 服务若设置了 XIKE_BM25_API_KEY 就填同一个；本地无鉴权可留空。')),
          h('div', { key: 'b-embedding', 'data-rm-card': '' },
            h('div', { 'data-rm-h': '' }, 'Embedding'),
            bSelect('embedding', 'mode', '模式', 'local = 本机向量服务（如 services/t5_emb_server.py）；api = 任意 OpenAI 兼容 /embeddings 接口。', [['local', 'local（本机服务）'], ['api', 'api（OpenAI 兼容）']]),
            bText('embedding', 'url', '服务地址', 'local 默认 127.0.0.1:8010（前加 http）；api 填 base（含 /v1）或完整 /embeddings 地址。', { placeholder: '127.0.0.1:8010' }),
            bText('embedding', 'model', '模型名', 'api 模式必填（如 text-embedding-3-small）；local 可留空。', {}),
            bText('embedding', 'queryPrefix', '查询前缀 queryPrefix', '仅查询侧加的前缀（如 Qwen3 指令前缀）；本地/云端都可留空。', {}),
            bText('embedding', 'eosSuffix', '文本尾缀 eosSuffix', 'local 旧服务默认 <|endoftext|>；api 模式一般留空。', {}),
            bText('embedding', 'healthUrl', '健康检查 URL', '可选；不填时 local 用根地址 /health，api 视为已配置、调用失败自动降级。', {}),
            bNum('embedding', 'timeoutSec', '超时（秒）', '向量请求超时，1–3600。', 1, 3600, 1),
            bKey('embedding', 'Embedding API key', 'api 模式的密钥；本地无鉴权可留空。')),
          h('div', { key: 'b-reranker', 'data-rm-card': '' },
            h('div', { 'data-rm-h': '' }, '精排 Reranker'),
            bSelect('reranker', 'mode', '模式', 'local = 本机 llama.cpp 风格 /v1/rerank；api = 远端 rerank API。', [['local', 'local（本机服务）'], ['api', 'api（远端 rerank）']]),
            bText('reranker', 'url', '服务地址', 'local 默认 127.0.0.1:8004（前加 http）；api 填 base（含 /v1）或完整 /rerank 地址。', { placeholder: '127.0.0.1:8004' }),
            bText('reranker', 'model', '模型名', '可选；部分远端 rerank API 需要。', {}),
            bText('reranker', 'healthUrl', '健康检查 URL', '可选；不填时 local 用根地址 /health，api 视为已配置。', {}),
            bNum('reranker', 'timeoutSec', '超时（秒）', '精排请求超时，1–3600。', 1, 3600, 1),
            bKey('reranker', 'Reranker API key', '远端精排 API 的密钥；本地无鉴权可留空。')),
          h('div', { key: 'b-llm', 'data-rm-card': '' },
            h('div', { 'data-rm-h': '' }, '大模型事实抽取（离线脚本）'),
            bText('llm', 'url', 'API 地址', '任意 OpenAI 兼容 /chat/completions；本地 Ollama/llama.cpp 或云端均可，需带协议。', { placeholder: '127.0.0.1:11434/v1/chat/completions' }),
            bText('llm', 'model', '模型名', '抽取/判官使用的模型名。', {}),
            bText('llm', 'reasoningEffort', 'reasoning_effort', '可选，如 minimal / off；不填则不发送该字段。', {}),
            bNum('llm', 'maxTokens', 'max_tokens', '默认 700，64–131072。', 64, 131072, 1),
            bKey('llm', 'LLM API key', '云端 API 的密钥；本地无鉴权可留空。')),
          h('div', { key: 'backend-actions', 'data-rm-actions': '' },
            h('button', { type: 'button', 'data-rm-save': '', disabled: backendSaving, onClick: function () { saveBackend() } }, backendSaving ? '保存中…' : '保存后端配置'),
            backendDirty ? h('span', { 'data-rm-note': '' }, '有未保存的后端改动') : null,
            h('div', {
              'data-rm-msg': '',
              'data-rm-err': backendMsgKind === 'err' ? '' : undefined,
              'data-rm-ok': backendMsgKind === 'ok' ? '' : undefined,
              role: backendMsgKind === 'err' ? 'alert' : 'status',
              'aria-live': 'polite',
            }, backendMsg)),
        ] : null

      return h('div', { 'data-rm-wrap': '' },
        h(StatusView, { status: status }),
        h('div', { 'data-rm-card': '' },
          h('div', { 'data-rm-h': '' }, '基本设置'),
          main),
        storageUI,
        h('button', {
          type: 'button',
          'data-rm-advbtn': '',
          'aria-expanded': advanced ? 'true' : 'false',
          onClick: function () { setAdvanced(!advanced) },
        }, advanced ? '收起高级设置' : '展开高级设置'),
        advanced ? h('div', { 'data-rm-card': '' }, h('div', { 'data-rm-h': '' }, '高级'), adv) : null,
        h('div', { 'data-rm-actions': '' },
          h('button', { type: 'button', 'data-rm-save': '', disabled: saving, onClick: function () { save() } }, saving ? '保存中…' : '保存'),
          dirty ? h('span', { 'data-rm-note': '' }, '有未保存的改动') : null,
          h('div', {
            'data-rm-msg': '',
            'data-rm-err': msgKind === 'err' ? '' : undefined,
            'data-rm-ok': msgKind === 'ok' ? '' : undefined,
            role: msgKind === 'err' ? 'alert' : 'status',
            'aria-live': 'polite',
          }, msg)),
        backendUI)
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        const style = document.createElement('style')
        style.setAttribute('data-plugin-css', 'dsh-xike-reflex-memory')
        style.textContent = CSS
        document.head.appendChild(style)
        ctx.effect(() => () => style.remove(), 'dsh-xike-reflex-memory: 设置页样式')

        const slots = (typeof ctx.get === 'function' ? ctx.get('slots') : undefined) || ctx.slots
        if (!slots) return
        slots.inject('settings.section', () => slots.register(
          { name: 'settings.section', id: 'reflex-memory', order: 45, label: '反射式记忆' },
          () => h(Panel),
        ))
      },
    }
  },
})
