#!/usr/bin/env node
// 公开前自检：扫描疑似密钥、个人路径、真实 IP、邮箱、带口令 URL。
// 用法：node scripts/scan-secrets.mjs [目录，默认仓库根]
// 退出码：0 干净；1 有命中。命中只打印文件名、行号、类别，不回显命中的正文。
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'

const root = resolve(process.argv[2] || '.')
const SKIP_DIRS = new Set(['.git', 'node_modules', '.tmp-test', '__pycache__', '.venv', 'dist'])
const TEXT_EXT = new Set(['.md', '.txt', '.js', '.mjs', '.cjs', '.json', '.jsonl', '.yml', '.yaml', '.py', '.toml', '.ini', '.cfg', '.bat', '.ps1', '.sh', '.html', '.css', '.ts', '.env', '.example'])

const patterns = [
  ['private-key-block', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['github-token', /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/],
  ['api-key-prefix', /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{16,}\b|\bAKIA[0-9A-Z]{16}\b|\bxox[baprs]-[A-Za-z0-9-]{10,}\b/],
  ['bearer-literal', /\bBearer\s+[A-Za-z0-9_\-.]{16,}\b/],
  ['windows-user-path', /\b[A-Za-z]:[\\/]+Users[\\/]+[^\\/\s"'`]+/i],
  ['unix-home-user', /(?:^|[^\w])\/(?:home|Users)\/[A-Za-z0-9._-]+\//],
  ['email-address', /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/],
  ['url-with-credentials', /https?:\/\/[^/\s:@]+:[^/\s@]+@/],
]

const ALLOW_LINE = /YOUR_[A-Z_]+|YOUR-|PLACEHOLDER|REPLACE_ME|example\.(?:com|org|net)|test-token|mock|placeholder|redacted/i

function isAllowedIPv4(ip) {
  if (ip === '127.0.0.1' || ip === '0.0.0.0') return true
  if (/^192\.0\.2\./.test(ip) || /^198\.51\.100\./.test(ip) || /^203\.0\.113\./.test(ip)) return true // RFC 5737 examples
  return false
}

const findings = []
function walk(dir) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    let st
    try { st = statSync(full) } catch { continue }
    if (st.isDirectory()) { if (!SKIP_DIRS.has(name)) walk(full); continue }
    const ext = name.includes('.') ? name.slice(name.lastIndexOf('.')).toLowerCase() : ''
    if (!TEXT_EXT.has(ext) && name !== 'LICENSE' && name !== 'Dockerfile') continue
    if (st.size > 2 * 1024 * 1024) continue
    let text
    try { text = readFileSync(full, 'utf8') } catch { continue }
    const lines = text.split(/\r?\n/)
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]
      if (line.length > 4000) continue
      for (const [kind, re] of patterns) {
        if (re.test(line) && !ALLOW_LINE.test(line)) findings.push({ file: relative(root, full), line: i + 1, kind })
      }
      const ips = line.match(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g) || []
      for (const ip of ips) {
        if (!isAllowedIPv4(ip)) { findings.push({ file: relative(root, full), line: i + 1, kind: 'ipv4-address' }); break }
      }
    }
  }
}
walk(root)

if (findings.length) {
  console.error(`[scan-secrets] ${findings.length} potential issue(s):`)
  for (const f of findings) console.error(`  ${f.file}:${f.line}  ${f.kind}`)
  process.exit(1)
}
console.log('[scan-secrets] clean')
