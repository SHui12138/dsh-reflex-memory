// 包结构 / 入口 / 静态红线检查：package.json、cordis.patch.yml、index.mjs、无硬编码 token、
// pre-step 不写 session、request 先 flush 再 next、llm 动态解析、默认路径不落真实 ~/.dsh。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { PLUGIN_ROOT, TEST_DIR, STATE_ROOT, makeTempState, cleanupDir } from './helpers/env.mjs'
import { createMockCtx, callRoute } from './helpers/mock-ctx.mjs'
import { resolveHostLlm, HOST_LLM_SPECIFIER } from '../lib/llm.mjs'
import { KIND, CONFIG_ROUTE_PATH } from '../lib/constants.mjs'

const pkg = JSON.parse(readFileSync(join(PLUGIN_ROOT, 'package.json'), 'utf8'))
const libFiles = readdirSync(join(PLUGIN_ROOT, 'lib')).filter((f) => f.endsWith('.mjs'))

test('static-1 package.json / cordis.patch.yml 形状（照 dsh-xike-mood 的 dsh.client + dsh.bundle.patch）', () => {
  assert.equal(pkg.name, 'dsh-xike-reflex-memory')
  assert.equal(pkg.version, '0.1.0')
  assert.equal(pkg.type, 'module')
  assert.equal(pkg.main, 'index.mjs')
  assert.equal(pkg.exports['.'], './index.mjs')
  assert.equal(pkg.exports['./client'], './client.js')
  assert.equal(pkg.exports['./cordis.patch.yml'], './cordis.patch.yml')
  assert.deepEqual(pkg.dsh.bundle, { patch: './cordis.patch.yml' })
  assert.equal(pkg.dsh.client.platform, 'web')
  assert.deepEqual(pkg.dsh.client.inject, [
    '@deepseek-ai/dsh-client-runtime',
    '@deepseek-ai/dsh-client-ui-settings',
    '@deepseek-ai/dsh-client-ui-settings-plugins',
  ])
  assert.equal(existsSync(join(PLUGIN_ROOT, 'client.js')), true)
  assert.equal(existsSync(join(PLUGIN_ROOT, 'cordis.patch.yml')), true)
  assert.equal(existsSync(join(PLUGIN_ROOT, 'README.md')), true)
  assert.equal(existsSync(join(PLUGIN_ROOT, 'index.mjs')), true)

  const yml = readFileSync(join(PLUGIN_ROOT, 'cordis.patch.yml'), 'utf8')
  for (const needle of [
    '- insert:', 'id: xike-reflex-memory', 'name: dsh-xike-reflex-memory', 'enabled: true', 'retireEnabled: true',
    'endpoint: http://127.0.0.1:18000/kb/search',
    'timeoutMs: 2500', 'topN: 3', 'maxChars: 1600', 'minQueryChars: 4', 'dropWeak: true', 'debug: false',
  ]) assert.ok(yml.includes(needle), 'cordis.patch.yml 缺少：' + needle)
  assert.equal(/credentialPath:\s*[A-Za-z]:\//.test(yml), false, 'cordis.patch.yml 不应写死个人凭据路径')

  const readme = readFileSync(join(PLUGIN_ROOT, 'README.md'), 'utf8')
  for (const sec of ['## 配置', '## 设置页', '## 退旧', '## 测试', '已知边界', 'topN', 'maxChars', 'retireEnabled']) {
    assert.ok(readme.includes(sec), 'README 缺少：' + sec)
  }
})

test('static-2 源码红线：无硬编码 token、无 _plugins、pre-step 不调 session.append、request 先 flush 再 next、llm 动态 import', () => {
  const all = [...libFiles.map((f) => ['lib/' + f, readFileSync(join(PLUGIN_ROOT, 'lib', f), 'utf8')]), ['index.mjs', readFileSync(join(PLUGIN_ROOT, 'index.mjs'), 'utf8')]]
  for (const [name, src] of all) {
    assert.equal(/_plugins/i.test(src), false, name + ' 不应引用 _plugins')
    assert.equal(/Bearer\s+[A-Za-z0-9_\-.]{8,}/.test(src), false, name + ' 不应硬编码 token')
    assert.equal(src.includes('memory-gateway/credential.json'), name === 'lib/config.mjs' || name === 'lib/constants.mjs' ? src.includes('memory-gateway/credential.json') : false, name + ' 不应内嵌凭据路径（只有默认配置里有）')
  }
  // 凭据默认路径由 homedir() 动态拼出，不写死任何用户名
  const cfgSrc = readFileSync(join(PLUGIN_ROOT, 'lib', 'config.mjs'), 'utf8')
  assert.ok(cfgSrc.includes("join(homedir(), '.dsh', 'memory-gateway', 'credential.json')"))
  assert.equal(/C:[\\/]Users[\\/]/i.test(cfgSrc), false, 'config.mjs 不应出现写死的 Windows 用户目录')

  const pluginSrc = readFileSync(join(PLUGIN_ROOT, 'lib', 'plugin.mjs'), 'utf8')
  const preStart = pluginSrc.indexOf("on('agent/pre-step'")
  const reqStart = pluginSrc.indexOf("on('agent/request'")
  assert.ok(preStart > 0 && reqStart > preStart)
  const preBlock = pluginSrc.slice(preStart, reqStart)
  assert.equal(preBlock.includes('session.append'), false, 'pre-step 监听器里不应有 session.append')
  assert.equal(preBlock.includes('.append('), false, 'pre-step 监听器里不应有 .append(')
  assert.ok(preBlock.includes('await next()'))
  const reqBlock = pluginSrc.slice(reqStart, pluginSrc.indexOf('// 设置页配置路由'))
  const flushAt = reqBlock.indexOf('flushForRequest(payload)')
  const nextAt = reqBlock.indexOf('return next()')
  assert.ok(flushAt > 0 && nextAt > flushAt, 'request 监听器里 flush 必须在 return next() 之前')
  assert.ok(pluginSrc.includes('startsRequestSeries: true'))
  assert.ok(pluginSrc.includes('KIND'))

  const llmSrc = readFileSync(join(PLUGIN_ROOT, 'lib', 'llm.mjs'), 'utf8')
  assert.equal(/from\s+['"]@deepseek-ai\/dsh-llm['"]/.test(llmSrc), false, 'llm.mjs 只应动态 import，不静态依赖')
  assert.ok(llmSrc.includes('await import(specifier)'))
  assert.equal(HOST_LLM_SPECIFIER, '@deepseek-ai/dsh-llm')

  // 测试文件里不写真实 ~/.dsh/xike-reflex-memory 路径；临时目录都从 helpers/env.mjs 走 .tmp-test/test-tmp
  const envSrc = readFileSync(join(TEST_DIR, 'helpers', 'env.mjs'), 'utf8')
  assert.ok(envSrc.includes("join(PLUGIN_ROOT, '.tmp-test')"))
  assert.ok(envSrc.includes("join(STATE_ROOT, 'test-tmp')"))
  for (const f of readdirSync(TEST_DIR).filter((x) => x.endsWith('.test.mjs') && x !== 'static.test.mjs')) {
    const src = readFileSync(join(TEST_DIR, f), 'utf8')
    assert.equal(src.includes("join(homedir(), '.dsh', 'xike-reflex-memory')"), false, f + ' 不应拼真实配置路径')
    assert.equal(src.includes('~/.dsh/xike-reflex-memory/config.json'), false, f + ' 不应写真实配置路径')
  }
})

test('static-3 resolveHostLlm：隔离目录解析真实宿主包 → 明确报错；传 file:// fixture → 成功返回两个工厂', async () => {
  await assert.rejects(
    () => resolveHostLlm(HOST_LLM_SPECIFIER),
    (e) => e && e.code === 'DSH_LLM_UNAVAILABLE' && /无法解析宿主包 @deepseek-ai\/dsh-llm/.test(e.message),
    '隔离目录应解析失败并给出明确错误（不手写消息）',
  )
  await assert.rejects(
    () => resolveHostLlm('@deepseek-ai/dsh-llm-绝对不存在'),
    (e) => e && e.code === 'DSH_LLM_UNAVAILABLE',
  )
  const dir = makeTempState('llmfix')
  try {
    const fix = join(dir, 'fixture-llm.mjs')
    writeFileSync(fix, [
      "import { randomUUID } from 'node:crypto'",
      'export function createMessage(input) { return { ...input, id: randomUUID() } }',
      'export function createUserMessage(input) { return { ...input, role: "user", id: randomUUID() } }',
      'export const notNeeded = 1',
    ].join('\n'), 'utf8')
    const llm = await resolveHostLlm(pathToFileURL(fix).href)
    assert.equal(typeof llm.createMessage, 'function')
    assert.equal(typeof llm.createUserMessage, 'function')
    const msg = llm.createUserMessage({ content: [{ type: 'text', text: 'x' }], source: { kind: KIND, form: 'snapshot' } })
    assert.ok(typeof msg.id === 'string' && msg.id.length > 0)
    assert.equal(msg.role, 'user')
  } finally { cleanupDir(dir) }
})

test('static-4 index.mjs：导出 name/inject/apply；defaultConfigPath 尊重环境变量；apply 用显式 configPath 指到 state 下且不创建真实 ~/.dsh 路径', async () => {
  const idx = await import('../index.mjs')
  assert.equal(idx.name, 'xike-reflex-memory')
  assert.deepEqual([...idx.inject], ['webServer'])
  assert.equal(typeof idx.apply, 'function')
  assert.equal(typeof idx.defaultConfigPath, 'function')
  assert.equal(idx.defaultConfigPath({ DSH_XIKE_REFLEX_MEMORY_CONFIG: 'C:/x/config.json' }), 'C:/x/config.json')
  assert.equal(idx.defaultConfigPath({ DSH_HOME: 'C:/tmp/fakehome' }), join('C:/tmp/fakehome', 'xike-reflex-memory', 'config.json'))
  assert.ok(idx.defaultConfigPath({ DSH_HOME: 'C:/tmp/fakehome' }).endsWith(join('xike-reflex-memory', 'config.json')))
  const def = idx.defaultConfigPath({})
  assert.ok(def.includes(join(homedir(), '.dsh', 'xike-reflex-memory', 'config.json')))

  const realPath = join(homedir(), '.dsh', 'xike-reflex-memory')
  const existedBefore = existsSync(realPath)
  const dir = makeTempState('apply')
  try {
    const configPath = join(dir, 'config.json')
    const ctx = createMockCtx()
    const plugin = idx.apply(ctx, { configPath, credentialPath: join(dir, 'cred.json'), endpoint: 'http://127.0.0.1:18000/kb/search' })
    assert.ok(plugin, 'apply 应返回 plugin 对象')
    assert.ok(ctx.listeners.get('agent/pre-step')?.length === 1)
    assert.ok(ctx.listeners.get('agent/request')?.length === 1)
    assert.equal(ctx.routes.length, 2)
    assert.equal(ctx.routes[0].path, CONFIG_ROUTE_PATH)
    assert.equal(ctx.routes[0].kind, 'exact')
    assert.equal(ctx.routes[1].path, '/dsh-xike-reflex-memory/backends')
    assert.equal(ctx.routes[1].kind, 'exact')
    // 隔离目录解析不到 dsh-llm：apply 后明确 warn（不静默、不伪造消息）
    assert.ok(ctx.logs.warn.join('\n').includes('@deepseek-ai/dsh-llm 不可用'))
    // GET 路由可用
    const g = await callRoute(ctx.routes[0])
    assert.equal(g.status, 200)
    assert.equal(g.json.ok, true)
    assert.equal(g.json.config.topN, 3)
    // 没写配置 → 不创建文件；真实 ~/.dsh 路径不被创建
    assert.equal(existsSync(configPath), false)
    if (!existedBefore) assert.equal(existsSync(realPath), false, '绝不能写真实 ~/.dsh/xike-reflex-memory')
    // POST 保存写到显式 configPath（state 下），不碰真实路径
    const p = await callRoute(ctx.routes[0], { method: 'POST', body: JSON.stringify({ topN: 6 }) })
    assert.equal(p.status, 200)
    assert.equal(JSON.parse(readFileSync(configPath, 'utf8')).topN, 6)
    if (!existedBefore) assert.equal(existsSync(realPath), false)
    // 清理 effect/disposer 不抛
    for (const off of ctx.effects) { if (typeof off === 'function') off() }
  } finally { cleanupDir(dir) }
})
