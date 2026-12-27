// 纯函数测试：查询清洗 / 网关命中判定与请求形状 / render 预算与转义 / 配置 clamp 与持久化。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { writeFileSync, readFileSync, readdirSync, existsSync, mkdirSync } from 'node:fs'
import { buildQuery, cleanText, stripChannelWrappers, textBlocksOf } from '../lib/query.mjs'
import { readToken, searchGateway } from '../lib/gateway.mjs'
import { renderRecall, renderItem, escapeXmlText, escapeXmlAttr } from '../lib/render.mjs'
import { DEFAULT_CONFIG, clampValue, sanitizeConfig, loadConfig, createConfigStore, writeConfigAtomic, LIMITS, resolveGatewayTarget } from '../lib/config.mjs'
import { RECALL_HEADER, MAX_QUERY_CHARS, KIND } from '../lib/constants.mjs'
import { makeTempState, cleanupDir } from './helpers/env.mjs'
import { makeFetch, jsonRes, okJson, gatewayResults, hangingFetch, delayFetch, FAKE_TOKEN, QUERY_TEXT, RECALL_TEXTS } from './helpers/harness.mjs'
import { makeUserMessage, makeInjectedMessage } from './helpers/mock-session.mjs'

function withTemp(tag, fn) {
  return async () => {
    const dir = makeTempState(tag)
    try { await fn(dir) } finally { cleanupDir(dir) }
  }
}

test('query: 只认 kind=user，多 text 块合并，渠道包裹/引用/快照被清洗', () => {
  const q1 = buildQuery([
    makeUserMessage('【微信「用户」，chatId wx-1】\n今天中午吃牛肉面吗'),
  ])
  assert.equal(q1.text, '今天中午吃牛肉面吗')
  assert.equal(q1.chars, 9)

  const q2 = buildQuery([
    { id: 'u1', role: 'user', content: [{ type: 'text', text: '第一句' }, { type: 'image', url: 'x' }, { type: 'text', text: '第二句' }], source: { kind: 'user' } },
  ])
  assert.equal(q2.text, '第一句\n第二句')

  assert.equal(cleanText('<dsh_im_meta>{"a":1}</dsh_im_meta>\n<dsh_im_source channel="wechat"/>\n今天吃什么'), '今天吃什么')
  assert.equal(cleanText('【引用 {"id":"m1"}】\n> 原话一句\n那今天到底吃啥'), '那今天到底吃啥')
  assert.equal(cleanText('【本次消息快照】\n{"messages":[{"text":"【微信「a」，chatId 1】\\n快看看这个"},{"text":"第二句"}]}'), '快看看这个\n第二句')
  assert.equal(cleanText('【收到微信图片】\n看看这张图'), '看看这张图')
  assert.equal(stripChannelWrappers('  \n\n  '), '')

  // 非 user kind 全部忽略
  const q3 = buildQuery([
    makeInjectedMessage('这是别的插件注入的', 'runtime-context'),
    makeInjectedMessage('时间', 'time-context'),
    makeInjectedMessage('世界历史', 'dsh-world-history'),
    makeInjectedMessage('心情', 'xike-mood-inject'),
    makeInjectedMessage('旧的反射召回', KIND),
    { id: 'u9', role: 'user', content: [{ type: 'text', text: '只有这句是人话' }], source: { kind: 'user' } },
  ])
  assert.equal(q3.text, '只有这句是人话')

  // 全不是 user → 空
  assert.equal(buildQuery([makeInjectedMessage('注入', 'runtime-context')]).text, '')
  assert.equal(buildQuery([]).chars, 0)
  assert.equal(buildQuery(null).chars, 0)
})

test('query: 超长裁到 MAX_QUERY_CHARS 码点（头+尾保留）并标记 truncated；空文本为空', () => {
  const long = '开头主题' + '中'.repeat(1490) + '结尾问题？'
  const q = buildQuery([makeUserMessage(long)])
  assert.equal(q.truncated, true)
  assert.equal(q.chars, MAX_QUERY_CHARS)
  assert.equal(q.rawChars, Array.from(long).length)
  assert.equal(Array.from(q.text).length, MAX_QUERY_CHARS)
  assert.ok(q.text.startsWith('开头主题'))
  assert.ok(q.text.endsWith('结尾问题？'))
  // 不是只截开头：与单纯 slice(0, MAX) 不同
  assert.notEqual(q.text, Array.from(long).slice(0, MAX_QUERY_CHARS).join(''))
  const q2 = buildQuery([makeUserMessage('   \n  ' + '<dsh_im_meta>x</dsh_im_meta>')])
  assert.equal(q2.text, '')
  assert.equal(q2.chars, 0)
  assert.equal(textBlocksOf({ content: '字符串内容' })[0], '字符串内容')
})

