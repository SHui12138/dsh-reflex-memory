// mock session/ctx 全链路：pre-step 注入 + request flush 墓碑 + 多 step/steering/重试/超时/配置热生效。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { KIND } from '../lib/constants.mjs'
import { createHarness, makeFetch, jsonRes, okJson, hangingFetch, delayFetch, FAKE_TOKEN, QUERY_TEXT, RECALL_TEXTS } from './helpers/harness.mjs'
import { MockSession, makeInjectedMessage } from './helpers/mock-session.mjs'
import { createBrokenLlm } from './helpers/fake-llm.mjs'
import { runWaterfall, callRoute } from './helpers/mock-ctx.mjs'

/** 每次调用返回一段可区分的正文：第 idx 次召回的旧对话正文。 */
function distinctResponder(call, idx) {
  return jsonRes({
    results: [{ chunk_id: 'c' + idx, doc_id: 'd' + idx, date: '2026-12-1' + (idx % 9), speaker: 'mixed', text: '第' + (idx + 1) + '次召回的旧对话正文' }],
    matched: 1, weak: false, degraded: false,
  })
}

function allLogs(h) {
  return [...h.ctx.logs.info, ...h.ctx.logs.warn, ...h.ctx.logs.error, ...h.ctx.logs.debug].join('\n')
}

function assertNoSecrets(text, extra = []) {
  assert.equal(text.includes(FAKE_TOKEN), false, '不应出现 token')
  for (const s of [QUERY_TEXT, '牛肉面是哪天', ...RECALL_TEXTS, '旧对话正文', ...extra]) {
    assert.equal(text.includes(s), false, `不应出现敏感原文：${s.slice(0, 12)}`)
  }
}

function withHarness(tag, options, fn) {
  return async () => {
    const h = createHarness({ tag, ...options })
    try { await fn(h) } finally { h.cleanup() }
  }
}

test('T1 第 1 轮命中：pre-step 不写 session；追加恰好一条带 id 的 recall；无旧条不设 startsRequestSeries；request no-op', withHarness('t1', {}, async (h) => {
  const msg = h.humanMessage(QUERY_TEXT)
  // 直接调 pre-step：确认 pre-step 自身绝不 append 任何事件
  const d0 = await h.preStep({ agent: { session: h.session }, turn: 1, step: 1, messages: [msg] })
  assert.equal(h.session.appendLog.length, 0, 'pre-step 不写 session')
  assert.equal(d0.kind, 'enter')
  assert.equal(d0.messages.length, 2)
  assert.equal(d0.messages[0], msg, '原有消息保留')
  const rec = d0.messages[1]
  assert.equal(rec.role, 'user')
  assert.equal(typeof rec.id, 'string')
  assert.ok(rec.id.length > 0, 'recall 必须带非空 id')
  assert.deepEqual(rec.source, { kind: KIND, form: 'snapshot' })
  assert.equal(rec.content.length, 1)
  assert.equal(rec.content[0].type, 'text')
  const text = rec.content[0].text
  assert.ok(text.startsWith('以下是根据你本轮的话自动检索到的旧对话片段'))
  assert.ok(text.includes('<recall>'))
  assert.equal((text.match(/<item /g) || []).length, 3)
  assert.ok(text.length <= 1600)
  assert.equal(Object.hasOwn(d0, 'startsRequestSeries'), false, '第一次没有旧条，不设 startsRequestSeries')
  assert.equal(h.fetchFn.calls.length, 1)
  assert.equal(h.fetchFn.calls[0].init.method, 'POST')
  assert.equal(h.fetchFn.calls[0].headers.Authorization, 'Bearer ' + FAKE_TOKEN)
  assert.deepEqual(h.fetchFn.calls[0].json, { query: QUERY_TEXT, top_n: 3 })

  // 再把同一 decision 交给宿主：append decision.messages → request flush
  for (const m of d0.messages) h.session.append('user/message', m, { surfaceOp: { op: 'append' } })
  const req = await h.request({ agent: { session: h.session }, turn: 1, step: 1 })
  assert.deepEqual(req.result, { model: 'mock-llm-config', nextCalled: 1 })
  assert.equal(h.session.appendLog.filter((e) => e.type === 'system/message').length, 0, 'request 时 retiring 空 → no-op')
  assert.equal(h.session.visibleRecallMessages().length, 1)
  assert.equal(h.session.surfaceSeqsOfKind().length, 1)

  const st = h.plugin.statusStore.get()
  assert.equal(st.reason, 'hit')
  assert.equal(st.turn, 1)
  assert.equal(st.step, 1)
  assert.equal(st.kept, 3)
  assert.equal(st.dropped, 0)
  assert.equal(st.usedChars, text.length)
  assert.equal(st.retirePending, 0)
  assert.equal(st.retired, 0)
  assert.equal(st.retireFailed, 0)
  assert.equal(st.http, 200)
  assert.equal(st.results, 3)
  assert.equal(st.matched, 3)
  assert.equal(st.weak, false)
  assert.equal(st.degraded, false)
  assert.ok(st.ms >= 0)
  assert.ok(!Number.isNaN(Date.parse(st.at)))
  const logs = allLogs(h)
  assert.ok(logs.includes('reason=hit'))
  assert.ok(logs.includes('turn=1 step=1'))
  assert.ok(logs.includes('qchars=' + Array.from(QUERY_TEXT).length))
  assertNoSecrets(logs)
  assertNoSecrets(JSON.stringify(st))
}))

