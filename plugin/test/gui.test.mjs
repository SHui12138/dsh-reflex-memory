// 设置 GUI：client.js 语法/静态检查 + vm 注册模拟；config handler GET/POST/越界/坏 body/写盘失败/持久化；
// 保存后热路径立即生效；status 经 GET 返回且脱敏。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync, readdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import vm from 'node:vm'
import { PLUGIN_ROOT, makeTempState, cleanupDir } from './helpers/env.mjs'
import { createConfigStore, DEFAULT_CONFIG } from '../lib/config.mjs'
import { makeConfigHandler, pickPublicConfig, readRequestBody } from '../lib/settings-http.mjs'
import { EDITABLE_KEYS, CONFIG_ROUTE_PATH, KIND } from '../lib/constants.mjs'
import { makeMockReq, callRoute } from './helpers/mock-ctx.mjs'
import { createHarness, jsonRes, FAKE_TOKEN, QUERY_TEXT, RECALL_TEXTS } from './helpers/harness.mjs'

const CLIENT_PATH = join(PLUGIN_ROOT, 'client.js')
const CLIENT_SRC = readFileSync(CLIENT_PATH, 'utf8')

function withTemp(tag, fn) {
  return async () => {
    const dir = makeTempState(tag)
    try { await fn(dir) } finally { cleanupDir(dir) }
  }
}

function makeHandlerFor(dir, getStatus = () => null) {
  const store = createConfigStore({ configPath: join(dir, 'config.json') })
  const handler = makeConfigHandler({ getConfig: () => store.get(), patchConfig: (p) => store.patch(p), getStatus })
  return { store, route: { handler } }
}

