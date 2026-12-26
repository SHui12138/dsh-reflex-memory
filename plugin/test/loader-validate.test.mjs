// 合成事件加载校验（规则模拟级）。
// 重要：这里不是宿主真实的 dsh-session 加载器（它在 app.asar 里，隔离目录 import 不到），
// 而是按只读查到的 validation.ts / surface.ts 规则写的校验器，用来验证插件产出的事件形状
// 没有缺 id、role/source 不对、turn/step 不匹配 open step、surfaceOp 非法、sourceEventSeqs 不覆盖等问题。
// 真实加载器重放 → 未实跑，需上线前在测试会话验（测试报告里如实写明）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { KIND } from '../lib/constants.mjs'
import { createHarness, jsonRes } from './helpers/harness.mjs'

function validateSyntheticLog(events) {
  const errors = []
  const warnings = []
  const open = { turn: null, step: null }
  const surface = []
  const isMsg = new Set(['user/message', 'system/message', 'developer/message', 'assistant/message'])

  for (const ev of events) {
    if (ev.type === 'turn/start') { open.turn = ev.data?.turn ?? null; open.step = null }
    else if (ev.type === 'step/start') {
      if (open.turn !== ev.data?.turn) errors.push(`seq ${ev.seq}: step/start turn mismatch`)
      open.step = ev.data?.step ?? null
    } else if (ev.type === 'step/end') {
      if (open.step !== ev.data?.step) errors.push(`seq ${ev.seq}: step/end step mismatch`)
      open.step = null
    } else if (ev.type === 'turn/end') { open.turn = null; open.step = null }

    if (isMsg.has(ev.type)) {
      const isUser = ev.type === 'user/message'
      const msg = isUser ? ev.data : ev.data?.message
      if (!msg || typeof msg.id !== 'string' || msg.id === '') errors.push(`seq ${ev.seq}: lacks an identified message`)
      const expectedRole = isUser ? 'user' : ev.type.split('/')[0]
      if (msg && msg.role !== expectedRole) errors.push(`seq ${ev.seq}: message must have role "${expectedRole}"`)
      if (msg && (typeof msg.source?.kind !== 'string' || msg.source.kind === '')) errors.push(`seq ${ev.seq}: message has invalid source`)
      if (msg && !Array.isArray(msg.content)) errors.push(`seq ${ev.seq}: message has invalid content`)
      if (ev.type === 'system/message') {
        if (!Number.isSafeInteger(open.turn) || !Number.isSafeInteger(open.step)
          || ev.data?.turn !== open.turn || ev.data?.step !== open.step) {
          errors.push(`seq ${ev.seq}: system/message does not match an open turn and step (data ${ev.data?.turn}/${ev.data?.step}, open ${open.turn}/${open.step})`)
        }
        if (msg?.source?.kind !== 'system-prompt') errors.push(`seq ${ev.seq}: system/message must have system-prompt source`)
        if (msg?.source?.sections === undefined) {
          warnings.push(`seq ${ev.seq}: system/message source.sections undefined → 0.3+ 会标记整段 system prompt 重建`)
        } else if (!Array.isArray(msg.source.sections)) {
          errors.push(`seq ${ev.seq}: invalid system section attribution`)
        } else {
          if (msg.content.some((b) => !b || b.type !== 'text' || typeof b.text !== 'string')) {
            errors.push(`seq ${ev.seq}: invalid system section attribution (content)`)
          }
          for (const sec of msg.source.sections) {
            if (typeof sec !== 'object' || sec === null || typeof sec.name !== 'string' || !sec.name) errors.push(`seq ${ev.seq}: invalid system section attribution`)
            else if (sec.state !== 'active' && sec.state !== 'retired') errors.push(`seq ${ev.seq}: invalid system section attribution (state)`)
            else if (sec.state === 'active' && (typeof sec.order !== 'number' || !Number.isFinite(sec.order))) errors.push(`seq ${ev.seq}: invalid system section attribution (order)`)
          }
        }
      }
    }

    if (ev.surfaceOp !== undefined) {
      const op = ev.surfaceOp
      if (op?.op === 'append') {
        surface.push(ev.seq)
      } else if (op?.op === 'replace') {
        const keys = Object.keys(op)
        const shapeOk = keys.length === 3 && ['op', 'startSeq', 'endSeq'].every((k) => Object.hasOwn(op, k))
          && Number.isSafeInteger(op.startSeq) && Number.isSafeInteger(op.endSeq) && op.startSeq >= 0 && op.endSeq >= 0
        if (!shapeOk) {
          errors.push(`seq ${ev.seq}: invalid replace surfaceOp ${JSON.stringify(op)}`)
        } else {
          const i = surface.indexOf(op.startSeq)
          const j = surface.indexOf(op.endSeq)
          if (i === -1 || j === -1 || j < i) {
            errors.push(`seq ${ev.seq}: replace range not on surface`)
          } else {
            const shadowed = surface.slice(i, j + 1)
            const src = ev.sourceEventSeqs
            if (!Array.isArray(src) || src.length === 0 || new Set(src).size !== src.length || src.some((s) => !Number.isSafeInteger(s) || s >= ev.seq)) {
              errors.push(`seq ${ev.seq}: invalid sourceEventSeqs`)
            } else if (!shadowed.every((s) => src.includes(s))) {
              errors.push(`seq ${ev.seq}: sourceEventSeqs 未覆盖全部被遮蔽节点`)
            }
            surface.splice(i, j - i + 1, ev.seq)
          }
        }
      } else {
        errors.push(`seq ${ev.seq}: unknown surfaceOp`)
      }
    }
  }
  return { errors, warnings, surface }
}