test('T2 第 2 轮命中：旧 seq 进 retiring、startsRequestSeries=true、新消息追加；request 在 next 前写墓碑（逐字段断言）', withHarness('t2', { responder: distinctResponder }, async (h) => {
  const r1 = await h.runStep({ turn: 1, step: 1, fresh: [h.humanMessage('第一轮问牛肉面是哪天说的')] })
  assert.equal(r1.decision.messages.length, 2)
  const oldSeq = h.session.surfaceSeqsOfKind()[0]
  assert.equal(typeof oldSeq, 'number')
  const oldText = h.session.eventAt(oldSeq).data.content[0].text
  assert.ok(oldText.includes('第1次召回的旧对话正文'))

  const worldMsg = makeInjectedMessage('这是 dsh-world 的历史块，不是人话', 'dsh-world-history')
  const q2 = '第二轮问问街角面馆在哪里吃的'
  const r2 = await h.runStep({
    turn: 2, step: 1, fresh: [h.humanMessage(q2)],
    baseMessages: [worldMsg], baseDecisionExtra: { keepMe: 42, custom: { a: 1 } },
  })
  assert.equal(r2.decision.kind, 'enter')
  assert.equal(r2.decision.startsRequestSeries, true, '有旧条要退 → startsRequestSeries:true')
  assert.equal(r2.decision.keepMe, 42, '不丢其它字段')
  assert.deepEqual(r2.decision.custom, { a: 1 })
  assert.equal(r2.decision.messages.length, 3, 'fresh + 其它插件消息 + 新 recall')
  assert.equal(r2.decision.messages[1], worldMsg, '其它插件的消息原样保留在中间')
  const newRec = r2.decision.messages[2]
  assert.equal(newRec.source.kind, KIND)
  assert.equal(newRec.source.form, 'snapshot')
  assert.ok(newRec.id && newRec.id !== r1.decision.messages[1].id)
  assert.ok(newRec.content[0].text.includes('第2次召回的旧对话正文'))
  assert.ok(!newRec.content[0].text.includes('第1次召回的旧对话正文'))
  assert.equal(h.fetchFn.calls.length, 2)
  assert.deepEqual(h.fetchFn.calls[1].json, { query: q2, top_n: 3 })

  // 墓碑
  const tombs = h.session.appendLog.filter((e) => e.type === 'system/message')
  assert.equal(tombs.length, 1)
  const t = tombs[0]
  assert.equal(t.data.turn, 2, 'turn 来自 request payload')
  assert.equal(t.data.step, 1, 'step 来自 request payload')
  const m = t.data.message
  assert.equal(typeof m.id, 'string')
  assert.ok(m.id.length > 0)
  assert.equal(m.role, 'system')
  assert.deepEqual(m.content, [])
  assert.equal(m.source.kind, 'system-prompt')
  assert.ok(Array.isArray(m.source.sections))
  assert.deepEqual(m.source.sections, [], 'sections 必须是 []，不能省')
  assert.deepEqual(t.opts.surfaceOp, { op: 'replace', startSeq: oldSeq, endSeq: oldSeq })
  assert.equal(Object.keys(t.opts.surfaceOp).length, 3, 'surfaceOp 恰好 3 键')
  assert.deepEqual(t.opts.sourceEventSeqs, [oldSeq])
  assert.ok(t.seq < r2.req.nextSawAppendLog, 'flush 必须发生在 next() 之前')
  const afterNext = h.session.appendLog.slice(r2.req.nextSawAppendLog)
  assert.ok(afterNext.length >= 2 && afterNext.every((e) => e.type === 'user/message'), 'next 之后只有宿主 append 的 decision.messages')

  // surface 状态（真实宿主顺序：旧 recall 原位换成墓碑，之后才是本轮 fresh 与新 recall）
  assert.equal(h.session.surface.nodes.includes(oldSeq), false, '旧 recall 已离开 surface')
  const newSeq = h.session.surfaceSeqsOfKind()[0]
  assert.ok(newSeq !== oldSeq)
  assert.equal(h.session.surface.nodes.includes(t.seq), true, '墓碑节点在 surface 上占位')
  assert.equal(h.session.surface.nodes.includes(newSeq), true)
  const surfaceKinds = h.session.surface.nodes.map((s) => {
    const e = h.session.eventAt(s)
    return e.type === 'user/message' ? e.data.source.kind : e.type
  })
  assert.deepEqual(surfaceKinds, ['user', 'system/message', 'user', 'dsh-world-history', KIND], 'surface 顺序：旧 fresh → 墓碑 → 新 fresh → 其它插件消息 → 新 recall')
  assert.equal(h.session.eventAt(oldSeq).data.content[0].text, oldText, '旧事件原文仍留在日志里（非物理删除）')

  // 派生历史：旧 recall 不可见、墓碑不可见、新 recall 可见
  const derived = h.session.deriveMessages()
  const visibleRecalls = derived.filter((x) => x.source?.kind === KIND)
  assert.equal(visibleRecalls.length, 1)
  assert.equal(visibleRecalls[0].id, newRec.id)
  assert.equal(derived.some((x) => x.role === 'system'), false, '空 system 墓碑不进派生历史')
  assert.ok(derived.every((x) => typeof x.id === 'string' && x.id.length > 0))
  assert.ok(derived.some((x) => x.id === worldMsg.id), '其它插件消息仍在可见历史里')

  const st = h.plugin.statusStore.get()
  assert.equal(st.reason, 'hit')
  assert.equal(st.turn, 2)
  assert.equal(st.retirePending, 1)
  assert.equal(st.retired, 1)
  assert.equal(st.retireFailed, 0)
  assert.equal(st.retireSkipped, 0)
  assertNoSecrets(allLogs(h), ['第二轮问问街角面馆', '第一轮问牛肉面'])
  assertNoSecrets(JSON.stringify(st))
}))