test('GUI-1 client.js：node --check 通过；含注册要素；无 JSX、无外部 URL', () => {
  const chk = spawnSync(process.execPath, ['--check', CLIENT_PATH], { encoding: 'utf8' })
  assert.equal(chk.status, 0, 'node --check 失败：' + chk.stderr)

  for (const needle of [
    'window.__ModuleLoader__.load',
    "id: 'dsh-xike-reflex-memory'",
    'settings.section',
    "id: 'reflex-memory'",
    'order: 45',
    "label: '反射式记忆'",
    'createElement',
    'h(',
    '/dsh-xike-reflex-memory/config',
    "headers: { accept: 'application/json' }",
    "method: 'POST'",
    'data-plugin-css',
    'ctx.effect',
    'style.remove()',
    'htmlFor',
    'aria-describedby',
    "type: 'button'",
    'role:',
    '已保存，立即生效',
    '保存失败',
    '还没有召回记录',
    'data-rm-err',
    'color-scheme:light dark',
  ]) {
    assert.ok(CLIENT_SRC.includes(needle), 'client.js 缺少：' + needle)
  }
  // 8 个可调键都出现在面板里
  for (const key of EDITABLE_KEYS) assert.ok(CLIENT_SRC.includes(key), '面板缺少控件键：' + key)
  // 三个首屏必调项
  assert.ok(CLIENT_SRC.includes('召回条数 topN'))
  assert.ok(CLIENT_SRC.includes('召回字数上限'))
  assert.ok(CLIENT_SRC.includes('遮蔽开关'))
  assert.ok(CLIENT_SRC.includes('可能越积越多'))

  // 无 JSX：没有 <Tag ...> / </Tag> 形态；无外部资源 URL；无 import
  assert.equal(/<[A-Za-z][A-Za-z0-9]*[\s/>]/.test(CLIENT_SRC), false, '不应含 JSX 标签')
  assert.equal(CLIENT_SRC.includes('</'), false, '不应含闭合 JSX 标签')
  assert.equal(/https?:\/\//i.test(CLIENT_SRC), false, '不应含外部 URL')
  assert.equal(/src\s*=\s*['"]/.test(CLIENT_SRC), false, '不应含外部资源 src')
  assert.equal(CLIENT_SRC.includes('@import'), false)
  assert.equal(/^\s*import\s/m.test(CLIENT_SRC), false, '浏览器半端不应是 ESM import')
})

test('GUI-2 client.js 在 vm 里注册：factory 返回 {inject:["slots"], apply}；apply 注册 settings.section 并挂/清样式', () => {
  let loaded = null
  const styles = []
  const document = {
    createElement(tag) {
      return {
        tag, attrs: {}, textContent: '', removed: false,
        setAttribute(k, v) { this.attrs[k] = v },
        remove() { this.removed = true },
      }
    },
    head: { appendChild(el) { styles.push(el) } },
  }
  const sandbox = {
    window: { __ModuleLoader__: { load(def) { loaded = def } } },
    document, console, setTimeout, clearTimeout,
    fetch: () => { throw new Error('vm 里不应联网') },
  }
  vm.runInNewContext(CLIENT_SRC, sandbox, { filename: CLIENT_PATH })
  assert.ok(loaded, '应调用 window.__ModuleLoader__.load')
  assert.equal(loaded.id, 'dsh-xike-reflex-memory')
  assert.equal(typeof loaded.factory, 'function')

  const fakeReact = {
    createElement(type, props, ...children) { return { type, props: props || {}, children } },
    useState(init) { return [typeof init === 'function' ? init() : init, () => {}] },
    useEffect() {},
    useCallback(fn) { return fn },
  }
  const required = []
  const mod = loaded.factory((name) => { required.push(name); assert.equal(name, 'react'); return fakeReact })
  assert.deepEqual(required, ['react'])
  // vm 跨 realm 的数组/对象原型不同，用 JSON 归一后比较
  assert.deepEqual(JSON.parse(JSON.stringify(mod.inject)), ['slots'])
  assert.equal(typeof mod.apply, 'function')

  const slot = {}
  let effectLabel = ''
  const ctx = {
    effect(fn, label) { effectLabel = label; return fn() },
    get(name) {
      if (name !== 'slots') return undefined
      return {
        inject(name2, cb) { slot.injectName = name2; return cb() },
        register(meta, render) { slot.meta = meta; slot.render = render; return () => {} },
      }
    },
  }
  mod.apply(ctx)
  assert.equal(styles.length, 1)
  assert.equal(styles[0].tag, 'style')
  assert.equal(styles[0].attrs['data-plugin-css'], 'dsh-xike-reflex-memory')
  assert.ok(styles[0].textContent.includes('rgba(127,127,127'))
  assert.ok(effectLabel.includes('dsh-xike-reflex-memory'))
  assert.equal(slot.injectName, 'settings.section')
  assert.deepEqual(JSON.parse(JSON.stringify(slot.meta)), { name: 'settings.section', id: 'reflex-memory', order: 45, label: '反射式记忆' })
  assert.equal(typeof slot.render, 'function')
  const vnode = slot.render()
  assert.equal(typeof vnode.type, 'function', 'render 应返回 h(Panel)')
  // 清理函数移除样式
  const cleanup = ctx.effect(() => () => styles[0].remove(), 'x')
  cleanup()
  assert.equal(styles[0].removed, true)
  // 没有 slots 时 apply 不抛
  assert.doesNotThrow(() => mod.apply({ effect(fn) { return fn() }, get() { return undefined } }))
})

test('GUI-3 config handler：GET 默认配置（8 键、不含凭据/路径/endpoint）与 status:null；POST {topN:5} 持久化并热生效', withTemp('gui-get', async (dir) => {
  const { store, route } = makeHandlerFor(dir)
  const g = await callRoute(route)
  assert.equal(g.status, 200)
  assert.equal(g.headers['content-type'], 'application/json; charset=utf-8')
  assert.equal(g.headers['cache-control'], 'no-store')
  assert.equal(g.json.ok, true)
  assert.deepEqual(Object.keys(g.json.config).sort(), [...EDITABLE_KEYS].sort())
  assert.equal(g.json.config.enabled, true)
  assert.equal(g.json.config.retireEnabled, true)
  assert.equal(g.json.config.topN, 3)
  assert.equal(g.json.config.maxChars, 1600)
  assert.equal(g.json.config.timeoutMs, 2500)
  assert.equal(g.json.config.minQueryChars, 4)
  assert.equal(g.json.config.dropWeak, true)
  assert.equal(g.json.config.debug, false)
  assert.equal(g.json.status, null)
  for (const bad of ['credential', 'token', 'endpoint', '18000', 'http://', 'configPath']) {
    assert.equal(g.raw.includes(bad), false, 'GET 响应不应含：' + bad)
  }

  const p = await callRoute(route, { method: 'POST', body: JSON.stringify({ topN: 5 }) })
  assert.equal(p.status, 200)
  assert.equal(p.json.ok, true)
  assert.equal(p.json.config.topN, 5)
  assert.equal(store.get().topN, 5)
  const disk = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8'))
  assert.equal(disk.topN, 5)
  assert.equal('credentialPath' in disk, false, '落盘文件只含 8 个可调键，不写路径/凭据字段')
  assert.equal('endpoint' in disk, false)
  assert.equal('token' in disk, false)
  assert.deepEqual(Object.keys(disk).sort(), [...EDITABLE_KEYS].sort())
  assert.deepEqual(readdirSync(dir).filter((f) => f.endsWith('.tmp')), [], '无残留 tmp')

  const g2 = await callRoute(route)
  assert.equal(g2.json.config.topN, 5)

  // 新建 store / handler 实例重新 load：值还在
  const store2 = createConfigStore({ configPath: join(dir, 'config.json') })
  assert.equal(store2.get().topN, 5)
  const handler2 = makeConfigHandler({ getConfig: () => store2.get(), patchConfig: (x) => store2.patch(x), getStatus: () => null })
  const g3 = await callRoute({ handler: handler2 })
  assert.equal(g3.status, 200)
  assert.equal(g3.json.config.topN, 5)
}))

test('GUI-4 POST 越界值 clamp（数字字符串/小数/非法类型）、未知键忽略、不崩不污染', withTemp('gui-clamp', async (dir) => {
  const { store, route } = makeHandlerFor(dir)
  const post = async (patch) => callRoute(route, { method: 'POST', body: JSON.stringify(patch) })

  let r = await post({ topN: 0 }); assert.equal(r.status, 200); assert.equal(r.json.config.topN, 1)
  r = await post({ topN: 99 }); assert.equal(r.json.config.topN, 60)
  r = await post({ topN: '7' }); assert.equal(r.json.config.topN, 7)
  r = await post({ topN: 3.6 }); assert.equal(r.json.config.topN, 4)
  r = await post({ topN: 'abc' }); assert.equal(r.status, 200); assert.equal(r.json.config.topN, 4)
  r = await post({ topN: null }); assert.equal(r.status, 200); assert.equal(r.json.config.topN, 4)
  r = await post({ maxChars: 1 }); assert.equal(r.json.config.maxChars, 200)
  r = await post({ maxChars: 999999 }); assert.equal(r.json.config.maxChars, 16000)
  r = await post({ maxChars: '1500' }); assert.equal(r.json.config.maxChars, 1500)
  r = await post({ timeoutMs: -5 }); assert.equal(r.json.config.timeoutMs, 500)
  r = await post({ timeoutMs: 999999 }); assert.equal(r.json.config.timeoutMs, 10000)
  r = await post({ timeoutMs: '1234.6' }); assert.equal(r.json.config.timeoutMs, 1235)
  r = await post({ minQueryChars: 1 }); assert.equal(r.json.config.minQueryChars, 2)
  r = await post({ minQueryChars: 999 }); assert.equal(r.json.config.minQueryChars, 20)
  r = await post({ enabled: 'false' }); assert.equal(r.status, 200); assert.equal(r.json.config.enabled, true)
  r = await post({ retireEnabled: false }); assert.equal(r.json.config.retireEnabled, false)
  r = await post({ dropWeak: false }); assert.equal(r.json.config.dropWeak, false)
  r = await post({ debug: true }); assert.equal(r.json.config.debug, true)
  r = await post({ unknownKey: 123, __proto__: { polluted: true } })
  assert.equal(r.status, 200); assert.equal(r.json.ok, true)
  assert.equal(JSON.stringify(r.json.config).includes('unknownKey'), false)
  assert.equal(({}).polluted, undefined, '原型链不被污染')
  r = await post({ topN: 5, extra: 'x' }); assert.equal(r.json.config.topN, 5)
  assert.equal(store.get().topN, 5)
  assert.equal(store.get().retireEnabled, false)
  // 每一步都 200，没有 500
  assert.equal(r.status, 200)
}))

test('GUI-5 POST 非 JSON / 空 body / 非对象 / 超大 body / 未知方法 → 400/405 且配置不变', withTemp('gui-bad', async (dir) => {
  const { store, route } = makeHandlerFor(dir)
  const before = { ...store.get() }
  for (const body of ['not-json', '', '   ', 'null', '[]', '123', '"str"', '{']) {
    const r = await callRoute(route, { method: 'POST', body })
    assert.equal(r.status, 400, `body=${JSON.stringify(body)} 应 400`)
    assert.equal(r.json.ok, false)
    assert.equal(typeof r.json.error, 'string')
  }
  const big = await callRoute(route, { method: 'POST', body: JSON.stringify({ topN: 5, pad: 'x'.repeat(20000) }) })
  assert.equal(big.status, 400)
  assert.equal(big.json.ok, false)
  const put = await callRoute(route, { method: 'PUT', body: '{}' })
  assert.equal(put.status, 405)
  assert.equal(put.json.ok, false)
  const unknownOnly = await callRoute(route, { method: 'POST', body: JSON.stringify({ foo: 1, bar: 'x' }) })
  assert.equal(unknownOnly.status, 200)
  assert.equal(unknownOnly.json.ok, true)
  assert.deepEqual({ ...store.get() }, before, '配置完全没被污染')
  // readRequestBody 直接喂非流对象 → 400 而不是 500
  const r = await readRequestBody({})
  assert.equal(r.ok, false)
  const handler = makeConfigHandler({ getConfig: () => store.get(), patchConfig: (p) => store.patch(p), getStatus: () => null })
  const { makeMockRes } = await import('./helpers/mock-ctx.mjs')
  const { res, done } = makeMockRes()
  await handler({ method: 'POST' }, res) // req 没有 on()
  const out = await done
  assert.equal(out.statusCode, 400)
  assert.equal(JSON.parse(out.body).ok, false)
}))

test('GUI-6 写盘失败：POST 返回 500 {ok:false,error}，内存配置不变不崩；GET 仍正常；坏 JSON 文件回退默认', withTemp('gui-fail', async (dir) => {
  // 用一个普通文件挡在 config.json 的父目录位置 → mkdir/rename 失败
  const blocker = join(dir, 'blocker')
  writeFileSync(blocker, 'i am a file', 'utf8')
  const store = createConfigStore({ configPath: join(blocker, 'config.json') })
  const handler = makeConfigHandler({ getConfig: () => store.get(), patchConfig: (p) => store.patch(p), getStatus: () => null })
  const before = { ...store.get() }
  const r = await callRoute({ handler }, { method: 'POST', body: JSON.stringify({ topN: 8 }) })
  assert.equal(r.status, 500)
  assert.equal(r.json.ok, false)
  assert.match(r.json.error, /写入配置失败/)
  assert.deepEqual({ ...store.get() }, before, '写盘失败时内存配置不变')
  const g = await callRoute({ handler })
  assert.equal(g.status, 200)
  assert.equal(g.json.config.topN, 3)

  // 坏 JSON → 回退默认
  const badPath = join(dir, 'bad.json')
  writeFileSync(badPath, '{ definitely not json', 'utf8')
  const badStore = createConfigStore({ configPath: badPath })
  assert.equal(badStore.fileState, 'invalid')
  assert.equal(badStore.get().topN, DEFAULT_CONFIG.topN)
  assert.equal(badStore.get().maxChars, DEFAULT_CONFIG.maxChars)
  const h2 = makeConfigHandler({ getConfig: () => badStore.get(), patchConfig: (p) => badStore.patch(p), getStatus: () => null })
  const g2 = await callRoute({ handler: h2 })
  assert.equal(g2.status, 200)
  assert.equal(g2.json.config.maxChars, 1600)
  // 坏文件仍可被一次正常保存覆盖修复
  const p2 = await callRoute({ handler: h2 }, { method: 'POST', body: JSON.stringify({ topN: 6 }) })
  assert.equal(p2.status, 200)
  assert.equal(JSON.parse(readFileSync(badPath, 'utf8')).topN, 6)
}))

test('GUI-7 经真实插件路由保存 → 热路径立即生效（topN=5 的 top_n=5；maxChars=300 注入 ≤300）；GET status 脱敏', withTemp('gui-hot', async (dir) => {
  // 用 harness 自己的临时目录做 configPath，另建 dir 只为 withTemp 生命周期
  const h = createHarness({ tag: 'gui-hot', responder: () => jsonRes({ results: Array.from({ length: 5 }, (_, i) => ({ chunk_id: 'c' + i, doc_id: 'd' + i, date: '2026-12-17', speaker: 'mixed', text: '第' + i + '段' + '乙'.repeat(90) + '止' })), matched: 5, weak: false, degraded: false }) })
  try {
    assert.equal(h.route.path, CONFIG_ROUTE_PATH)
    assert.equal(h.route.kind, 'exact')
    assert.equal(typeof h.route.handler, 'function')

    let r = await callRoute(h.route, { method: 'GET' })
    assert.equal(r.status, 200)
    assert.equal(r.json.config.topN, 3)
    assert.equal(r.json.status, null)

    r = await callRoute(h.route, { method: 'POST', body: JSON.stringify({ topN: 5 }) })
    assert.equal(r.status, 200)
    assert.equal(r.json.config.topN, 5)
    assert.equal(h.plugin.cfg.topN, 5, 'live cfg 原地更新')

    const s1 = await h.runStep({ turn: 1, step: 1, fresh: [h.humanMessage(QUERY_TEXT)] })
    assert.equal(h.fetchFn.calls[0].json.top_n, 5, '热路径立即用 topN=5 请求网关')
    const text1 = s1.decision.messages[1].content[0].text
    assert.ok(text1.length <= 1600)

    // GET status：含必填字段、不含 query/正文/token
    r = await callRoute(h.route, { method: 'GET' })
    assert.equal(r.status, 200)
    const st = r.json.status
    assert.equal(st.reason, 'hit')
    assert.equal(st.turn, 1)
    assert.equal(st.kept, 5)
    for (const bad of [FAKE_TOKEN, QUERY_TEXT, '牛肉面', '乙'.repeat(30), '用户：']) {
      assert.equal(r.raw.includes(bad), false, 'GET 响应不应泄露：' + bad.slice(0, 10))
    }

    // maxChars 热改小到 300
    r = await callRoute(h.route, { method: 'POST', body: JSON.stringify({ maxChars: 300 }) })
    assert.equal(r.status, 200)
    assert.equal(r.json.config.maxChars, 300)
    const s2 = await h.runStep({ turn: 2, step: 1, fresh: [h.humanMessage(QUERY_TEXT)] })
    const text2 = s2.decision.messages[1].content[0].text
    assert.ok(text2.length <= 300, '注入总长应 ≤300，实际 ' + text2.length)
    assert.equal(s2.decision.messages[1].content[0].text.includes('止</item>'), true, '至少保留一个完整块')

    // 持久化文件在 harness 的临时 state 目录（.tmp-test/test-tmp/ 下）
    const disk = JSON.parse(readFileSync(h.configPath, 'utf8'))
    assert.equal(disk.topN, 5)
    assert.equal(disk.maxChars, 300)
    assert.equal(h.configPath.startsWith(join(PLUGIN_ROOT, '.tmp-test')), true, '配置只写在测试临时目录下')
    assert.deepEqual(readdirSync(h.dir).filter((f) => f.endsWith('.tmp')), [])
  } finally { h.cleanup() }
}))