test('gateway: 命中判据（200/合法JSON/results非空/weak!==true/matched>0）与请求形状', withTemp('gw', async (dir) => {
  const cred = join(dir, 'credential.json')
  writeFileSync(cred, JSON.stringify({ token: FAKE_TOKEN }), 'utf8')
  const cfg = { ...DEFAULT_CONFIG, credentialPath: cred, topN: 4, timeoutMs: 1000 }
  const fetchImpl = makeFetch(() => jsonRes(okJson(3)))
  const r = await searchGateway({ cfg, query: QUERY_TEXT, fetchImpl })
  assert.equal(r.hit, true)
  assert.equal(r.reason, 'hit')
  assert.equal(r.http, 200)
  assert.equal(r.results.length, 3)
  assert.equal(r.matched, 3)
  assert.equal(r.weak, false)
  assert.equal(r.degraded, false)
  assert.equal(fetchImpl.calls.length, 1)
  const call = fetchImpl.calls[0]
  assert.equal(call.url, DEFAULT_CONFIG.endpoint)
  assert.equal(call.init.method, 'POST')
  assert.equal(call.headers.Authorization, 'Bearer ' + FAKE_TOKEN)
  assert.equal(call.headers['Content-Type'], 'application/json; charset=utf-8')
  assert.deepEqual(call.json, { query: QUERY_TEXT, top_n: 4 }) // 中文 UTF-8 字节解码后原样
  assert.equal(call.text.includes(QUERY_TEXT), true)
  assert.equal(JSON.stringify(r).includes(FAKE_TOKEN), false)
  assert.equal(JSON.stringify(r).includes(QUERY_TEXT), false)
  assert.equal(JSON.stringify(r).includes(RECALL_TEXTS[0]), false)
}))

test('gateway: weak / matched=0 / 空 results / 非数组 / 坏 JSON / 非 200 / 无 token / 缺文件 的判定', withTemp('gw2', async (dir) => {
  const cred = join(dir, 'credential.json')
  writeFileSync(cred, JSON.stringify({ token: FAKE_TOKEN }), 'utf8')
  const cfg = { ...DEFAULT_CONFIG, credentialPath: cred, timeoutMs: 1000 }
  const run = async (payload, status = 200, over = {}) => searchGateway({ cfg: { ...cfg, ...over }, query: '测试查询词', fetchImpl: makeFetch(() => jsonRes(payload, status)) })

  let r = await run(okJson(3, { weak: true }))
  assert.equal(r.hit, false); assert.equal(r.reason, 'weak'); assert.equal(r.detail, 'weak')

  r = await run(okJson(3, { matched: 0 }))
  assert.equal(r.hit, false); assert.equal(r.reason, 'weak'); assert.equal(r.detail, 'matched-0')

  r = await run(okJson(3, { matched: undefined }))
  assert.equal(r.hit, false); assert.equal(r.reason, 'weak'); assert.equal(r.detail, 'matched-0')

  r = await run(okJson(0))
  assert.equal(r.hit, false); assert.equal(r.reason, 'no-hit')

  r = await run({ matched: 3, weak: false, results: 'nope' })
  assert.equal(r.hit, false); assert.equal(r.reason, 'no-hit'); assert.equal(r.detail, 'no-results-array')

  r = await run('{not json')
  assert.equal(r.hit, false); assert.equal(r.reason, 'error'); assert.equal(r.detail, 'bad-json')

  r = await run(okJson(3), 500)
  assert.equal(r.hit, false); assert.equal(r.reason, 'error'); assert.equal(r.detail, 'http-500'); assert.equal(r.http, 500)

  r = await run(['array'])
  assert.equal(r.hit, false); assert.equal(r.reason, 'error'); assert.equal(r.detail, 'bad-json')

  // dropWeak=false 时 weak / matched=0 也可命中
  r = await run(okJson(3, { weak: true, matched: 0 }), 200, { dropWeak: false })
  assert.equal(r.hit, true); assert.equal(r.reason, 'hit')

  // degraded=true 但仍有命中 → 可注入，degraded 透传
  r = await run(okJson(2, { degraded: true }))
  assert.equal(r.hit, true); assert.equal(r.degraded, true)

  // 网络异常（fetch 抛错）
  r = await searchGateway({ cfg, query: '测试查询词', fetchImpl: makeFetch(() => { throw new Error('ECONNREFUSED') }) })
  assert.equal(r.hit, false); assert.equal(r.reason, 'error'); assert.equal(r.detail, 'network')

  // 没有凭据文件 → 不调用 fetch
  const f = makeFetch(() => jsonRes(okJson(3)))
  r = await searchGateway({ cfg: { ...cfg, credentialPath: join(dir, 'nope.json') }, query: '测试查询词', fetchImpl: f })
  assert.equal(r.hit, false); assert.equal(r.detail, 'credential'); assert.equal(f.calls.length, 0)
  assert.equal(readToken(join(dir, 'nope.json')), null)

  // 坏凭据 JSON
  const badCred = join(dir, 'bad-cred.json')
  writeFileSync(badCred, '{bad', 'utf8')
  assert.equal(readToken(badCred), null)
}))