test('T3 第 3 轮各种没命中：不追加新 recall，但旧 recall 一律被退（最终可见 0 条）', async () => {
  const variants = [
    ['no-hit-empty', () => jsonRes(okJson(0)), 'no-hit', 2],
    ['weak', () => jsonRes(okJson(3, { weak: true })), 'weak', 2],
    ['matched0', () => jsonRes(okJson(3, { matched: 0 })), 'weak', 2],
    ['http500', () => jsonRes({ error: 'boom' }, 500), 'error', 2],
    ['bad-json', () => jsonRes('{oops', 200), 'error', 2],
    ['network', () => { throw new Error('ECONNREFUSED') }, 'error', 2],
    ['budget', () => jsonRes({ results: [{ date: '2026-12-17', speaker: 'mixed', text: '长'.repeat(5000) }], matched: 1, weak: false, degraded: false }), 'no-hit', 2],
  ]
  for (const [name, second, expectReason, expectCalls] of variants) {
    const h = createHarness({ tag: 't3-' + name, fetchImpl: makeFetch((call, idx) => (idx === 0 ? jsonRes(okJson(3)) : second())) })
    try {
      await h.runStep({ turn: 1, step: 1, fresh: [h.humanMessage('第一轮问牛肉面是哪天说的')] })
      assert.equal(h.session.visibleRecallMessages().length, 1, name)
      const oldSeq = h.session.surfaceSeqsOfKind()[0]
      const r = await h.runStep({ turn: 2, step: 1, fresh: [h.humanMessage('第三轮换个话题问街角面馆')] })
      assert.equal(h.fetchFn.calls.length, expectCalls, name + ' 网关调用次数')
      assert.equal(r.decision.messages.length, 1, name + ' 不追加新 recall')
      assert.equal(r.decision.startsRequestSeries, true, name + ' 有旧条 → startsRequestSeries')
      assert.equal(h.session.surface.nodes.includes(oldSeq), false, name + ' 旧 seq 离开 surface')
      assert.equal(h.session.surfaceSeqsOfKind().length, 0, name + ' 最终可见 0 条 recall')
      assert.equal(h.session.visibleRecallMessages().length, 0, name + ' 派生历史 0 条 recall')
      const st = h.plugin.statusStore.get()
      assert.equal(st.reason, expectReason, name + ' status.reason')
      assert.equal(st.kept, 0, name + ' kept=0')
      assert.equal(st.retirePending, 1, name + ' retirePending=1')
      assert.equal(st.retired, 1, name + ' 旧条仍被退')
      assert.equal(st.retireFailed, 0, name)
    } finally { h.cleanup() }
  }

  // 太短：不请求网关，旧条仍退
  {
    const h = createHarness({ tag: 't3-short' })
    try {
      await h.runStep({ turn: 1, step: 1, fresh: [h.humanMessage('第一轮问牛肉面是哪天说的')] })
      assert.equal(h.fetchFn.calls.length, 1)
      const oldSeq = h.session.surfaceSeqsOfKind()[0]
      const r = await h.runStep({ turn: 2, step: 1, fresh: [h.humanMessage('嗯')] })
      assert.equal(h.fetchFn.calls.length, 1, '太短不请求网关')
      assert.equal(r.decision.messages.length, 1)
      assert.equal(r.decision.startsRequestSeries, true)
      assert.equal(h.session.surface.nodes.includes(oldSeq), false)
      assert.equal(h.session.surfaceSeqsOfKind().length, 0)
      const st = h.plugin.statusStore.get()
      assert.equal(st.reason, 'short')
      assert.equal(st.retired, 1)
      assert.equal(st.retirePending, 1)
    } finally { h.cleanup() }
  }

  // 超时：网关 hang 到 timeoutMs → timeout，不注入，旧条仍退
  {
    const h = createHarness({ tag: 't3-timeout', hostConfig: { timeoutMs: 40 }, fetchImpl: makeFetch((call, idx) => (idx === 0 ? jsonRes(okJson(3)) : new Promise((_, reject) => { const s = call.init.signal; const err = () => Object.assign(new Error('aborted'), { name: 'AbortError' }); s.addEventListener('abort', () => reject(err()), { once: true }) }))) })
    try {
      await h.runStep({ turn: 1, step: 1, fresh: [h.humanMessage('第一轮问牛肉面是哪天说的')] })
      const oldSeq = h.session.surfaceSeqsOfKind()[0]
      const t0 = Date.now()
      const r = await h.runStep({ turn: 2, step: 1, fresh: [h.humanMessage('第三轮换个话题问街角面馆')] })
      assert.ok(Date.now() - t0 >= 30, '确实等了超时预算')
      assert.equal(r.decision.messages.length, 1)
      assert.equal(r.decision.startsRequestSeries, true)
      assert.equal(h.session.surface.nodes.includes(oldSeq), false)
      assert.equal(h.session.visibleRecallMessages().length, 0)
      const st = h.plugin.statusStore.get()
      assert.equal(st.reason, 'timeout')
      assert.equal(st.retired, 1)
    } finally { h.cleanup() }
  }

  // 网关进行中宿主 abort：迟到结果丢弃、不追加、旧条仍退、宿主 abort 状态不被改写
  {
    const h = createHarness({ tag: 't3-abort', fetchImpl: makeFetch((call, idx) => (idx === 0 ? jsonRes(okJson(3)) : new Promise((_, reject) => { const s = call.init.signal; const err = () => Object.assign(new Error('aborted'), { name: 'AbortError' }); s.addEventListener('abort', () => reject(err()), { once: true }) }))) })
    try {
      await h.runStep({ turn: 1, step: 1, fresh: [h.humanMessage('第一轮问牛肉面是哪天说的')] })
      const oldSeq = h.session.surfaceSeqsOfKind()[0]
      const ac = new AbortController()
      setTimeout(() => ac.abort(), 15)
      const r = await h.runStep({ turn: 2, step: 1, fresh: [h.humanMessage('第三轮换个话题问街角面馆')], signal: ac.signal })
      assert.equal(ac.signal.aborted, true, '宿主 abort 不被吞')
      assert.equal(r.decision.messages.length, 1, '迟到结果不注入')
      assert.equal(r.decision.startsRequestSeries, true)
      assert.equal(h.session.surface.nodes.includes(oldSeq), false, '旧条仍退')
      const st = h.plugin.statusStore.get()
      assert.equal(st.reason, 'error')
      assert.equal(st.detail, 'aborted')
      assert.equal(st.retired, 1)
    } finally { h.cleanup() }
  }

  // 开始前已 abort：完全不干活（不请求、不记旧、不动 lastKey）
  {
    const h = createHarness({ tag: 't3-preabort' })
    try {
      const ac = new AbortController(); ac.abort()
      const msg = h.humanMessage('已经取消的一条消息')
      const base = { kind: 'enter', messages: [msg] }
      const d = await h.preStep({ agent: { session: h.session }, turn: 1, step: 1, messages: [msg], signal: ac.signal }, base)
      assert.equal(d, base)
      assert.equal(h.fetchFn.calls.length, 0)
      assert.equal(h.plugin.statusStore.get(), null)
      assert.equal(h.plugin.states.get(h.session), undefined)
    } finally { h.cleanup() }
  }
})