function projectDerived(events, surface) {
  const bySeq = new Map(events.map((e) => [e.seq, e]))
  const out = []
  for (const seq of surface) {
    const ev = bySeq.get(seq)
    if (!ev) continue
    if (ev.type === 'user/message') out.push(ev.data)
    else if (ev.type === 'system/message' || ev.type === 'developer/message' || ev.type === 'assistant/message') {
      const msg = ev.data?.message
      if (msg && Array.isArray(msg.content) && msg.content.length > 0) out.push(msg)
    }
  }
  return out
}

function buildLog(h) {
  const evs = h.session.events
  // mock 事件顺序（对齐真实宿主）：turn1 fresh1, recall1；turn2 tombstone(replace recall1) 先于本轮 decision.messages，然后 fresh2, recall2
  assert.equal(evs.length, 5)
  const humans = evs.filter((e) => e.type === 'user/message' && e.data.source.kind === 'user')
  const recalls = evs.filter((e) => e.type === 'user/message' && e.data.source.kind === KIND)
  const tombs = evs.filter((e) => e.type === 'system/message')
  assert.equal(humans.length, 2)
  assert.equal(recalls.length, 2)
  assert.equal(tombs.length, 1)
  assert.deepEqual(evs.map((e) => e.type), ['user/message', 'user/message', 'system/message', 'user/message', 'user/message'])
  assert.deepEqual(evs.map((e) => (e.type === 'user/message' ? e.data.source.kind : e.type)), ['user', KIND, 'system/message', 'user', KIND])

  const fresh1 = humans[0].data
  const fresh2 = humans[1].data
  const recall1 = recalls[0].data
  const recall2 = recalls[1].data
  const tombData = tombs[0].data

  const log = []
  let seq = 0
  const push = (type, data, extra = {}) => { const ev = { seq: seq++, type, data, ...extra }; log.push(ev); return ev }
  push('turn/start', { turn: 1 })
  push('step/start', { turn: 1, step: 1 })
  const eFresh1 = push('user/message', fresh1, { surfaceOp: { op: 'append' } })
  const eRecall1 = push('user/message', recall1, { surfaceOp: { op: 'append' } })
  push('step/end', { turn: 1, step: 1 })
  push('turn/end', { turn: 1 })
  push('turn/start', { turn: 2 })
  push('step/start', { turn: 2, step: 1 })
  const eTomb = push('system/message', tombData, {
    surfaceOp: { op: 'replace', startSeq: eRecall1.seq, endSeq: eRecall1.seq },
    sourceEventSeqs: [eRecall1.seq],
  })
  const eFresh2 = push('user/message', fresh2, { surfaceOp: { op: 'append' } })
  const eRecall2 = push('user/message', recall2, { surfaceOp: { op: 'append' } })
  push('step/end', { turn: 2, step: 1 })
  push('turn/end', { turn: 2 })
  return { log, eFresh1, eRecall1, eTomb, eFresh2, eRecall2 }
}