test('gateway: 超时 → reason=timeout；宿主 abort → detail=aborted 且不吞宿主 abort；迟到响应丢弃', withTemp('gw3', async (dir) => {
  const cred = join(dir, 'credential.json')
  writeFileSync(cred, JSON.stringify({ token: FAKE_TOKEN }), 'utf8')
  const base = { ...DEFAULT_CONFIG, credentialPath: cred }

  // 超时
  const t0 = Date.now()
  let r = await searchGateway({ cfg: { ...base, timeoutMs: 40 }, query: '测试查询词', fetchImpl: hangingFetch() })
  assert.equal(r.hit, false)
  assert.equal(r.reason, 'timeout')
  assert.equal(r.detail, 'timeout')
  assert.ok(Date.now() - t0 >= 30, '应至少等满超时预算')

  // 宿主 signal abort（预算充足）
  const ac = new AbortController()
  const p = searchGateway({ cfg: { ...base, timeoutMs: 5000 }, query: '测试查询词', signal: ac.signal, fetchImpl: hangingFetch() })
  setTimeout(() => ac.abort(), 15)
  r = await p
  assert.equal(r.hit, false)
  assert.equal(r.reason, 'error')
  assert.equal(r.detail, 'aborted')
  assert.equal(ac.signal.aborted, true, '宿主 abort 状态不被插件改写')

  // 迟到响应：网关 80ms 才回，宿主 10ms abort → 立刻按 aborted 返回，不注入
  const ac2 = new AbortController()
  const slow = searchGateway({ cfg: { ...base, timeoutMs: 5000 }, query: '测试查询词', signal: ac2.signal, fetchImpl: delayFetch(80, okJson(2)) })
  setTimeout(() => ac2.abort(), 10)
  const t1 = Date.now()
  r = await slow
  assert.equal(r.hit, false)
  assert.equal(r.detail, 'aborted')
  assert.ok(Date.now() - t1 < 70, 'abort 后不应等满 80ms')
}))

test('render: 转义正文 < > & 与属性 date/speaker；标签形状正确', () => {
  assert.equal(escapeXmlText('<b>&</b>'), '&lt;b&gt;&amp;&lt;/b&gt;')
  assert.equal(escapeXmlAttr('a"b\'c&<>'), 'a&quot;b&apos;c&amp;&lt;&gt;')
  const item = renderItem({ date: '2026-12-17 "x"', speaker: 'a&b', text: '<script>alert(1)</script> & 你好' })
  assert.equal(item, '<item date="2026-12-17 &quot;x&quot;" speaker="a&amp;b">&lt;script&gt;alert(1)&lt;/script&gt; &amp; 你好</item>')
  const r = renderRecall([{ date: '2026-12-17', speaker: 'mixed', text: '用户：<tag> 原文 & 内容\n助手：嗯' }], { maxChars: 1600, topN: 3 })
  assert.equal(r.kept, 1)
  assert.equal(r.usedChars, r.text.length)
  assert.ok(r.text.startsWith(RECALL_HEADER + '\n<recall>\n<item '))
  assert.ok(r.text.endsWith('</item>\n</recall>'))
  assert.ok(r.text.includes('用户：&lt;tag&gt; 原文 &amp; 内容\n助手：嗯'))
  assert.ok(!r.text.includes('<tag>'))
  // 空 text 的块被丢弃
  const r2 = renderRecall([{ date: 'd', text: '   ' }], { maxChars: 1600, topN: 3 })
  assert.equal(r2.kept, 0); assert.equal(r2.text, ''); assert.equal(r2.dropped, 1)
})

