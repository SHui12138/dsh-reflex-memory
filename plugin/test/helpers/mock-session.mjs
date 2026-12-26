// mock session：形状对齐宿主 Session 的 surface.nodes / eventAt(seq) / append(type,data,opts)。
// surfaceOp 支持 append 与单点/区间 replace（把旧节点 splice 成新 seq），deriveMessages 按
// dsh-session/src/surface.ts 的规则投影：user/message 永远返回 data；空 content 的
// system/developer/assistant 返回 null（模型不可见）。
import { randomUUID } from 'node:crypto'
import { KIND } from '../../lib/constants.mjs'

export class MockSession {
  constructor({ header = { origin: 'user' }, id = 'mock-session' } = {}) {
    this.id = id
    this.header = header
    this.events = []
    this.surface = { nodes: [] }
    this.appendLog = []
    this.appendHooks = [] // (type, data, opts, session) => void；可 throw 模拟写失败
    this.seq = 0
  }

  append(type, data, opts = {}) {
    for (const hook of [...this.appendHooks]) hook(type, data, opts, this)
    const seq = this.events.length
    const ev = { seq, type, data }
    if (opts.surfaceOp !== undefined) ev.surfaceOp = opts.surfaceOp
    if (opts.sourceEventSeqs !== undefined) ev.sourceEventSeqs = opts.sourceEventSeqs
    this.events.push(ev)

    const op = opts.surfaceOp
    if (op?.op === 'append') {
      this.surface.nodes.push(seq)
    } else if (op?.op === 'replace') {
      const i = this.surface.nodes.indexOf(op.startSeq)
      const j = this.surface.nodes.indexOf(op.endSeq)
      if (i === -1 || j === -1 || j < i) throw new Error(`invalid replace: seq ${op.startSeq}..${op.endSeq} not on surface`)
      this.surface.nodes.splice(i, j - i + 1, seq)
    }
    this.appendLog.push({ seq, type, data, opts })
    this.seq = this.events.length
    return ev
  }

  eventAt(seq) { return this.events[seq] }

  deriveMessages() {
    const out = []
    for (const seq of this.surface.nodes) {
      const ev = this.events[seq]
      if (!ev) continue
      if (ev.type === 'user/message') out.push(ev.data)
      else if (ev.type === 'system/message' || ev.type === 'developer/message' || ev.type === 'assistant/message') {
        const msg = ev.data?.message
        if (msg && Array.isArray(msg.content) && msg.content.length > 0) out.push(msg)
      } else if (ev.type === 'tool/result') {
        if (ev.data?.message) out.push(ev.data.message)
      }
    }
    return out
  }

  visibleRecallMessages(kind = KIND) { return this.deriveMessages().filter((m) => m.source?.kind === kind) }
  visibleRecallTexts(kind = KIND) {
    return this.visibleRecallMessages(kind).flatMap((m) => m.content.filter((b) => b.type === 'text').map((b) => b.text))
  }
  surfaceSeqsOfKind(kind = KIND) {
    return this.surface.nodes.filter((s) => {
      const e = this.events[s]
      return e?.type === 'user/message' && e.data?.source?.kind === kind
    })
  }
  appendHostMessage(message) { return this.append('user/message', message, { surfaceOp: { op: 'append' } }) }
  removeFromSurface(seq) {
    const i = this.surface.nodes.indexOf(seq)
    if (i !== -1) this.surface.nodes.splice(i, 1)
  }
}

export function makeUserMessage(text, id = 'u-' + randomUUID()) {
  return { id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } }
}

export function makeInjectedMessage(text, kind, id = 'inj-' + randomUUID()) {
  return { id, role: 'user', content: [{ type: 'text', text }], source: { kind, form: 'snapshot' } }
}
