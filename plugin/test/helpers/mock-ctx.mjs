// mock Cordis ctx：记录 on 注册的 listener、webServer.register 的路由、effect 清理函数与日志。
export function createMockCtx() {
  const listeners = new Map()
  const routes = []
  const effects = []
  const logs = { info: [], warn: [], error: [], debug: [] }
  const logger = {
    info: (m) => logs.info.push(String(m)),
    warn: (m) => logs.warn.push(String(m)),
    error: (m) => logs.error.push(String(m)),
    debug: (m) => logs.debug.push(String(m)),
  }
  const ctx = {
    logger,
    logs,
    listeners,
    routes,
    effects,
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event).push(fn)
      return () => {
        const arr = listeners.get(event)
        const i = arr ? arr.indexOf(fn) : -1
        if (i >= 0) arr.splice(i, 1)
      }
    },
    effect(fn) {
      const off = fn()
      effects.push(off)
      return off
    },
    webServer: {
      register(route) {
        routes.push(route)
        return () => {
          const i = routes.indexOf(route)
          if (i >= 0) routes.splice(i, 1)
        }
      },
    },
  }
  return ctx
}

/** 按注册顺序跑一个 waterfall：listener(payload, next)，最里层是 fallback()。 */
export async function runWaterfall(ctx, event, payload, fallback) {
  const list = [...(ctx.listeners.get(event) ?? [])]
  let i = 0
  const next = async () => {
    if (i >= list.length) return fallback()
    const fn = list[i++]
    return fn(payload, next)
  }
  return next()
}

/** mock HTTP req / res，供 settings-http 路由测试。 */
export function makeMockReq({ method = 'GET', body } = {}) {
  const listeners = new Map()
  const req = {
    method,
    on(ev, fn) {
      if (!listeners.has(ev)) listeners.set(ev, [])
      listeners.get(ev).push(fn)
      return req
    },
  }
  queueMicrotask(() => {
    if (body !== undefined) {
      const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8')
      // 分两段发，覆盖多 chunk 拼接
      const mid = Math.ceil(buf.length / 2)
      for (const fn of listeners.get('data') ?? []) fn(buf.subarray(0, mid))
      if (mid < buf.length) for (const fn of listeners.get('data') ?? []) fn(buf.subarray(mid))
    }
    for (const fn of listeners.get('end') ?? []) fn()
  })
  return req
}

export function makeMockRes() {
  let resolveDone
  const done = new Promise((r) => { resolveDone = r })
  const res = {
    statusCode: 0,
    headers: null,
    body: '',
    writeHead(code, headers) { this.statusCode = code; this.headers = headers },
    end(chunk) { this.body = chunk == null ? '' : String(chunk); resolveDone(this) },
  }
  return { res, done }
}

export async function callRoute(route, { method = 'GET', body } = {}) {
  const { res, done } = makeMockRes()
  await route.handler(makeMockReq({ method, body }), res)
  const r = await done
  let json = null
  try { json = r.body ? JSON.parse(r.body) : null } catch { json = null }
  return { status: r.statusCode, headers: r.headers, json, raw: r.body }
}