test('T4 纯工具 step（无 fresh / 只有非 user 注入）：不请求、不扫不退、不改 decision、不动 lastKey', withHarness('t4', {}, async (h) => {
  const r1 = await h.runStep({ turn: 1, step: 1, fresh: [h.humanMessage(QUERY_TEXT)] })
  assert.equal(h.session.visibleRecallMessages().length, 1)
  const callsBefore = h.fetchFn.calls.length
  const logLenBefore = h.session.appendLog.length
  const surfaceBefore = [...h.session.surface.nodes]
  const lastKeyBefore = h.plugin.states.get(h.session).lastKey
  assert.equal(lastKeyBefore, '1:1')

  // 纯工具 step：payload.messages 为空
  const base1 = { kind: 'enter', messages: [] }
  const d1 = await h.preStep({ agent: { session: h.session }, turn: 1, step: 2, messages: [] }, base1)
  assert.equal(d1, base1, '原样返回同一个 decision 对象')
  assert.equal(h.fetchFn.calls.length, callsBefore, '不请求网关')
  assert.equal(h.session.appendLog.length, logLenBefore, '不写任何事件')
  assert.deepEqual(h.session.surface.nodes, surfaceBefore, '不退旧')
  assert.equal(h.plugin.states.get(h.session).lastKey, '1:1', '工具 step 不占 lastKey')
  assert.equal(h.session.visibleRecallMessages().length, 1, '本轮 recall 继续有效')

  // payload.messages 里只有别的插件的注入（非 user）→ 同样什么都不做
  const injected = [
    makeInjectedMessage('时间', 'time-context'),
    makeInjectedMessage('运行时', 'runtime-context'),
    makeInjectedMessage('世界历史', 'dsh-world-history'),
    makeInjectedMessage('旧反射', KIND),
  ]
  const base2 = { kind: 'enter', messages: [] }
  const d2 = await h.preStep({ agent: { session: h.session }, turn: 1, step: 2, messages: injected }, base2)
  assert.equal(d2, base2)
  assert.equal(h.fetchFn.calls.length, callsBefore)
  assert.equal(h.session.appendLog.length, logLenBefore)

  // 之后同 step 若有真人输入仍会正常处理（因为 lastKey 没被工具 step 占用）
  const r2 = await h.runStep({ turn: 1, step: 2, fresh: [h.humanMessage('工具跑完补一句：街角面馆是哪天')] })
  assert.equal(h.fetchFn.calls.length, callsBefore + 1)
  assert.equal(r2.decision.startsRequestSeries, true)
  assert.equal(r2.decision.messages.length, 2)
  assert.equal(r2.decision.messages[0].source.kind, 'user')
}))

test('T5 steering（step>1 有 fresh）：和 step1 一样退旧 + 检索 + 注入', withHarness('t5', { responder: distinctResponder }, async (h) => {
  const r1 = await h.runStep({ turn: 1, step: 1, fresh: [h.humanMessage('第一轮问牛肉面是哪天说的')] })
  const oldSeq = h.session.surfaceSeqsOfKind()[0]
  // 工具 step：不动
  await h.runStep({ turn: 1, step: 2, fresh: [] })
  assert.equal(h.session.visibleRecallMessages().length, 1)
  assert.equal(h.session.surface.nodes.includes(oldSeq), true)

  // steering：step 3 有 fresh 真人输入
  const steer = '先别管那个了，街角面馆到底在哪'
  const r3 = await h.runStep({ turn: 1, step: 3, fresh: [h.humanMessage(steer)] })
  assert.equal(h.fetchFn.calls.length, 2)
  assert.deepEqual(h.fetchFn.calls[1].json, { query: steer, top_n: 3 })
  assert.equal(r3.decision.startsRequestSeries, true)
  assert.equal(r3.decision.messages.length, 2)
  assert.equal(r3.decision.messages[1].source.kind, KIND)
  assert.ok(r3.decision.messages[1].content[0].text.includes('第2次召回的旧对话正文'))
  const tombs = h.session.appendLog.filter((e) => e.type === 'system/message')
  assert.equal(tombs.length, 1)
  assert.equal(tombs[0].data.turn, 1)
  assert.equal(tombs[0].data.step, 3, '墓碑 turn/step 用 steering 所在 step')
  assert.equal(h.session.surface.nodes.includes(oldSeq), false)
  const vis = h.session.visibleRecallMessages()
  assert.equal(vis.length, 1)
  assert.ok(vis[0].content[0].text.includes('第2次召回的旧对话正文'))
  const st = h.plugin.statusStore.get()
  assert.equal(st.turn, 1); assert.equal(st.step, 3); assert.equal(st.retired, 1)
}))

