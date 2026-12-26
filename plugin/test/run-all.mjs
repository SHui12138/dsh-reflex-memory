// 一条命令跑完全部测试：
//   node test/run-all.mjs        （Node.js >= 22；或在插件目录跑 npm test）
// 逐个文件用 `node --test --test-reporter=tap` 子进程跑，汇总 pass/fail；任何失败 → 退出码 1。
import { spawnSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const TEST_DIR = dirname(fileURLToPath(import.meta.url))
const files = readdirSync(TEST_DIR).filter((f) => f.endsWith('.test.mjs')).sort()
if (files.length === 0) {
  console.error('没有找到 *.test.mjs')
  process.exit(1)
}

const totals = { tests: 0, pass: 0, fail: 0, skipped: 0 }
let anyFail = false
const summaryRows = []

for (const file of files) {
  const t0 = Date.now()
  const r = spawnSync(process.execPath, ['--test', '--test-reporter=tap', join(TEST_DIR, file)], {
    encoding: 'utf8',
    cwd: join(TEST_DIR, '..'),
    maxBuffer: 32 * 1024 * 1024,
  })
  const out = (r.stdout || '') + (r.stderr || '')
  const num = (label) => {
    const m = out.match(new RegExp('^# ' + label + ' (\\d+)\\s*$', 'm'))
    return m ? Number(m[1]) : 0
  }
  const tests = num('tests')
  const pass = num('pass')
  const fail = num('fail')
  const skipped = num('skipped')
  totals.tests += tests; totals.pass += pass; totals.fail += fail; totals.skipped += skipped
  const status = r.status === 0 && fail === 0 ? 'PASS' : 'FAIL'
  if (status === 'FAIL') anyFail = true
  summaryRows.push({ file, status, tests, pass, fail, skipped, ms: Date.now() - t0 })

  console.log(`\n=== ${file} → ${status} (tests=${tests} pass=${pass} fail=${fail} skipped=${skipped}, ${Date.now() - t0}ms) ===`)
  // 打印失败细节（若有）与每个用例的 ok/not ok 行摘要
  const lines = out.split(/\r?\n/)
  for (const line of lines) {
    if (/^(ok|not ok) \d+ - /.test(line)) console.log('  ' + line)
  }
  if (status === 'FAIL') {
    console.log('--- 失败输出摘录 ---')
    const idx = lines.findIndex((l) => l.trim() === 'not ok' || /^not ok /.test(l))
    const start = idx >= 0 ? Math.max(0, idx - 2) : Math.max(0, lines.length - 80)
    console.log(lines.slice(start, Math.min(lines.length, start + 120)).join('\n'))
    if (r.error) console.log('spawn error:', r.error.message)
  }
}

console.log('\n================ 汇总 ================')
for (const row of summaryRows) {
  console.log(`${row.status}  ${row.file.padEnd(30)} tests=${row.tests} pass=${row.pass} fail=${row.fail} skipped=${row.skipped}`)
}
console.log(`TOTAL: tests=${totals.tests} pass=${totals.pass} fail=${totals.fail} skipped=${totals.skipped}`)
process.exit(anyFail ? 1 : 0)