test('render: 总长≤maxChars、按序、最多 topN、装不下整块丢不截半句', () => {
  const results = gatewayResults(6).map((r, i) => ({ ...r, text: '第' + i + '块：' + '甲'.repeat(120 + i * 25) + '结尾标记' + i }))
  for (let budget = 200; budget <= 2000; budget += 37) {
    for (const topN of [1, 3, 5, 10]) {
      const r = renderRecall(results, { maxChars: budget, topN })
      assert.ok(r.text.length <= budget, `budget=${budget} topN=${topN} 超预算：${r.text.length}`)
      if (r.kept > 0) {
        assert.ok(r.kept <= Math.min(topN, results.length))
        // 每个被保留的块必须完整出现（结尾标记在），每个被丢的块不能出现
        let cursor = -1
        let keptCount = 0
        results.slice(0, topN).forEach((src, i) => {
          const marker = '结尾标记' + i + '</item>'
          const at = r.text.indexOf(marker)
          if (at !== -1) {
            keptCount++
            assert.ok(at > cursor, '保持返回顺序')
            cursor = at
            assert.ok(r.text.includes(escapeXmlText(src.text)), '块正文完整')
          } else {
            assert.ok(!r.text.includes('第' + i + '块：'), '丢弃的块不能残留半句')
          }
        })
        assert.equal(keptCount, r.kept)
        assert.equal(r.usedChars, r.text.length)
        assert.equal(r.kept + r.dropped, Math.min(topN, results.length))
      }
    }
  }
  // 默认 1600 预算：3 条普通片段装得下
  const r = renderRecall(gatewayResults(5), { maxChars: 1600, topN: 3 })
  assert.equal(r.kept, 3)
  assert.equal(r.dropped, 0)
  assert.ok(r.text.length <= 1600)
  // 只有 1 条超长（>budget）→ 整块丢，text 空，不注入
  const huge = renderRecall([{ date: '2026-12-17', speaker: 'mixed', text: '长'.repeat(5000) }], { maxChars: 1600, topN: 3 })
  assert.equal(huge.kept, 0); assert.equal(huge.text, ''); assert.equal(huge.dropped, 1)
})