test('T6 多条遗留旧 recall：全部退、按 surface 顺序、别的插件消息不动', withHarness('t6', { responder: distinctResponder }, async (h) => {
  const legacy1 = makeInjectedMessage('遗留旧召回一', KIND, 'legacy-1')
  const legacy2 = makeInjectedMessage('遗留旧召回二', KIND, 'legacy-2')
  const other = makeInjectedMessage('别的插件的消息', 'dsh-world-history', 'other-1')
  const s1 = h.session.appendHostMessage(legacy1)
  const sOther = h.session.appendHostMessage(other)
  const s2 = h.session.appendHostMessage(legacy2)
  assert.equal(h.session.surfaceSeqsOfKind().length, 2)

  const r = await h.runStep({ turn: 9, step: 1, fresh: [h.humanMessage('多条遗留的时候来一句新人话')] })
  assert.equal(r.decision.startsRequestSeries, true)
  const tombs = h.session.appendLog.filter((e) => e.type === 'system/message')
  assert.equal(tombs.length, 2, '两条旧 recall 各写一条墓碑')
  assert.deepEqual(tombs.map((t) => t.opts.sourceEventSeqs[0]), [s1.seq, s2.seq], '按 surface 顺序（旧→新）逐条退')
  assert.equal(tombs[0].opts.surfaceOp.startSeq, s1.seq)
  assert.equal(tombs[1].opts.surfaceOp.startSeq, s2.seq)
  assert.equal(h.session.surface.nodes.includes(s1.seq), false)
  assert.equal(h.session.surface.nodes.includes(s2.seq), false)
  assert.equal(h.session.surface.nodes.includes(sOther.seq), true, '别的插件消息不动')
  const derived = h.session.deriveMessages()
  assert.equal(derived.some((m) => m.id === 'other-1'), true)
  assert.equal(derived.some((m) => m.id === 'legacy-1' || m.id === 'legacy-2'), false)
  const vis = h.session.visibleRecallMessages()
  assert.equal(vis.length, 1)
  assert.ok(vis[0].content[0].text.includes('第1次召回的旧对话正文'))
  const st = h.plugin.statusStore.get()
  assert.equal(st.retirePending, 2)
  assert.equal(st.retired, 2)
  assert.equal(st.retireFailed, 0)
}))

test('T7 seq 已被移出 surface（压缩/别人退掉）：静默跳过，不写墓碑不报错', withHarness('t7', { responder: distinctResponder }, async (h) => {
  await h.runStep({ turn: 1, step: 1, fresh: [h.humanMessage('第一轮问牛肉面是哪天说的')] })
  const oldSeq = h.session.surfaceSeqsOfKind()[0]
  // 只跑到 pre-step：旧 seq 记入 retiring
  const fresh2 = h.humanMessage('第二轮问街角面馆在哪里')
  const d2 = await h.preStep({ agent: { session: h.session }, turn: 2, step: 1, messages: [fresh2] })
  assert.equal(d2.startsRequestSeries, true)
  assert.deepEqual([...h.plugin.states.get(h.session).retiring], [oldSeq])
  // 模拟压缩：旧 recall 已不在 surface
  h.session.removeFromSurface(oldSeq)
  const before = h.session.appendLog.length
  const req = await h.request({ agent: { session: h.session }, turn: 2, step: 1 })
  assert.deepEqual(req.result, { model: 'mock-llm-config', nextCalled: 1 })
  assert.equal(h.session.appendLog.length, before, '不在 surface 的 seq 不写墓碑')
  assert.equal(h.plugin.states.get(h.session).retiring.size, 0, '静默从 retiring 删除')
  const st = h.plugin.statusStore.get()
  assert.equal(st.retired, 0)
  assert.equal(st.retireSkipped, 1)
  assert.equal(st.retireFailed, 0)
}))

test('T8 append 抛错：留在集合里，下个 request 重试成功；连续 3 次失败 warn 放弃', async () => {
  // 失败一次 → 重试成功
  {
    const h = createHarness({ tag: 't8-retry', fetchImpl: makeFetch((call, idx) => (idx === 0 ? jsonRes(okJson(3)) : jsonRes(okJson(0)))) })
    try {
      await h.runStep({ turn: 1, step: 1, fresh: [h.humanMessage('第一轮问牛肉面是哪天说的')] })
      const oldSeq = h.session.surfaceSeqsOfKind()[0]
      let fail = true
      h.session.appendHooks.push((type) => { if (type === 'system/message' && fail) throw new Error('disk busy') })
      const r2 = await h.runStep({ turn: 2, step: 1, fresh: [h.humanMessage('第二轮问街角面馆在哪里')] })
      assert.deepEqual(r2.req.result, { model: 'mock-llm-config' }, 'append 失败不阻断 next()，返回值原样')
      let st = h.plugin.statusStore.get()
      assert.equal(st.retired, 0)
      assert.equal(st.retireFailed, 1)
      assert.equal(h.session.appendLog.filter((e) => e.type === 'system/message').length, 0)
      assert.equal(h.plugin.states.get(h.session).retiring.has(oldSeq), true, '失败 seq 留在 retiring')
      assert.equal(h.session.surface.nodes.includes(oldSeq), true)
      assert.ok(h.ctx.logs.warn.some((l) => l.includes('retire failed') && l.includes('attempt=1')))

      // 同 step 重试 request：成功
      fail = false
      const retry = await h.request({ agent: { session: h.session }, turn: 2, step: 1 })
      assert.equal(retry.result.nextCalled, 1)
      const tombs = h.session.appendLog.filter((e) => e.type === 'system/message')
      assert.equal(tombs.length, 1)
      assert.deepEqual(tombs[0].opts.sourceEventSeqs, [oldSeq])
      assert.equal(h.plugin.states.get(h.session).retiring.size, 0)
      assert.equal(h.session.surface.nodes.includes(oldSeq), false)
      st = h.plugin.statusStore.get()
      assert.equal(st.retired, 1)
      assert.equal(st.retireFailed, 1)
      // 再一个 request：集合空 → no-op
      const after = h.session.appendLog.length
      await h.request({ agent: { session: h.session }, turn: 2, step: 1 })
      assert.equal(h.session.appendLog.length, after)
    } finally { h.cleanup() }
  }

  // 连续 3 次失败 → warn 后放弃
  {
    const h = createHarness({ tag: 't8-giveup', fetchImpl: makeFetch((call, idx) => (idx === 0 ? jsonRes(okJson(3)) : jsonRes(okJson(0)))) })
    try {
      await h.runStep({ turn: 1, step: 1, fresh: [h.humanMessage('第一轮问牛肉面是哪天说的')] })
      const oldSeq = h.session.surfaceSeqsOfKind()[0]
      let attempts = 0
      h.session.appendHooks.push((type) => { if (type === 'system/message') { attempts++; throw new Error('disk full') } })
      await h.runStep({ turn: 2, step: 1, fresh: [h.humanMessage('第二轮问街角面馆在哪里')] })
      assert.equal(attempts, 1)
      assert.equal(h.plugin.states.get(h.session).retiring.size, 1)
      await h.request({ agent: { session: h.session }, turn: 2, step: 1 })
      assert.equal(attempts, 2)
      assert.equal(h.plugin.states.get(h.session).retiring.size, 1)
      await h.request({ agent: { session: h.session }, turn: 2, step: 1 })
      assert.equal(attempts, 3, '第 3 次失败后放弃')
      assert.equal(h.plugin.states.get(h.session).retiring.size, 0, '放弃后移出集合')
      await h.request({ agent: { session: h.session }, turn: 2, step: 1 })
      assert.equal(attempts, 3, '放弃后不再尝试')
      const warns = h.ctx.logs.warn.join('\n')
      assert.equal((warns.match(/retire failed/g) || []).length, 2)
      assert.equal((warns.match(/retire give-up/g) || []).length, 1)
      const st = h.plugin.statusStore.get()
      assert.equal(st.retired, 0)
      assert.equal(st.retireFailed, 3)
      assert.equal(st.retireGivenUp, 1)
      assert.equal(h.session.surface.nodes.includes(oldSeq), true, '退化：旧 recall 留在 surface 等压缩收走')
    } finally { h.cleanup() }
  }
})

