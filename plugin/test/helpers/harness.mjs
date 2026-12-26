// 全链路 mock harness：真实插件代码（createReflexPlugin）+ mock session / ctx / fetch / llm。
// 每次 createHarness 都在插件目录的 .tmp-test/test-tmp/<tag>-xxxx/ 下建临时配置与凭据。
import { join } from 'node:path'
import { writeFileSync } from 'node:fs'
import { createReflexPlugin } from '../../lib/plugin.mjs'
import { createMockCtx, runWaterfall } from './mock-ctx.mjs'
import { MockSession, makeUserMessage } from './mock-session.mjs'
import { createFakeLlm } from './fake-llm.mjs'
import { makeTempState, cleanupDir } from './env.mjs'

export const FAKE_TOKEN = 'test-token-SECRET-4f8a1c'
export const QUERY_TEXT = '牛肉面是哪天说的还记得吗'
export const RECALL_TEXTS = [
  '用户：牛肉面是哪天说的？\n助手：12-17 那天。',
  '用户：下次一起去吃牛肉面。\n助手：好呀。',
  '用户：街角面馆也想去。\n助手：记下了。',
  '用户：今天下雨。\n助手：带伞。',
  '用户：晚安。\n助手：晚安。',
]

export function gatewayResults(n = 3) {
  return Array.from({ length: n }, (_, i) => ({
    chunk_id: 'chunk-' + i,
    doc_id: 'doc-' + i,
    date: '2026-12-' + String(17 - i).padStart(2, '0'),
    speaker: i % 2 ? 'assistant' : 'mixed',
    text: RECALL_TEXTS[i % RECALL_TEXTS.length],
  }))
}

export function okJson(n = 3, extra = {}) {
  return {
    results: gatewayResults(n),
    matched: n,
    weak: false,
    degraded: false,
    pipeline: ['bm25', 'embedding', 'rrf', 'reranker'],
    ...extra,
  }
}

export function jsonRes(obj, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async text() { return typeof obj === 'string' ? obj : JSON.stringify(obj) },
  }
}

export function makeFetch(responder) {
  const calls = []
  const fn = async (url, init) => {
    const text = init?.body ? Buffer.from(init.body).toString('utf8') : null
    let json = null
    try { json = text ? JSON.parse(text) : null } catch { /* ignore */ }
    const call = { url, init, headers: init?.headers ?? {}, text, json }
    calls.push(call)
    return responder(call, calls.length - 1)
  }
  fn.calls = calls
  return fn
}

function abortError() {
  const e = new Error('This operation was aborted')
  e.name = 'AbortError'
  return e
}

/** 永远不回的网关：只有 signal abort 才 reject。 */
export function hangingFetch() {
  return makeFetch((call) => new Promise((_, reject) => {
    const s = call.init?.signal
    if (s?.aborted) return reject(abortError())
    s?.addEventListener('abort', () => reject(abortError()), { once: true })
  }))
}

/** 延迟 ms 才回的网关（会响应 abort）。 */
export function delayFetch(ms, payload = okJson(2), status = 200) {
  return makeFetch((call) => new Promise((resolve, reject) => {
    const s = call.init?.signal
    const t = setTimeout(() => resolve(jsonRes(payload, status)), ms)
    if (s?.aborted) { clearTimeout(t); return reject(abortError()) }
    s?.addEventListener('abort', () => { clearTimeout(t); reject(abortError()) }, { once: true })
  }))
}

/**
 * @param {object} options
 *   hostConfig, fetchImpl, responder, llm (undefined=自动 fake；null=故意不提供), tag, session,
 *   now, isoTimestamp, maxRetireAttempts, configPath
 */
export function createHarness(options = {}) {
  const { hostConfig = {}, fetchImpl, responder, llm, tag = 'case', ...rest } = options
  const dir = makeTempState(tag)
  const configPath = rest.configPath ?? join(dir, 'config.json')
  const credentialPath = join(dir, 'credential.json')
  writeFileSync(credentialPath, JSON.stringify({ token: FAKE_TOKEN }), 'utf8')
  const mergedHost = { credentialPath, ...hostConfig }

  const ctx = createMockCtx()
  const fakeLlm = llm === undefined ? createFakeLlm() : llm
  const fetchFn = fetchImpl ?? (responder ? makeFetch(responder) : makeFetch(() => jsonRes(okJson(3))))
  const plugin = createReflexPlugin({
    ctx,
    hostConfig: mergedHost,
    configPath,
    llm: fakeLlm,
    fetchImpl: fetchFn,
    logger: ctx.logger,
    ...rest,
  })
  plugin.install()

  const session = options.session ?? new MockSession()
  const route = ctx.routes.find((r) => r.path === '/dsh-xike-reflex-memory/config')

  async function preStep(payload, baseDecision) {
    const fallback = () => (baseDecision !== undefined ? baseDecision : { kind: 'enter', messages: Array.isArray(payload.messages) ? [...payload.messages] : [] })
    return runWaterfall(ctx, 'agent/pre-step', payload, fallback)
  }

  async function request(payload) {
    let nextCalled = 0
    const result = await runWaterfall(ctx, 'agent/request', payload, () => { nextCalled++; return { model: 'mock-llm-config', nextCalled } })
    return { result, nextCalled }
  }

  /**
   * 模拟宿主跑一个 step（顺序对齐 agent.ts）：preStep → agent/request（flush 墓碑）→ 把 decision.messages
   * 逐条 append 到 surface → 返回。
   * nextSawAppendLog = request 钩子调用 next() 那一刻的 session.appendLog.length（验证 flush 在 next 之前）。
   */
  async function runStep({ turn, step = 1, fresh = [], baseMessages = [], baseDecisionExtra = {}, signal, skipAppend = false, session: s = session }) {
    const payload = { agent: { session: s }, turn, step, messages: fresh, signal }
    const base = { kind: 'enter', messages: [...fresh, ...baseMessages], ...baseDecisionExtra }
    const decision = await preStep(payload, base)
    let req = null
    if (decision && decision.kind === 'enter') {
      let nextSawAppendLog = null
      const result = await runWaterfall(ctx, 'agent/request', { agent: { session: s }, turn, step, signal }, () => {
        nextSawAppendLog = s.appendLog.length
        return { model: 'mock-llm-config' }
      })
      req = { result, nextSawAppendLog }
    }
    const appended = []
    if (!skipAppend && decision && decision.kind === 'enter' && Array.isArray(decision.messages)) {
      for (const m of decision.messages) {
        if (m && m.id) {
          s.append('user/message', m, { surfaceOp: { op: 'append' } })
          appended.push(m)
        }
      }
    }
    return { decision, appended, req, payload }
  }

  function humanMessage(text, id) { return makeUserMessage(text, id) }

  function cleanup() { cleanupDir(dir) }

  return {
    dir, configPath, credentialPath, ctx, plugin, session, route,
    preStep, request, runStep, humanMessage, fetchFn, fakeLlm, cleanup,
  }
}
