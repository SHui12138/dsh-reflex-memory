// 配置：DEFAULT_CONFIG ← cordis.patch（宿主 config）← 用户保存的 GUI 设置文件。
// 保存时原子写盘（tmp + rename），成功后原地更新同一个 live cfg 对象，
// pre-step / request 闭包读的就是它 —— 热生效、无需重启。
import { mkdirSync, readFileSync, writeFileSync, renameSync, unlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { randomBytes } from 'node:crypto'
import { EDITABLE_KEYS } from './constants.mjs'

// 网关地址与凭据路径都可用环境变量覆盖；默认只指向本机回环与用户目录，不写死任何个人路径。
const DEFAULT_ENDPOINT = process.env.XIKE_MEMORY_ENDPOINT || 'http://127.0.0.1:18000/kb/search'
const DEFAULT_CREDENTIAL_PATH = process.env.XIKE_MEMORY_CREDENTIAL
  || join(homedir(), '.dsh', 'memory-gateway', 'credential.json')

export const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  retireEnabled: true,
  endpoint: DEFAULT_ENDPOINT,
  credentialPath: DEFAULT_CREDENTIAL_PATH,
  timeoutMs: 2500,
  topN: 3,
  maxChars: 1600,
  minQueryChars: 4,
  dropWeak: true,
  debug: false,
  // SQLite 位置：local = 记忆网关和它的 SQLite 主库都在这台机器（开源单机默认）；
  // remote = 网关与 SQLite 在另一台机器，remoteUrl 填那台机器暴露的 /kb/search 地址。
  storageLocation: 'local',
  remoteUrl: '',
})

/** 数值键的合法区间（闭区间，取整）。 */
export const LIMITS = Object.freeze({
  timeoutMs: Object.freeze({ min: 500, max: 10000 }),
  // 更新式注入只占一份上下文：上限允许一次装入约 30 个检索块。
  // maxChars 量的是整条注入文本（含说明头与标签）的字符数；实际取值请按模型上下文预算自行调整。
  topN: Object.freeze({ min: 1, max: 60 }),
  maxChars: Object.freeze({ min: 200, max: 16000 }),
  minQueryChars: Object.freeze({ min: 2, max: 20 }),
})

const BOOL_KEYS = new Set(['enabled', 'retireEnabled', 'dropWeak', 'debug'])
const STRING_KEYS = new Set(['endpoint', 'credentialPath'])

export function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/**
 * 把单个键的值规整成合法值。
 * @returns {{ ok: boolean, value?: any }}
 *   ok:false 表示类型不认识（调用方应忽略该键，保持原值）。
 */