test('T9 同一 (turn,step) pre-step 重入：只处理一次（网关只调一次、不重复追加）', withHarness('t9', {}, async (h) => {
  const msg = h.humanMessage(QUERY_TEXT)
  const payload = { agent: { session: h.session }, turn: 3, step: 1, messages: [msg] }
  const base1 = { kind: 'enter', messages: [msg] }
  const d1 = await h.preStep(payload, base1)
  assert.equal(d1.messages.length, 2)
  assert.equal(h.fetchFn.calls.length, 1)
  const base2 = { kind: 'enter', messages: [msg] }
  const d2 = await h.preStep(payload, base2)
  assert.equal(d2, base2, '重入返回原 decision，不再追加')
  assert.equal(h.fetchFn.calls.length, 1, '网关只调一次')
  assert.equal(h.plugin.states.get(h.session).lastKey, '3:1')
}))

test('T10 子代理会话（origin=subagent）：不检索、不注入、不退旧、不记状态', withHarness('t10', { session: new MockSession({ header: { origin: 'subagent' } }) }, async (h) => {
  const r = await h.runStep({ turn: 1, step: 1, fresh: [h.humanMessage(QUERY_TEXT)] })
  assert.equal(h.fetchFn.calls.length, 0)
  assert.equal(r.decision.messages.length, 1)
  assert.equal(Object.hasOwn(r.decision, 'startsRequestSeries'), false)
  assert.equal(h.session.visibleRecallMessages().length, 0)
  assert.equal(h.plugin.statusStore.get(), null)
  assert.equal(h.session.appendLog.filter((e) => e.type === 'system/message').length, 0)
}))

test('T11 enabled=false：完全不请求不注入不退旧；热改回 true 后下一轮立即恢复', withHarness('t11', { hostConfig: { enabled: false } }, async (h) => {
  const r1 = await h.runStep({ turn: 1, step: 1, fresh: [h.humanMessage(QUERY_TEXT)] })
  assert.equal(h.fetchFn.calls.length, 0, '总开关关：不请求网关')
  assert.equal(r1.decision.messages.length, 1)
  assert.equal(Object.hasOwn(r1.decision, 'startsRequestSeries'), false)
  assert.equal(h.session.visibleRecallMessages().length, 0)
  assert.equal(h.session.appendLog.filter((e) => e.type === 'system/message').length, 0)
  let st = h.plugin.statusStore.get()
  assert.equal(st.reason, 'disabled')

  // 通过设置路由热改 enabled=true
  let res = await callRoute(h.route, { method: 'POST', body: JSON.stringify({ enabled: true }) })
  assert.equal(res.status, 200)
  assert.equal(res.json.config.enabled, true)
  assert.equal(h.plugin.cfg.enabled, true, 'live cfg 原地更新')

  const r2 = await h.runStep({ turn: 2, step: 1, fresh: [h.humanMessage(QUERY_TEXT)] })
  assert.equal(h.fetchFn.calls.length, 1)
  assert.equal(r2.decision.messages.length, 2)
  assert.equal(h.session.visibleRecallMessages().length, 1)
  assert.equal(h.plugin.statusStore.get().reason, 'hit')

  // 热关掉：新一轮不请求，也不退旧（旧 recall 仍可见）
  res = await callRoute(h.route, { method: 'POST', body: JSON.stringify({ enabled: false }) })
  assert.equal(res.status, 200)
  const oldSeq = h.session.surfaceSeqsOfKind()[0]
  const r3 = await h.runStep({ turn: 3, step: 1, fresh: [h.humanMessage('第三轮关掉总开关之后说的话')] })
  assert.equal(h.fetchFn.calls.length, 1, '关掉后不请求')
  assert.equal(r3.decision.messages.length, 1)
  assert.equal(h.session.surface.nodes.includes(oldSeq), true, '关掉后不退旧')
  assert.equal(h.session.visibleRecallMessages().length, 1)
  assert.equal(h.session.appendLog.filter((e) => e.type === 'system/message').length, 0)
  assert.equal(h.plugin.statusStore.get().reason, 'disabled')
}))