function responder(call, idx) {
  return jsonRes({
    results: [{ chunk_id: 'c' + idx, doc_id: 'd', date: '2026-12-17', speaker: 'mixed', text: '第' + (idx + 1) + '次旧对话' }],
    matched: 1, weak: false, degraded: false,
  })
}

test('loader-1 合成日志（turn1 追加 → turn2 墓碑 replace + 新 recall）过规则校验：无缺 id / 非法 surfaceOp / open-step 违规', async () => {
  const h = createHarness({ tag: 'loader', responder })
  try {
    await h.runStep({ turn: 1, step: 1, fresh: [h.humanMessage('第一轮问牛肉面是哪天说的')] })
    await h.runStep({ turn: 2, step: 1, fresh: [h.humanMessage('第二轮问街角面馆在哪里')] })
    const { log, eTomb, eRecall1, eFresh1, eFresh2, eRecall2 } = buildLog(h)

    const v = validateSyntheticLog(log)
    assert.deepEqual(v.errors, [], '不应有校验错误')
    assert.deepEqual(v.warnings, [], '不应有 sections undefined 等警告')
    assert.deepEqual(v.surface, [eFresh1.seq, eTomb.seq, eFresh2.seq, eRecall2.seq])
    const derived = projectDerived(log, v.surface)
    assert.deepEqual(derived.map((m) => m.id), [eFresh1.data.id, eFresh2.data.id, eRecall2.data.id], '旧 recall 从派生可见历史消失；墓碑不可见')
    assert.equal(derived.some((m) => m.id === eRecall1.data.id), false)
    assert.equal(derived.some((m) => m.role === 'system'), false)

    // 负样本 1：缺 id → 必须被抓到
    const noId = structuredClone(log)
    noId.find((e) => e.seq === eRecall2.seq).data.id = ''
    assert.ok(validateSyntheticLog(noId).errors.some((e) => e.includes('lacks an identified message')))

    // 负样本 2：墓碑 turn/step 与 open step 不匹配 → 必须被抓到
    const wrongStep = structuredClone(log)
    wrongStep.find((e) => e.seq === eTomb.seq).data.turn = 1
    assert.ok(validateSyntheticLog(wrongStep).errors.some((e) => e.includes('does not match an open turn and step')))

    // 负样本 3：surfaceOp 多一个键 → invalid replace surfaceOp
    const extraKey = structuredClone(log)
    extraKey.find((e) => e.seq === eTomb.seq).surfaceOp.note = 'x'
    assert.ok(validateSyntheticLog(extraKey).errors.some((e) => e.includes('invalid replace surfaceOp')))

    // 负样本 4：sourceEventSeqs 为空 → 报错
    const noSrc = structuredClone(log)
    noSrc.find((e) => e.seq === eTomb.seq).sourceEventSeqs = []
    assert.ok(validateSyntheticLog(noSrc).errors.some((e) => e.includes('sourceEventSeqs')))

    // 负样本 5：sections 省略 → 规则校验给出「会触发整段重建」警告（我们实际写的是 []）
    const noSections = structuredClone(log)
    delete noSections.find((e) => e.seq === eTomb.seq).data.message.source.sections
    assert.ok(validateSyntheticLog(noSections).warnings.some((w) => w.includes('sections undefined')))
    // 正样本的墓碑确实是 sections: []
    assert.deepEqual(eTomb.data.message.source.sections, [])
    assert.deepEqual(eTomb.data.message.content, [])

    // 负样本 6：replace 的 seq 不在 surface → 报错
    const offSurface = structuredClone(log)
    offSurface.find((e) => e.seq === eTomb.seq).surfaceOp.startSeq = 999
    assert.ok(validateSyntheticLog(offSurface).errors.some((e) => e.includes('replace range not on surface')))
  } finally { h.cleanup() }
})