test('config: clamp 规则（越界、数字字符串、小数、非法类型）', () => {
  assert.deepEqual(clampValue('topN', 0), { ok: true, value: 1 })
  assert.deepEqual(clampValue('topN', 60), { ok: true, value: 60 })
  assert.deepEqual(clampValue('topN', 61), { ok: true, value: 60 })
  assert.deepEqual(clampValue('topN', 99), { ok: true, value: 60 })
  assert.deepEqual(clampValue('topN', 3.6), { ok: true, value: 4 })
  assert.deepEqual(clampValue('topN', '5'), { ok: true, value: 5 })
  assert.deepEqual(clampValue('topN', ' 7.2 '), { ok: true, value: 7 })
  assert.equal(clampValue('topN', 'abc').ok, false)
  assert.equal(clampValue('topN', null).ok, false)
  assert.equal(clampValue('topN', true).ok, false)
  assert.equal(clampValue('topN', '').ok, false)
  assert.deepEqual(clampValue('maxChars', 1), { ok: true, value: 200 })
  assert.deepEqual(clampValue('maxChars', 9600), { ok: true, value: 9600 })
  assert.deepEqual(clampValue('maxChars', 16000), { ok: true, value: 16000 })
  assert.deepEqual(clampValue('maxChars', 16001), { ok: true, value: 16000 })
  assert.deepEqual(clampValue('maxChars', 999999), { ok: true, value: 16000 })
  assert.deepEqual(clampValue('maxChars', 1600.4), { ok: true, value: 1600 })
  assert.deepEqual(clampValue('timeoutMs', -5), { ok: true, value: 500 })
  assert.deepEqual(clampValue('timeoutMs', 50000), { ok: true, value: 10000 })
  assert.deepEqual(clampValue('minQueryChars', 1), { ok: true, value: 2 })
  assert.deepEqual(clampValue('minQueryChars', 999), { ok: true, value: 20 })
  assert.deepEqual(clampValue('enabled', false), { ok: true, value: false })
  assert.equal(clampValue('enabled', 'false').ok, false)
  assert.deepEqual(clampValue('endpoint', 'ftp://x'), { ok: false })
  assert.deepEqual(clampValue('endpoint', 'http://127.0.0.1:18000/kb/search'), { ok: true, value: 'http://127.0.0.1:18000/kb/search' })
  assert.equal(LIMITS.topN.max, 60)
  assert.equal(LIMITS.maxChars.max, 16000)

  const s = sanitizeConfig({ topN: 99, maxChars: 'x', enabled: 'yes', unknown: 1 })
  assert.equal(s.topN, 60)
  assert.equal(s.maxChars, DEFAULT_CONFIG.maxChars) // 非法类型 → 保留 base（默认）值
  assert.equal(s.enabled, DEFAULT_CONFIG.enabled)
  assert.equal('unknown' in s, false)
  const s2 = sanitizeConfig({ topN: 99, maxChars: 'x', enabled: 'yes', unknown: 1 }, {})
  assert.equal(s2.topN, 60)
  assert.equal('maxChars' in s2, false) // 无 base 时非法值不产出
  assert.equal('enabled' in s2, false)
})

test('config: 默认值 / 宿主层 ← 文件层覆盖 / 坏 JSON 回退 / 原子写 / 原地更新', withTemp('cfg', async (dir) => {
  assert.equal(DEFAULT_CONFIG.enabled, true)
  assert.equal(DEFAULT_CONFIG.retireEnabled, true)
  assert.equal(DEFAULT_CONFIG.endpoint, 'http://127.0.0.1:18000/kb/search')
  assert.equal(DEFAULT_CONFIG.credentialPath, join(homedir(), '.dsh', 'memory-gateway', 'credential.json'))
  assert.equal(DEFAULT_CONFIG.timeoutMs, 2500)
  assert.equal(DEFAULT_CONFIG.topN, 3)
  assert.equal(DEFAULT_CONFIG.maxChars, 1600)
  assert.equal(DEFAULT_CONFIG.minQueryChars, 4)
  assert.equal(DEFAULT_CONFIG.dropWeak, true)
  assert.equal(DEFAULT_CONFIG.debug, false)

  const configPath = join(dir, 'nested', 'config.json')
  // 文件不存在 → 默认 + 宿主
  const l0 = loadConfig({ hostConfig: { topN: 5, endpoint: 'ftp://bad' }, configPath })
  assert.equal(l0.cfg.topN, 5)
  assert.equal(l0.cfg.endpoint, DEFAULT_CONFIG.endpoint)
  assert.equal(l0.fileState, 'missing')

  // 保存 → 原子写盘（无残留 tmp）
  const store = createConfigStore({ hostConfig: { topN: 4 }, configPath })
  const live = store.get()
  assert.equal(live.topN, 4)
  let res = store.patch({ topN: 7, maxChars: 999999, bogus: 1 })
  assert.equal(res.ok, true)
  assert.equal(live.topN, 7, '同一个 live 对象原地更新')
  assert.equal(live.maxChars, 16000)
  assert.equal(store.get(), live)
  assert.equal(readFileSync(configPath, 'utf8').includes('"topN": 7'), true)
  assert.deepEqual(readdirSync(join(dir, 'nested')), ['config.json'])

  // 新实例重新 load 后值还在，文件层覆盖宿主层
  const l1 = loadConfig({ hostConfig: { topN: 4 }, configPath })
  assert.equal(l1.cfg.topN, 7)
  assert.equal(l1.cfg.maxChars, 16000)
  assert.equal(l1.fileState, 'ok')

  // 非法类型不污染配置
  res = store.patch({ topN: 'abc', enabled: 'false' })
  assert.equal(res.ok, true)
  assert.equal(live.topN, 7)
  assert.equal(live.enabled, true)

  // 坏 JSON → 回退默认 + 宿主
  const badPath = join(dir, 'bad.json')
  writeFileSync(badPath, '{ this is not json', 'utf8')
  const l2 = loadConfig({ hostConfig: { topN: 6 }, configPath: badPath })
  assert.equal(l2.fileState, 'invalid')
  assert.equal(l2.cfg.topN, 6)
  assert.equal(l2.cfg.maxChars, 1600)

  // 写盘失败：内存配置不变、返回错误、不崩
  const blocker = join(dir, 'blocker')
  writeFileSync(blocker, 'i am a file', 'utf8')
  const badStore = createConfigStore({ configPath: join(blocker, 'config.json') })
  const before = { ...badStore.get() }
  const badRes = badStore.patch({ topN: 9 })
  assert.equal(badRes.ok, false)
  assert.match(badRes.error, /写入配置失败/)
  assert.deepEqual({ ...badStore.get() }, before)
  assert.equal(typeof badStore.lastSaveError, 'string')

  // writeConfigAtomic 直接写也能读回
  const direct = join(dir, 'direct.json')
  writeConfigAtomic(direct, { topN: 2 })
  assert.equal(JSON.parse(readFileSync(direct, 'utf8')).topN, 2)
  assert.equal(existsSync(direct + '.tmp'), false)
  mkdirSync(join(dir, 'x'), { recursive: true })
}))

