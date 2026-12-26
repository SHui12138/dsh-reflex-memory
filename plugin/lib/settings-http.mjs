// 设置页 HTTP 路由（纯函数，方便 mock req/res 单测）。
// GET  /dsh-xike-reflex-memory/config  → { ok:true, config:{8 个可调键}, status:{...}|null }
// POST /dsh-xike-reflex-memory/config  → 只接受 JSON 对象；未知键忽略；数值越界 clamp
//   → 200 { ok:true, config } | 400 { ok:false, error }（空 body/非 JSON/非对象）| 500 { ok:false, error }（写盘失败）
// 不向浏览器暴露 credentialPath / endpoint / token。
import { EDITABLE_KEYS, CONFIG_ROUTE_PATH } from './constants.mjs'

const MAX_BODY_BYTES = 16 * 1024

/** 只挑 8 个可调键，绝不含 credential/token/路径字段。 */
export function pickPublicConfig(cfg) {
  const out = {}
  for (const key of EDITABLE_KEYS) out[key] = cfg ? cfg[key] : undefined
  return out
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj)
  try {
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    })
    res.end(body)
  } catch { /* 连接已断：忽略 */ }
}

/** 读请求体（不依赖框架）。返回 { ok, raw } 或 { ok:false, error }。 */
export function readRequestBody(req, limit = MAX_BODY_BYTES) {
  return new Promise((resolve) => {
    let done = false
    let raw = ''
    let size = 0
    const finish = (v) => { if (!done) { done = true; resolve(v) } }
    try {
      if (!req || typeof req.on !== 'function') { finish({ ok: false, error: 'bad-request' }); return }
      req.on('data', (chunk) => {
        if (done) return
        try {
          const s = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
          size += Buffer.byteLength(s, 'utf8')
          if (size > limit) { finish({ ok: false, error: 'body-too-large' }); return }
          raw += s
        } catch {
          finish({ ok: false, error: 'bad-request' })
        }
      })
      req.on('end', () => finish({ ok: true, raw }))
      req.on('error', () => finish({ ok: false, error: 'read-error' }))
      req.on('aborted', () => finish({ ok: false, error: 'aborted' }))
    } catch {
      finish({ ok: false, error: 'bad-request' })
    }
  })
}

/**
 * @param {object} deps
 * @param {() => object} deps.getConfig        返回 live cfg（只取 8 个公开键）
 * @param {(patch: object) => {ok:boolean, error?:string}} deps.patchConfig
 * @param {() => object|null} [deps.getStatus]
 */
export function makeConfigHandler({ getConfig, patchConfig, getStatus } = {}) {
  return async function handler(req, res) {
    try {
      const method = String(req?.method || 'GET').toUpperCase()
      if (method === 'GET') {
        const status = typeof getStatus === 'function' ? getStatus() : null
        return sendJson(res, 200, { ok: true, config: pickPublicConfig(getConfig ? getConfig() : {}), status: status ?? null })
      }
      if (method === 'POST') {
        const body = await readRequestBody(req)
        if (!body.ok) {
          const msg = body.error === 'body-too-large' ? '请求体太大' : '读取请求失败'
          return sendJson(res, 400, { ok: false, error: msg })
        }
        const raw = String(body.raw ?? '').trim()
        if (!raw) return sendJson(res, 400, { ok: false, error: '请求体为空' })
        let patch
        try { patch = JSON.parse(raw) } catch { return sendJson(res, 400, { ok: false, error: '请求体不是合法的 JSON' }) }
        if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
          return sendJson(res, 400, { ok: false, error: '请求体必须是 JSON 对象' })
        }
        const result = typeof patchConfig === 'function' ? patchConfig(patch) : { ok: false, error: '未配置保存函数' }
        if (!result || result.ok !== true) {
          return sendJson(res, 500, { ok: false, error: String((result && result.error) || '保存失败') })
        }
        return sendJson(res, 200, { ok: true, config: pickPublicConfig(getConfig ? getConfig() : {}) })
      }
      return sendJson(res, 405, { ok: false, error: '只支持 GET / POST' })
    } catch {
      try { return sendJson(res, 500, { ok: false, error: '内部错误' }) } catch { /* ignore */ }
    }
  }
}

export { CONFIG_ROUTE_PATH }
