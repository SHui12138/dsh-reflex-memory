// 后端配置代理：把 DSH 设置页的 GET/POST 转发到网关 /config，token 只从宿主层凭据文件读。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { makeBackendConfigHandler, gatewayConfigUrl, BACKEND_CONFIG_ROUTE_PATH } from '../lib/backend-config.mjs'
import { makeTempState, cleanupDir } from './helpers/env.mjs'
import { callRoute } from './helpers/mock-ctx.mjs'

const SAMPLE = {
  bm25: { mode: 'local', url: 'http://127.0.0.1:8020', timeoutSec: 30, apiKey: '', apiKeySet: false },
  embedding: { mode: 'local', url: 'http://127.0.0.1:8010', model: '', queryPrefix: '', eosSuffix: '<|endoftext|>', healthUrl: '', timeoutSec: 60, apiKey: '', apiKeySet: false },
  reranker: { mode: 'local', url: 'http://127.0.0.1:8004', model: '', healthUrl: '', timeoutSec: 120, apiKey: '', apiKeySet: false },
  llm: { url: '', model: '', reasoningEffort: '', maxTokens: 700, apiKey: '', apiKeySet: false },
}

test('backend-config: gatewayConfigUrl 从 /kb/search 推出 /config', () => {
  assert.equal(gatewayConfigUrl('http://127.0.0.1:18000/kb/search'), 'http://127.0.0.1:18000/config')
  assert.equal(gatewayConfigUrl('https://example.com/gw/kb/search/'), 'https://example.com/gw/config')
  assert.equal(gatewayConfigUrl('not-a-url'), null)
})

test('backend-config: GET 带 Bearer 转发并返回网关配置，不泄露 token', async () => {
  const dir = makeTempState('backend')
  try {
    const cred = join(dir, 'cred.json')
    writeFileSync(cred, JSON.stringify({ token: 'gw-test-tok' }), 'utf8')
    const calls = []
    const fetchImpl = async (url, init) => {
      calls.push({ url, init })
      return { status: 200, async json() { return { ok: true, config: SAMPLE } } }
    }
    const h = makeBackendConfigHandler({ getConfig: () => ({ endpoint: 'http://127.0.0.1:18000/kb/search', credentialPath: cred }), fetchImpl })
    const r = await callRoute({ handler: h })
    assert.equal(r.status, 200)
    assert.equal(r.json.ok, true)
    assert.deepEqual(r.json.config, SAMPLE)
    assert.equal(r.json.gateway, 'http://127.0.0.1:18000/config')
    assert.equal(r.raw.includes('gw-test-tok'), false)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].url, 'http://127.0.0.1:18000/config')
    assert.equal(calls[0].init.method, 'GET')
    assert.equal(calls[0].init.headers.Authorization, 'Bearer gw-test-tok')
  } finally { cleanupDir(dir) }
})

test('backend-config: POST 转发 patch，网关 404 与缺凭据都返回可读错误', async () => {
  const dir = makeTempState('backend-post')
  try {
    const cred = join(dir, 'cred.json')
    writeFileSync(cred, JSON.stringify({ token: 'tok-2' }), 'utf8')
    let seen = null
    const fetchImpl = async (url, init) => {
      seen = { url, init }
      return { status: 200, async json() { return { ok: true, config: { ...SAMPLE, bm25: { ...SAMPLE.bm25, mode: 'http' } }, modes: { bm25_mode: 'http' } } } }
    }
    const h = makeBackendConfigHandler({ getConfig: () => ({ endpoint: 'http://127.0.0.1:18000/kb/search', credentialPath: cred }), fetchImpl })
    const r = await callRoute({ handler: h }, { method: 'POST', body: JSON.stringify({ bm25: { mode: 'http' } }) })
    assert.equal(r.status, 200)
    assert.equal(r.json.ok, true)
    assert.equal(r.json.config.bm25.mode, 'http')
    assert.equal(seen.init.method, 'POST')
    assert.deepEqual(JSON.parse(seen.init.body.toString('utf8')), { bm25: { mode: 'http' } })

    const h404 = makeBackendConfigHandler({ getConfig: () => ({ endpoint: 'http://127.0.0.1:18000/kb/search', credentialPath: cred }), fetchImpl: async () => ({ status: 404, async json() { return { detail: 'Not Found' } } }) })
    const r404 = await callRoute({ handler: h404 })
    assert.equal(r404.status, 502)
    assert.equal(r404.json.ok, false)
    assert.match(r404.json.error, /404/)

    const hNoToken = makeBackendConfigHandler({ getConfig: () => ({ endpoint: 'http://127.0.0.1:18000/kb/search', credentialPath: join(dir, 'missing.json') }), fetchImpl })
    const rNo = await callRoute({ handler: hNoToken })
    assert.equal(rNo.status, 502)
    assert.match(rNo.json.error, /token/)
  } finally { cleanupDir(dir) }
})

test('backend-config: 路由常量固定', () => {
  assert.equal(BACKEND_CONFIG_ROUTE_PATH, '/dsh-xike-reflex-memory/backends')
})
