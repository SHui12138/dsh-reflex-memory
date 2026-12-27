// 记忆网关客户端：POST {endpoint}，Bearer token，body {query, top_n}。
// 所有异常都在这里吃成结构化结果，不向宿主抛；token 只从 credentialPath 读进内存/请求头，
// 不写日志、不进返回值、不进 status。
import { readFileSync } from 'node:fs'
import { resolveGatewayTarget } from './config.mjs'

/**
 * 读凭据文件里的 .token。读不到/坏 JSON/没有 token → null（不抛、不记录内容）。
 * @param {string} credentialPath
 * @returns {string|null}
 */
export function readToken(credentialPath) {
  try {
    if (typeof credentialPath !== 'string' || !credentialPath) return null
    const raw = readFileSync(credentialPath, 'utf8')
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''))
    const token = parsed && typeof parsed.token === 'string' ? parsed.token.trim() : ''
    return token || null
  } catch {
    return null
  }
}

/**
 * 发一次检索。永不 reject。
 * @param {object} opts
 * @param {object} opts.cfg           live 配置（endpoint / credentialPath / timeoutMs / topN / dropWeak）
 * @param {string} opts.query         已清洗的查询词
 * @param {AbortSignal} [opts.signal] 宿主 payload.signal
 * @param {Function} [opts.fetchImpl]
 * @param {Function} [opts.now]
 * @returns {Promise<{hit:boolean,reason:string,detail:string|null,http:number,results:Array,matched:number,weak:boolean,degraded:boolean,ms:number}>}
 *   reason ∈ hit | no-hit | weak | timeout | error
 */
export async function searchGateway({ cfg, query, signal, fetchImpl, now = () => Date.now() }) {
  const started = now()
  const finish = (over) => ({
    hit: false,
    reason: 'error',
    detail: null,
    http: 0,
    results: [],
    matched: 0,
    weak: false,
    degraded: false,
    ms: Math.max(0, now() - started),
    ...over,
  })

  try {
    const doFetch = typeof fetchImpl === 'function' ? fetchImpl : globalThis.fetch
    if (typeof doFetch !== 'function') return finish({ detail: 'no-fetch' })

    const target = resolveGatewayTarget(cfg)
    const token = readToken(target.credentialPath)
    if (!token) return finish({ detail: 'credential' })

    let bodyText
    try {
      bodyText = JSON.stringify({ query, top_n: cfg.topN })
    } catch {
      return finish({ detail: 'encode' })
    }

    const timeoutMs = Math.max(1, Math.floor(Number(cfg?.timeoutMs) || 2500))
    const timeoutSignal = AbortSignal.timeout(timeoutMs)
    const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal

    let res
    try {
      res = await doFetch(target.endpoint, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + token,
          'Content-Type': 'application/json; charset=utf-8',
          Accept: 'application/json',
        },
        body: Buffer.from(bodyText, 'utf8'),
        signal: combined,
      })
    } catch {
      if (signal?.aborted) return finish({ detail: 'aborted' })
      if (timeoutSignal.aborted) return finish({ reason: 'timeout', detail: 'timeout' })
      return finish({ detail: 'network' })
    }

    const http = Number.isInteger(res?.status) ? res.status : 0
    if (http !== 200) return finish({ http, detail: 'http-' + http })

    let text
    try {
      text = await res.text()
    } catch {
      if (signal?.aborted) return finish({ http, detail: 'aborted' })
      if (timeoutSignal.aborted) return finish({ reason: 'timeout', http, detail: 'timeout' })
      return finish({ http, detail: 'body-read' })
    }

    let json
    try {
      json = JSON.parse(text)
    } catch {
      return finish({ http, detail: 'bad-json' })
    }
    if (!json || typeof json !== 'object' || Array.isArray(json)) return finish({ http, detail: 'bad-json' })

    const results = Array.isArray(json.results) ? json.results : []
    const matched = Number.isFinite(json.matched) ? json.matched : 0
    const weak = json.weak === true
    const degraded = json.degraded === true
    const common = { http, results, matched, weak, degraded }

    if (!Array.isArray(json.results)) return finish({ ...common, results: [], reason: 'no-hit', detail: 'no-results-array' })
    if (results.length === 0) return finish({ ...common, reason: 'no-hit' })

    if (cfg?.dropWeak !== false) {
      if (weak) return finish({ ...common, reason: 'weak', detail: 'weak' })
      if (!(matched > 0)) return finish({ ...common, reason: 'weak', detail: 'matched-0' })
    }

    // 迟到响应丢弃：宿主已经 abort 就不算命中。
    if (signal?.aborted) return finish({ ...common, detail: 'aborted' })

    return finish({ ...common, hit: true, reason: 'hit' })
  } catch {
    return finish({ detail: 'internal' })
  }
}
