// 退旧：扫描 live surface 上的旧 recall，并在 open step 的 agent/request 里写空 system 墓碑。
// 绝不在 pre-step 里调用 session.append('system/message', ...)。
import { KIND, RETIRE_MAX_ATTEMPTS } from './constants.mjs'

/** 扫当前活着的 surface：type==='user/message' 且 source.kind===KIND 的 seq（按 surface 顺序，旧→新）。 */
export function scanLiveRecallSeqs(session, kind = KIND) {
  const out = []
  const nodes = session?.surface?.nodes
  if (!nodes || typeof nodes[Symbol.iterator] !== 'function') return out
  for (const seq of nodes) {
    let ev
    try { ev = session.eventAt(seq) } catch { continue }
    if (ev?.type === 'user/message' && ev.data?.source?.kind === kind) out.push(seq)
  }
  return out
}

/** 造一条空 system 墓碑：role system、content []、source {kind:'system-prompt', sections: []}。 */
export function makeTombstone(llm) {
  if (!llm || typeof llm.createMessage !== 'function') throw new Error('createMessage unavailable')
  const msg = llm.createMessage({
    role: 'system',
    content: [],
    source: { kind: 'system-prompt', sections: [] },
  })
  if (!msg || typeof msg !== 'object') throw new Error('createMessage returned invalid message')
  if (typeof msg.id !== 'string' || msg.id === '') throw new Error('createMessage returned message without id')
  if (msg.role !== 'system') throw new Error('tombstone role must be system')
  if (!Array.isArray(msg.content) || msg.content.length !== 0) throw new Error('tombstone content must be []')
  if (msg.source?.kind !== 'system-prompt') throw new Error('tombstone source.kind must be system-prompt')
  if (!Array.isArray(msg.source?.sections) || msg.source.sections.length !== 0) throw new Error('tombstone source.sections must be []')
  return msg
}

function errText(e) {
  const s = String((e && e.message) || e || '')
  return s.length > 200 ? s.slice(0, 200) + '…' : s
}

/**
 * flush 一个 session 的 retiring 集合。只吞自家异常，不向宿主抛。
 * - seq 已不在 surface 或已不是我们的 user/message → 静默删（skipped）。
 * - append 抛错 → 留在集合里，attempts+1；达到 maxAttempts 后 warn 并放弃该 seq（givenUp）。
 * - turn/step 非法（不在 open step）→ 本次不动集合，等下一个 request。
 * @returns {{ retired:number, failed:number, skipped:number, givenUp:number }}
 */
export function flushRetiring({ session, state, turn, step, llm, logger, kind = KIND, maxAttempts = RETIRE_MAX_ATTEMPTS }) {
  const result = { retired: 0, failed: 0, skipped: 0, givenUp: 0 }
  if (!session || !state?.retiring || state.retiring.size === 0) return result
  if (!Number.isSafeInteger(turn) || turn <= 0 || !Number.isSafeInteger(step) || step <= 0) return result
  if (typeof session.append !== 'function' || typeof session.eventAt !== 'function') return result

  const limit = Math.max(1, Math.floor(Number(maxAttempts) || RETIRE_MAX_ATTEMPTS))
  const warn = (msg) => { try { if (typeof logger?.warn === 'function') logger.warn(msg) } catch { /* ignore */ } }

  for (const seq of [...state.retiring]) {
    try {
      const nodes = session.surface?.nodes
      if (!nodes || typeof nodes.includes !== 'function' || !nodes.includes(seq)) {
        state.retiring.delete(seq)
        state.attempts?.delete?.(seq)
        result.skipped++
        continue
      }
      const ev = session.eventAt(seq)
      if (ev?.type !== 'user/message' || ev.data?.source?.kind !== kind) {
        state.retiring.delete(seq)
        state.attempts?.delete?.(seq)
        result.skipped++
        continue
      }

      const message = makeTombstone(llm)
      session.append(
        'system/message',
        { turn, step, message },
        { surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq }, sourceEventSeqs: [seq] },
      )
      state.retiring.delete(seq)
      state.attempts?.delete?.(seq)
      result.retired++
    } catch (e) {
      result.failed++
      const attempts = (state.attempts?.get(seq) ?? 0) + 1
      if (state.attempts) state.attempts.set(seq, attempts)
      if (attempts >= limit) {
        state.retiring.delete(seq)
        state.attempts?.delete?.(seq)
        result.givenUp++
        warn(`[xike-reflex-memory] retire give-up seq=${seq} attempts=${attempts} err=${errText(e)}`)
      } else {
        warn(`[xike-reflex-memory] retire failed seq=${seq} attempt=${attempts} err=${errText(e)}`)
      }
    }
  }
  return result
}
