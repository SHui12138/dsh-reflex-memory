// 网关后端配置代理：把 DSH 设置页的读取/保存转发到记忆网关的 GET/POST /config。
// 浏览器不直接持有网关 token；这里只从宿主层 credentialPath 读 token，不写日志、不回传。
import { readToken } from './gateway.mjs'
import { readRequestBody } from './settings-http.mjs'
import { resolveGatewayTarget } from './config.mjs'

export const BACKEND_CONFIG_ROUTE_PATH = '/dsh-xike-reflex-memory/backends'

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj)
  try {
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    })
    res.end(body)
  } catch { /* ignore */ }
}

/** Derive gateway admin config URL from the search endpoint (…/kb/search -> …/config). */
export function gatewayConfigUrl(endpoint) {
  if (typeof endpoint !== 'string' || !/^https?:\/\//i.test(endpoint)) return null
  try {
    const u = new URL(endpoint)
    if (/\/kb\/search\/?$/i.test(u.pathname)) u.pathname = u.pathname.replace(/\/kb\/search\/?$/i, '/config')
    else if (/\/search\/?$/i.test(u.pathname)) u.pathname = u.pathname.replace(/\/search\/?$/i, '/config')
    else u.pathname = u.pathname.replace(/\/?$/, '/config')
    u.search = ''
    u.hash = ''
    return u.toString()
  } catch {
    return null
  }
}

async function callGateway({ cfg, fetchImpl, method, bodyText, timeoutMs = 10000 }) {
  const target = resolveGatewayTarget(cfg)
  const url = gatewayConfigUrl(target.endpoint)
  if (!url) return { ok: false, error: '网关地址无效（endpoint 必须是 http/https URL）', http: 0 }
  const token = readToken(target.credentialPath)
  if (!token) return { ok: false, error: '读不到网关凭据文件里的 token', http: 0 }
  const doFetch = typeof fetchImpl === 'function' ? fetchImpl : globalThis.fetch
  if (typeof doFetch !== 'function') return { ok: false, error: '当前运行环境没有 fetch', http: 0 }
  let res
  try {
    const headers = { Authorization: 'Bearer ' + token, Accept: 'application/json' }
    if (bodyText != null) headers['Content-Type'] = 'application/json; charset=utf-8'
    res = await doFetch(url, {
      method,
      headers,
      body: bodyText == null ? undefined : Buffer.from(bodyText, 'utf8'),
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (e) {
    const timeout = e && (e.name === 'TimeoutError' || e.name === 'AbortError')
    return { ok: false, error: timeout ? '网关响应超时' : '连不上网关', http: 0 }
  }
  const http = Number.isInteger(res?.status) ? res.status : 0
  let data = null
  try { data = await res.json() } catch { data = null }
  if (http === 404) return { ok: false, error: '网关没有 /config 接口（HTTP 404），请升级网关后再用', http }
  if (http < 200 || http >= 300) {
    const msg = data && (data.detail || data.error) ? String(data.detail || data.error) : ('HTTP ' + http)
    return { ok: false, error: msg.slice(0, 240), http }
  }
  if (!data || data.ok !== true || !data.config) return { ok: false, error: '网关返回格式不对', http }
  return { ok: true, http, data }
}

export function makeBackendConfigHandler({ getConfig, fetchImpl } = {}) {
  return async function handler(req, res) {
    try {
      const method = String(req?.method || 'GET').toUpperCase()
      const cfg = typeof getConfig === 'function' ? getConfig() : {}
      if (method === 'GET') {
        const r = await callGateway({ cfg, fetchImpl, method: 'GET', bodyText: null })
        if (!r.ok) return sendJson(res, 502, { ok: false, error: r.error })
        return sendJson(res, 200, { ok: true, config: r.data.config, gateway: gatewayConfigUrl(resolveGatewayTarget(cfg).endpoint) })
      }
      if (method === 'POST') {
        const body = await readRequestBody(req)
        if (!body.ok) return sendJson(res, 400, { ok: false, error: body.error === 'body-too-large' ? '请求体太大' : '读取请求失败' })
        let patch
        try { patch = JSON.parse(String(body.raw ?? '')) } catch { return sendJson(res, 400, { ok: false, error: '请求体不是合法的 JSON' }) }
        if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return sendJson(res, 400, { ok: false, error: '请求体必须是 JSON 对象' })
        const r = await callGateway({ cfg, fetchImpl, method: 'POST', bodyText: JSON.stringify(patch) })
        if (!r.ok) return sendJson(res, r.http === 400 ? 400 : 502, { ok: false, error: r.error })
        return sendJson(res, 200, { ok: true, config: r.data.config, modes: r.data.modes || null, gateway: gatewayConfigUrl(resolveGatewayTarget(cfg).endpoint) })
      }
      return sendJson(res, 405, { ok: false, error: '只支持 GET / POST' })
    } catch {
      try { return sendJson(res, 500, { ok: false, error: '内部错误' }) } catch { /* ignore */ }
    }
  }
}
