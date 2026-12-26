// 反射式记忆核心：pre-step（检索+追加）+ agent/request（flush 墓碑）+ 配置路由。
// 本模块不直接 import 宿主包：llm / fetch / 时钟 / logger 都可注入，便于隔离沙箱测试。
import { KIND, RETIRE_MAX_ATTEMPTS, CONFIG_ROUTE_PATH } from './constants.mjs'
import { createConfigStore } from './config.mjs'
import { buildQuery } from './query.mjs'
import { searchGateway } from './gateway.mjs'
import { renderRecall } from './render.mjs'
import { scanLiveRecallSeqs, flushRetiring } from './retire.mjs'
import { createStatusStore, formatLogLine } from './status.mjs'
import { makeConfigHandler } from './settings-http.mjs'
import { makeBackendConfigHandler, BACKEND_CONFIG_ROUTE_PATH } from './backend-config.mjs'

function errText(e) {
  const s = String((e && e.message) || e || '')
  return s.length > 200 ? s.slice(0, 200) + '…' : s
}

/**
 * @param {object} options
 * @param {object} options.ctx              Cordis ctx（或测试 mock）：on / logger / webServer / effect
 * @param {object} [options.hostConfig]     cordis.patch 下发的宿主 config
 * @param {string} options.configPath       用户 GUI 配置落盘路径（测试时指向临时目录）
 * @param {object} [options.llm]            { createUserMessage, createMessage }；生产由 index.mjs 动态解析
 * @param {Error}  [options.llmError]       解析失败时的错误（仅用于日志提示）
 * @param {Function} [options.fetchImpl]    fetch 实现（默认 globalThis.fetch）
 * @param {object} [options.logger]         默认 ctx.logger
 * @param {Function} [options.now]
 * @param {Function} [options.isoTimestamp]
 * @param {number} [options.maxRetireAttempts]
 */