export function clampValue(key, raw) {
  if (BOOL_KEYS.has(key)) {
    return typeof raw === 'boolean' ? { ok: true, value: raw } : { ok: false }
  }
  if (LIMITS[key]) {
    const { min, max } = LIMITS[key]
    let n
    if (typeof raw === 'number') n = raw
    else if (typeof raw === 'string' && raw.trim() !== '') n = Number(raw)
    else return { ok: false }
    if (!Number.isFinite(n)) return { ok: false }
    n = Math.round(n)
    if (n < min) n = min
    if (n > max) n = max
    return { ok: true, value: n }
  }
  if (key === 'storageLocation') {
    return raw === 'local' || raw === 'remote' ? { ok: true, value: raw } : { ok: false }
  }
  if (key === 'remoteUrl') {
    if (typeof raw !== 'string') return { ok: false }
    const s = raw.trim()
    if (!s) return { ok: true, value: '' }
    if (!/^https?:\/\//i.test(s)) return { ok: false }
    return { ok: true, value: s }
  }
  if (STRING_KEYS.has(key)) {
    if (typeof raw !== 'string') return { ok: false }
    const s = raw.trim()
    if (!s) return { ok: false }
    if (key === 'endpoint' && !/^https?:\/\//i.test(s)) return { ok: false }
    return { ok: true, value: s }
  }
  return { ok: false }
}

/**
 * 解析实际要访问的网关。
 * - local（默认）：用宿主层给的 endpoint（默认本机回环）与 credentialPath。
 * - remote 且填了 remoteUrl：改用远程网关地址；凭据仍读 credentialPath。
 * 注意：远程指「网关与它的 SQLite 在另一台机器」，插件经 HTTP 访问它，不会跨机打开 SQLite 文件。
 */
export function resolveGatewayTarget(cfg = {}) {
  const c = cfg || {}
  const remote = c.storageLocation === 'remote'
  const remoteUrl = typeof c.remoteUrl === 'string' ? c.remoteUrl.trim() : ''
  return {
    mode: remote ? 'remote' : 'local',
    endpoint: (remote && remoteUrl) ? remoteUrl : c.endpoint,
    credentialPath: c.credentialPath,
  }
}

/**
 * 从 input 里挑出认识的键，逐个 clamp；不认识/类型不对的键忽略，保留 base 里的值。
 */
export function sanitizeConfig(input, base = DEFAULT_CONFIG) {
  const out = {}
  if (!isPlainObject(input)) return out
  for (const key of [...EDITABLE_KEYS, ...STRING_KEYS]) {
    if (!Object.hasOwn(input, key)) continue
    const r = clampValue(key, input[key])
    if (r.ok) out[key] = r.value
    else if (base && Object.hasOwn(base, key)) out[key] = base[key]
  }
  return out
}

/**
 * 同步加载配置。读不到文件（ENOENT）→ 只叠默认+宿主；坏 JSON/其他读错 → 回退默认+宿主。
 * @returns {{ cfg: object, fileState: 'ok'|'missing'|'invalid' }}
 */
export function loadConfig({ hostConfig, configPath, defaults = DEFAULT_CONFIG } = {}) {
  const cfg = { ...defaults }
  Object.assign(cfg, sanitizeConfig(hostConfig, cfg))
  let fileState = 'missing'
  if (typeof configPath === 'string' && configPath) {
    try {
      const raw = readFileSync(configPath, 'utf8')
      const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''))
      if (!isPlainObject(parsed)) throw new Error('config root is not an object')
      Object.assign(cfg, sanitizeConfig(parsed, cfg))
      fileState = 'ok'
    } catch (e) {
      fileState = e && e.code === 'ENOENT' ? 'missing' : 'invalid'
    }
  }
  return { cfg, fileState }
}

/** 原子写盘：先写同目录临时文件，再 rename 覆盖。失败时清理临时文件并抛出。 */
export function writeConfigAtomic(configPath, obj) {
  if (typeof configPath !== 'string' || !configPath) throw new Error('configPath is empty')
  const dir = dirname(configPath)
  mkdirSync(dir, { recursive: true })
  const tmp = configPath + '.' + process.pid + '.' + randomBytes(4).toString('hex') + '.tmp'
  try {
    writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', 'utf8')
    renameSync(tmp, configPath)
  } catch (e) {
    try { unlinkSync(tmp) } catch { /* ignore */ }
    throw e
  }
}

/**
 * 配置仓库：cfg 是 live 对象（引用不变），patch() 成功后原地 Object.assign。
 * 写盘失败时不改内存配置，返回 { ok:false, error }。
 */
export function createConfigStore({ hostConfig, configPath, defaults = DEFAULT_CONFIG } = {}) {
  const { cfg, fileState } = loadConfig({ hostConfig, configPath, defaults })
  const store = {
    cfg,
    configPath,
    fileState,
    lastSaveError: null,
    get() { return cfg },
    patch(patch) {
      if (!isPlainObject(patch)) return { ok: false, error: 'patch must be a JSON object' }
      const next = { ...cfg }
      let changed = false
      for (const key of EDITABLE_KEYS) {
        if (!Object.hasOwn(patch, key)) continue
        const r = clampValue(key, patch[key])
        if (!r.ok) continue // 未知类型：忽略，不污染配置
        if (next[key] !== r.value) changed = true
        next[key] = r.value
      }
      if (!changed) return { ok: true, config: cfg, changed: false }
      // 只把 8 个可调键写进用户设置文件：endpoint / credentialPath 永远来自宿主层或默认值，
      // 不会被旧设置文件钉死；token 从不落盘。
      const persisted = {}
      for (const key of EDITABLE_KEYS) persisted[key] = next[key]
      try {
        writeConfigAtomic(configPath, persisted)
      } catch (e) {
        store.lastSaveError = String((e && e.message) || e)
        return { ok: false, error: '写入配置失败：' + store.lastSaveError, config: cfg }
      }
      Object.assign(cfg, next) // 原地更新：闭包立即读到新值
      store.lastSaveError = null
      return { ok: true, config: cfg, changed: true }
    },
  }
  return store
}
