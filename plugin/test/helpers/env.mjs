// 测试期路径：所有临时配置/凭据只落在插件目录下的 .tmp-test/test-tmp/（不进仓库，跑完清理）。
import { fileURLToPath } from 'node:url'
import { dirname, join, resolve } from 'node:path'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'

export const HELPERS_DIR = dirname(fileURLToPath(import.meta.url))
export const TEST_DIR = resolve(HELPERS_DIR, '..')
export const PLUGIN_ROOT = resolve(TEST_DIR, '..')
export const STATE_ROOT = join(PLUGIN_ROOT, '.tmp-test')
export const TEST_TMP_ROOT = join(STATE_ROOT, 'test-tmp')

export function makeTempState(tag = 'case') {
  mkdirSync(TEST_TMP_ROOT, { recursive: true })
  return mkdtempSync(join(TEST_TMP_ROOT, tag + '-'))
}

export function cleanupDir(dir) {
  if (!dir || !dir.startsWith(TEST_TMP_ROOT)) return
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) } catch { /* ignore */ }
}