test('T12 retireEnabled=false：只追加不遮蔽（不设 retiring/startsRequestSeries/不写墓碑）；热开后退旧恢复', withHarness('t12', { hostConfig: { retireEnabled: false }, responder: distinctResponder }, async (h) => {
  const r1 = await h.runStep({ turn: 1, step: 1, fresh: [h.humanMessage('第一轮问牛肉面是哪天说的')] })
  assert.equal(r1.decision.messages.length, 2)
  assert.equal(Object.hasOwn(r1.decision, 'startsRequestSeries'), false)
  const r2 = await h.runStep({ turn: 2, step: 1, fresh: [h.humanMessage('第二轮问街角面馆在哪里')] })
  assert.equal(r2.decision.messages.length, 2, '命中后仍追加新 recall')
  assert.equal(Object.hasOwn(r2.decision, 'startsRequestSeries'), false, 'retireEnabled=false 不设 startsRequestSeries')
  assert.equal(h.plugin.states.get(h.session).retiring.size, 0, '不把旧 recall 放进 retiring')
  assert.equal(h.session.appendLog.filter((e) => e.type === 'system/message').length, 0, '不写墓碑')
  assert.equal(h.session.visibleRecallMessages().length, 2, '旧的仍在上下文里（语义取代，堆积代价）')
  assert.equal(h.session.surfaceSeqsOfKind().length, 2)
  let st = h.plugin.statusStore.get()
  assert.equal(st.reason, 'hit')
  assert.equal(st.retirePending, 0)
  assert.equal(st.retired, 0)

  const r3 = await h.runStep({ turn: 3, step: 1, fresh: [h.humanMessage('第三轮再问一句别的')] })
  assert.equal(r3.decision.messages.length, 2)
  assert.equal(h.session.visibleRecallMessages().length, 3)

  // 热开遮蔽：下一轮把 3 条遗留全部退掉，再追加新的
  const res = await callRoute(h.route, { method: 'POST', body: JSON.stringify({ retireEnabled: true }) })
  assert.equal(res.status, 200)
  assert.equal(h.plugin.cfg.retireEnabled, true)
  const r4 = await h.runStep({ turn: 4, step: 1, fresh: [h.humanMessage('第四轮打开遮蔽之后说的话')] })
  assert.equal(r4.decision.startsRequestSeries, true)
  assert.equal(h.session.appendLog.filter((e) => e.type === 'system/message').length, 3)
  const vis = h.session.visibleRecallMessages()
  assert.equal(vis.length, 1, '旧 3 条退掉，只剩最新一条')
  assert.ok(vis[0].content[0].text.includes('第4次召回的旧对话正文'))
  st = h.plugin.statusStore.get()
  assert.equal(st.retirePending, 3)
  assert.equal(st.retired, 3)
}))

test('T13 宿主 llm 工厂不可用 / 返回缺 id 的消息：不注入且明确报错，不手写缺 id 消息', async () => {
  // 没有 llm
  {
    const h = createHarness({ tag: 't13-nollm', llm: null })
    try {
      const r = await h.runStep({ turn: 1, step: 1, fresh: [h.humanMessage(QUERY_TEXT)] })
      assert.equal(h.fetchFn.calls.length, 0, '没有 llm 时不请求网关')
      assert.equal(r.decision.messages.length, 1)
      assert.equal(h.session.visibleRecallMessages().length, 0)
      const st = h.plugin.statusStore.get()
      assert.equal(st.reason, 'error')
      assert.equal(st.detail, 'llm-unavailable')
      assert.ok(h.ctx.logs.warn.join('\n').includes('@deepseek-ai/dsh-llm 不可用'))
    } finally { h.cleanup() }
  }
  // 坏的 createUserMessage：返回没有 id 的对象
  {
    const h = createHarness({ tag: 't13-bad', llm: createBrokenLlm() })
    try {
      const r = await h.runStep({ turn: 1, step: 1, fresh: [h.humanMessage(QUERY_TEXT)] })
      assert.equal(h.fetchFn.calls.length, 1, '网关查了')
      assert.equal(r.decision.messages.length, 1, '缺 id 的消息不能进 decision')
      assert.equal(h.session.visibleRecallMessages().length, 0)
      assert.equal(h.session.appendLog.filter((e) => e.type === 'system/message').length, 0)
      const st = h.plugin.statusStore.get()
      assert.equal(st.reason, 'error')
      assert.equal(st.detail, 'message-factory')
      assert.ok(h.ctx.logs.warn.join('\n').includes('message-factory'))
    } finally { h.cleanup() }
  }
})

test('T14 degraded=true 但仍有命中：可注入并记录 degraded', withHarness('t14', { responder: () => jsonRes(okJson(2, { degraded: true })) }, async (h) => {
  const r = await h.runStep({ turn: 1, step: 1, fresh: [h.humanMessage(QUERY_TEXT)] })
  assert.equal(r.decision.messages.length, 2)
  const st = h.plugin.statusStore.get()
  assert.equal(st.reason, 'hit')
  assert.equal(st.degraded, true)
  assert.equal(st.detail, 'degraded')
  assert.equal(st.kept, 2)
}))

