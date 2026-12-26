// 「最近一次召回」状态：只含数字/固定短词，绝不含查询原文、召回正文或 token。
// 面板 GET 读到的就是这个对象的浅拷贝。

export function createStatusStore() {
  let last = null
  return {
    /** 给设置页/GET 用：浅拷贝；从没触发过返回 null。 */
    get() { return last ? { ...last } : null },
    /** 内部持有引用，供 flush 时累加退旧计数。 */
    current() { return last },
    set(next) {
      last = {
        at: String(next.at ?? ''),
        turn: Number.isFinite(next.turn) ? next.turn : -1,
        step: Number.isFinite(next.step) ? next.step : -1,
        ms: Math.max(0, Math.round(Number(next.ms) || 0)),
        http: Number.isFinite(next.http) ? next.http : 0,
        results: Math.max(0, Math.round(Number(next.results) || 0)),
        matched: Number.isFinite(next.matched) ? next.matched : 0,
        weak: next.weak === true,
        degraded: next.degraded === true,
        kept: Math.max(0, Math.round(Number(next.kept) || 0)),
        dropped: Math.max(0, Math.round(Number(next.dropped) || 0)),
        usedChars: Math.max(0, Math.round(Number(next.usedChars) || 0)),
        retirePending: Math.max(0, Math.round(Number(next.retirePending) || 0)),
        retired: Math.max(0, Math.round(Number(next.retired) || 0)),
        retireFailed: Math.max(0, Math.round(Number(next.retireFailed) || 0)),
        retireSkipped: Math.max(0, Math.round(Number(next.retireSkipped) || 0)),
        retireGivenUp: Math.max(0, Math.round(Number(next.retireGivenUp) || 0)),
        reason: String(next.reason ?? 'error'),
        detail: next.detail == null ? null : String(next.detail),
      }
      return last
    },
    /** 只接受对象补丁（数值字段可直接覆盖）；没有历史记录时忽略。 */
    update(patch) {
      if (!last || !patch || typeof patch !== 'object') return
      for (const k of Object.keys(patch)) {
        if (typeof patch[k] === 'number' && Number.isFinite(patch[k])) last[k] = patch[k]
      }
    },
    reset() { last = null },
  }
}

/** 一行日志：只有数字与固定词，没有 query 原文、召回正文、token。 */
export function formatLogLine(s) {
  return `[xike-reflex-memory] turn=${s.turn} step=${s.step} reason=${s.reason}`
    + `${s.detail ? ' detail=' + s.detail : ''} qchars=${s.qchars ?? 0} ms=${s.ms} http=${s.http}`
    + ` results=${s.results} matched=${s.matched} weak=${s.weak} degraded=${s.degraded}`
    + ` kept=${s.kept} dropped=${s.dropped} usedChars=${s.usedChars}`
    + ` retirePending=${s.retirePending} retired=${s.retired} retireFailed=${s.retireFailed}`
}