export function createReflexPlugin(options = {}) {
  const {
    ctx,
    hostConfig,
    configPath,
    llm = null,
    llmError = null,
    fetchImpl,
    logger = ctx?.logger,
    now = () => Date.now(),
    isoTimestamp = () => new Date().toISOString(),
    maxRetireAttempts = RETIRE_MAX_ATTEMPTS,
  } = options

  const store = createConfigStore({ hostConfig, configPath })
  const cfg = store.cfg // live 对象：patch 成功后原地更新
  const states = new WeakMap()
  const statusStore = createStatusStore()
  let routeHandler = null
  let backendRouteHandler = null

  function log(level, msg) {
    try {
      const fn = logger && logger[level]
      if (typeof fn === 'function') fn.call(logger, msg)
    } catch { /* 日志失败不影响主流程 */ }
  }

  function stateOf(session) {
    let st = states.get(session)
    if (!st) {
      st = { retiring: new Set(), attempts: new Map(), lastKey: null }
      states.set(session, st)
    }
    return st
  }

  /**
   * agent/pre-step 的业务部分。返回（可能是浅拷贝的）decision；永不抛自家异常。
   * 调用方已先 await next()。
   */
  async function handlePreStep(payload, decision) {
    if (decision?.kind !== 'enter') return decision
    const session = payload?.agent?.session
    if (!session) return decision

    // 只认本轮新 claim 的真人输入：source.kind === 'user'。不从 decision.messages 里捞。
    const rawMessages = Array.isArray(payload?.messages) ? payload.messages : []
    const fresh = rawMessages.filter((m) => m?.source?.kind === 'user')
    if (fresh.length === 0) return decision // 纯工具 step / 只有注入：完全不碰状态

    // 子代理会话跳过
    if (session.header?.origin === 'subagent') return decision

    // 宿主已经 abort：不启动任何工作，也不占用 lastKey
    if (payload.signal?.aborted) return decision

    const st = stateOf(session)
    const turn = Number.isSafeInteger(payload.turn) ? payload.turn : -1
    const step = Number.isSafeInteger(payload.step) ? payload.step : -1
    const key = `${turn}:${step}`
    if (st.lastKey === key) return decision // 同一 (turn,step) pre-step 重入：只处理一次
    st.lastKey = key

    const startedAt = now()
    const q = buildQuery(fresh)

    const base = {
      at: isoTimestamp(), turn, step, ms: 0, http: 0, results: 0, matched: 0,
      weak: false, degraded: false, kept: 0, dropped: 0, usedChars: 0,
      retirePending: 0, retired: 0, retireFailed: 0, retireSkipped: 0, retireGivenUp: 0,
      reason: 'no-hit', detail: null,
    }
    const finish = (patch, level = 'info') => {
      const elapsed = Math.max(0, now() - startedAt)
      const merged = { ...base, ...patch }
      if (patch.ms === undefined) merged.ms = elapsed
      const s = statusStore.set(merged)
      log(level, formatLogLine({ ...s, qchars: q.chars }))
      if (cfg.debug === true) {
        // debug 只多一行同样脱敏的字段（没有 token / 查询原文 / 召回正文）
        log('debug', `[xike-reflex-memory] debug turn=${turn} step=${step} reason=${s.reason} detail=${s.detail ?? '-'} qchars=${q.chars} truncated=${q.truncated} retirePending=${s.retirePending} kept=${s.kept} dropped=${s.dropped}`)
      }
      return s
    }

    // 总开关关：不检索、不注入、不退旧、不追加
    if (cfg.enabled === false) {
      finish({ reason: 'disabled' })
      return decision
    }

    // 1) 记旧：在发网关请求之前，当场扫活着的 surface（不缓存旧 seq）
    let retirePending = 0
    if (cfg.retireEnabled !== false) {
      const old = scanLiveRecallSeqs(session, KIND)
      if (old.length) {
        st.retiring = new Set(old)
        st.attempts = new Map()
        retirePending = old.length
        decision = { ...decision, startsRequestSeries: true }
      }
    }

    // 2) 太短 / 空：不请求网关（旧条仍按上面记入 retiring）
    if (!q.text || q.chars < cfg.minQueryChars) {
      finish({ reason: 'short', detail: q.chars === 0 ? 'empty' : 'too-short', retirePending })
      return decision
    }

    // 3) 没有宿主 llm 工厂：明确报错停用，不手写消息
    if (!llm || typeof llm.createUserMessage !== 'function' || typeof llm.createMessage !== 'function') {
      finish({ reason: 'error', detail: 'llm-unavailable', retirePending }, 'warn')
      return decision
    }

    // 4) 请求网关（内部吞掉所有异常）
    const res = await searchGateway({ cfg, query: q.text, signal: payload.signal, fetchImpl, now })
    const common = {
      http: res.http, results: res.results.length, matched: res.matched,
      weak: res.weak, degraded: res.degraded, ms: res.ms, retirePending,
    }

    // 宿主 abort / 迟到响应丢弃
    if (payload.signal?.aborted || res.detail === 'aborted') {
      finish({ ...common, reason: 'error', detail: 'aborted' }, 'info')
      return decision
    }
    if (!res.hit) {
      const level = res.reason === 'timeout' || res.reason === 'error' ? 'warn' : 'info'
      finish({ ...common, reason: res.reason, detail: res.detail }, level)
      return decision
    }

    // 5) 渲染（预算内整块保留，装不下整块丢）
    const rendered = renderRecall(res.results, { maxChars: cfg.maxChars, topN: cfg.topN })
    const withRender = { ...common, kept: rendered.kept, dropped: rendered.dropped, usedChars: rendered.usedChars }
    if (!rendered.text || rendered.kept === 0) {
      finish({ ...withRender, reason: 'no-hit', detail: 'budget' })
      return decision
    }

    // 6) 命中才追加一条完整消息（id 必须非空，由 createUserMessage 生成）
    let msg
    try {
      msg = llm.createUserMessage({
        content: [{ type: 'text', text: rendered.text }],
        source: { kind: KIND, form: 'snapshot' },
      })
      if (!msg || typeof msg.id !== 'string' || msg.id === '') throw new Error('createUserMessage returned message without id')
    } catch {
      finish({ ...withRender, reason: 'error', detail: 'message-factory' }, 'warn')
      return decision
    }
    if (payload.signal?.aborted) {
      finish({ ...withRender, reason: 'error', detail: 'aborted' })
      return decision
    }

    const baseMessages = Array.isArray(decision.messages) ? decision.messages : []
    decision = { ...decision, messages: [...baseMessages, msg] }
    finish({ ...withRender, reason: 'hit', detail: res.degraded ? 'degraded' : null })
    return decision
  }

  /** agent/request：在 next() 之前 flush 墓碑。返回 flush 结果或 null。 */
  function flushForRequest(payload) {
    const session = payload?.agent?.session
    if (!session) return null
    const st = states.get(session)
    if (!st || st.retiring.size === 0) return null

    // 总开关关：不写墓碑；清掉待退队列，避免关着的时候残留动作
    if (cfg.enabled === false) {
      st.retiring.clear()
      st.attempts.clear()
      return null
    }
    // 遮蔽开关关：全程不退旧；把热关之前残留的待退队列清掉，避免以后重开时无新输入也补写墓碑
    if (cfg.retireEnabled === false) {
      st.retiring.clear()
      st.attempts.clear()
      return null
    }

    const turn = payload.turn
    const step = payload.step
    if (!Number.isSafeInteger(turn) || turn <= 0 || !Number.isSafeInteger(step) || step <= 0) {
      log('warn', `[xike-reflex-memory] retire skipped: invalid turn/step turn=${String(turn)} step=${String(step)}`)
      return null
    }
    if (!llm || typeof llm.createMessage !== 'function') {
      log('warn', '[xike-reflex-memory] retire skipped: llm-unavailable')
      return null
    }

    const res = flushRetiring({ session, state: st, turn, step, llm, logger, maxAttempts: maxRetireAttempts })
    if (res.retired || res.failed || res.skipped || res.givenUp) {
      const cur = statusStore.current()
      if (cur) {
        statusStore.update({
          retired: (cur.retired ?? 0) + res.retired,
          retireFailed: (cur.retireFailed ?? 0) + res.failed,
          retireSkipped: (cur.retireSkipped ?? 0) + res.skipped,
          retireGivenUp: (cur.retireGivenUp ?? 0) + res.givenUp,
        })
      }
      log('info', `[xike-reflex-memory] retire turn=${turn} step=${step} retired=${res.retired} failed=${res.failed} skipped=${res.skipped} givenUp=${res.givenUp} pending=${st.retiring.size}`)
      if (cfg.debug === true) log('debug', `[xike-reflex-memory] debug retire turn=${turn} step=${step} pending=${st.retiring.size} givenUp=${res.givenUp}`)
    }
    return res
  }

  function install() {
    const disposers = []
    const on = (event, listener) => {
      const off = ctx.on(event, listener)
      if (typeof off === 'function') disposers.push(off)
    }

    // 普通注册（不 prepend）：先 await next()，再在我们的层里处理。
    on('agent/pre-step', async (payload, next) => {
      const decision = await next() // 宿主/上游异常不吞
      try {
        return await handlePreStep(payload, decision)
      } catch (e) {
        log('warn', '[xike-reflex-memory] pre-step error: ' + errText(e))
        return decision
      }
    })

    // 退旧 flush 必须在 next() 之前；next() 的返回值原样还回去。
    on('agent/request', async (payload, next) => {
      try {
        flushForRequest(payload)
      } catch (e) {
        log('warn', '[xike-reflex-memory] request error: ' + errText(e))
      }
      return next()
    })

    // 设置页配置路由
    try {
      routeHandler = makeConfigHandler({
        getConfig: () => cfg,
        patchConfig: (patch) => store.patch(patch),
        getStatus: () => statusStore.get(),
      })
      if (ctx.webServer && typeof ctx.webServer.register === 'function') {
        const registerOne = (route) => {
          const register = () => ctx.webServer.register(route)
          if (typeof ctx.effect === 'function') {
            const off = ctx.effect(register)
            if (typeof off === 'function') disposers.push(off)
          } else {
            const off = register()
            if (typeof off === 'function') disposers.push(off)
          }
        }
        registerOne({ kind: 'exact', path: CONFIG_ROUTE_PATH, handler: routeHandler })
        // 后端配置代理路由：GET/POST 转发到网关 /config；旧网关 404 时设置页会提示升级。
        backendRouteHandler = makeBackendConfigHandler({ getConfig: () => cfg, fetchImpl })
        registerOne({ kind: 'exact', path: BACKEND_CONFIG_ROUTE_PATH, handler: backendRouteHandler })
      }
    } catch (e) {
      log('warn', '[xike-reflex-memory] config route register failed: ' + errText(e))
    }

    if (!llm) {
      log('warn', '[xike-reflex-memory] @deepseek-ai/dsh-llm 不可用（' + errText(llmError || 'not provided') + '）：检索注入与退旧已停用，设置页仍可用')
    }

    return { disposers }
  }

  return {
    install,
    store,
    cfg,
    states,
    statusStore,
    handlePreStep,
    flushForRequest,
    getRouteHandler: () => routeHandler,
    getBackendRouteHandler: () => backendRouteHandler,
  }
}