test('T15 热生效：POST topN=5 → 下一次请求 body.top_n=5；maxChars 调小/调大 → 注入总长与块数随之变化', withHarness('t15', {}, async (h) => {
  // 固定 5 条各约 100 字的结果
  const five = Array.from({ length: 5 }, (_, i) => ({ chunk_id: 'c' + i, doc_id: 'd' + i, date: '2026-12-17', speaker: 'mixed', text: '第' + i + '块' + '甲'.repeat(80) + '完' }))
  h.fetchFn.calls.length = 0
  // 替换默认 responder 不方便，改为新建专用 harness
  h.cleanup()

  const h2 = createHarness({ tag: 't15b', responder: () => jsonRes({ results: five, matched: 5, weak: false, degraded: false }) })
  try {
    let res = await callRoute(h2.route, { method: 'POST', body: JSON.stringify({ topN: 5 }) })
    assert.equal(res.status, 200)
    assert.equal(res.json.config.topN, 5)
    const r1 = await h2.runStep({ turn: 1, step: 1, fresh: [h2.humanMessage('第一轮热改 topN 的测试话')] })
    assert.equal(h2.fetchFn.calls[0].json.top_n, 5, '热路径立即用 topN=5 请求网关')
    assert.equal(r1.decision.messages.length, 2)
    const t1 = r1.decision.messages[1].content[0].text
    assert.ok(t1.length <= 1600)
    const keptAt1600 = h2.plugin.statusStore.get().kept
    assert.ok(keptAt1600 >= 1 && keptAt1600 <= 5)

    // maxChars 热改小到 300
    res = await callRoute(h2.route, { method: 'POST', body: JSON.stringify({ maxChars: 300 }) })
    assert.equal(res.status, 200)
    assert.equal(res.json.config.maxChars, 300)
    const r2 = await h2.runStep({ turn: 2, step: 1, fresh: [h2.humanMessage('第二轮热改 maxChars 变小的话')] })
    const t2 = r2.decision.messages[1].content[0].text
    assert.ok(t2.length <= 300, '热改小后注入总长 ≤300，实际 ' + t2.length)
    const stSmall = h2.plugin.statusStore.get()
    assert.ok(stSmall.kept < keptAt1600, '预算小了，装下的块更少')

    // maxChars 热改大到 2400
    res = await callRoute(h2.route, { method: 'POST', body: JSON.stringify({ maxChars: 2400 }) })
    assert.equal(res.status, 200)
    const r3 = await h2.runStep({ turn: 3, step: 1, fresh: [h2.humanMessage('第三轮热改 maxChars 变大的话')] })
    const t3 = r3.decision.messages[1].content[0].text
    assert.ok(t3.length <= 2400)
    const stBig = h2.plugin.statusStore.get()
    assert.ok(stBig.kept > stSmall.kept, '预算大了，能多放块')
    assert.equal(stBig.kept, 5, '2400 预算能放下 5 块')
    assert.equal(h2.fetchFn.calls.length, 3)
  } finally { h2.cleanup() }
}))

test('T16 非 enter decision（skip/reject）：原样返回，不检索不注入', withHarness('t16', {}, async (h) => {
  const msg = h.humanMessage(QUERY_TEXT)
  for (const base of [{ kind: 'skip', reason: 'x' }, { kind: 'reject', reason: 'y', messages: [] }]) {
    const d = await h.preStep({ agent: { session: h.session }, turn: 1, step: 1, messages: [msg] }, base)
    assert.equal(d, base)
  }
  assert.equal(h.fetchFn.calls.length, 0)
  assert.equal(h.plugin.statusStore.get(), null)
  assert.equal(h.session.appendLog.length, 0)
}))

test('T17 next() 自己抛错：pre-step 不吞宿主错误；request 的墓碑已在 next 之前落盘', withHarness('t17', { responder: distinctResponder }, async (h) => {
  const msg = h.humanMessage(QUERY_TEXT)
  await assert.rejects(
    () => runWaterfall(h.ctx, 'agent/pre-step', { agent: { session: h.session }, turn: 1, step: 1, messages: [msg] }, () => { throw new Error('host-boom') }),
    /host-boom/,
  )
  assert.equal(h.fetchFn.calls.length, 0)

  // 第 1 轮正常
  await h.runStep({ turn: 1, step: 1, fresh: [h.humanMessage('第一轮问牛肉面是哪天说的')] })
  const oldSeq = h.session.surfaceSeqsOfKind()[0]
  // 第 2 轮：pre-step 正常记旧；request 的 next 抛错
  const fresh2 = h.humanMessage('第二轮问街角面馆在哪里')
  const d2 = await h.preStep({ agent: { session: h.session }, turn: 2, step: 1, messages: [fresh2] })
  assert.equal(d2.startsRequestSeries, true)
  await assert.rejects(
    () => runWaterfall(h.ctx, 'agent/request', { agent: { session: h.session }, turn: 2, step: 1 }, () => { throw new Error('request-boom') }),
    /request-boom/,
  )
  assert.equal(h.session.appendLog.filter((e) => e.type === 'system/message').length, 1, 'next 抛错前 flush 已落盘')
  assert.equal(h.session.surface.nodes.includes(oldSeq), false)
}))

test('T18 status 形状与脱敏：必含字段齐全，不含 query/正文/token；debug 日志也不泄露', withHarness('t18', { hostConfig: { debug: true } }, async (h) => {
  await h.runStep({ turn: 1, step: 1, fresh: [h.humanMessage(QUERY_TEXT)] })
  const st = h.plugin.statusStore.get()
  for (const key of ['at', 'turn', 'step', 'ms', 'http', 'results', 'matched', 'weak', 'degraded', 'kept', 'dropped', 'usedChars', 'retirePending', 'retired', 'retireFailed', 'retireSkipped', 'retireGivenUp', 'reason', 'detail']) {
    assert.ok(Object.hasOwn(st, key), 'status 缺字段 ' + key)
  }
  const stText = JSON.stringify(st)
  assertNoSecrets(stText)
  assertNoSecrets(allLogs(h))
  assert.ok(h.ctx.logs.debug.length > 0, 'debug=true 时应多打一行脱敏的调试日志')
  assert.ok(h.ctx.logs.debug.join('\n').includes('qchars='))
  // 可序列化（GET 返回用）
  assert.deepEqual(JSON.parse(stText), st)
  // 拷贝隔离：外部改拷贝不影响内部
  st.reason = 'hacked'
  assert.equal(h.plugin.statusStore.get().reason, 'hit')
}))