test('storageLocation / remoteUrl：本地默认，远程走 remoteUrl；凭据路径不变', withTemp('storage-loc', async (dir) => {
  assert.equal(DEFAULT_CONFIG.storageLocation, 'local')
  assert.equal(DEFAULT_CONFIG.remoteUrl, '')
  assert.deepEqual(clampValue('storageLocation', 'remote'), { ok: true, value: 'remote' })
  assert.deepEqual(clampValue('storageLocation', 'local'), { ok: true, value: 'local' })
  assert.deepEqual(clampValue('storageLocation', 'elsewhere'), { ok: false })
  assert.deepEqual(clampValue('remoteUrl', ''), { ok: true, value: '' })
  assert.deepEqual(clampValue('remoteUrl', 'http://memory.example.com:18000/kb/search'), { ok: true, value: 'http://memory.example.com:18000/kb/search' })
  assert.deepEqual(clampValue('remoteUrl', 'ftp://x'), { ok: false })

  const cred = join(dir, 'credential.json')
  writeFileSync(cred, JSON.stringify({ token: FAKE_TOKEN }), 'utf8')
  const local = resolveGatewayTarget({ ...DEFAULT_CONFIG, credentialPath: cred })
  assert.equal(local.mode, 'local')
  assert.equal(local.endpoint, DEFAULT_CONFIG.endpoint)
  assert.equal(local.credentialPath, cred)

  const remoteCfg = { ...DEFAULT_CONFIG, credentialPath: cred, storageLocation: 'remote', remoteUrl: 'https://mem.example.com/kb/search', topN: 4, timeoutMs: 1000 }
  const r = resolveGatewayTarget(remoteCfg)
  assert.equal(r.mode, 'remote'); assert.equal(r.endpoint, 'https://mem.example.com/kb/search'); assert.equal(r.credentialPath, cred)
  const fetchImpl = makeFetch(() => jsonRes(okJson(3)))
  const out = await searchGateway({ cfg: remoteCfg, query: QUERY_TEXT, fetchImpl })
  assert.equal(out.hit, true)
  assert.equal(fetchImpl.calls[0].url, 'https://mem.example.com/kb/search')
  assert.equal(fetchImpl.calls[0].headers.Authorization, 'Bearer ' + FAKE_TOKEN)

  // remote 但没填 remoteUrl → 退回宿主层 endpoint（不崩）
  const fallback = resolveGatewayTarget({ ...remoteCfg, remoteUrl: '' })
  assert.equal(fallback.endpoint, DEFAULT_CONFIG.endpoint)
  // 配置文件层保存/读回新键
  const configPath = join(dir, 'config.json')
  const store = createConfigStore({ configPath })
  store.patch({ storageLocation: 'remote', remoteUrl: 'https://mem.example.com/kb/search' })
  const again = loadConfig({ configPath })
  assert.equal(again.cfg.storageLocation, 'remote')
  assert.equal(again.cfg.remoteUrl, 'https://mem.example.com/kb/search')
}))
