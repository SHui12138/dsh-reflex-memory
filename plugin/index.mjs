// dsh-xike-reflex-memory —— 宿主入口（Cordis 插件）。
// apply(ctx, config)：config 来自 cordis.patch.yml 的宿主默认层；
// 用户保存的设置文件路径：config.configPath（仅测试/沙箱用）> 环境变量 DSH_XIKE_REFLEX_MEMORY_CONFIG
//   > $DSH_HOME/xike-reflex-memory/config.json（缺省 ~/.dsh/xike-reflex-memory/config.json）。
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createReflexPlugin } from './lib/plugin.mjs'
import { resolveHostLlm } from './lib/llm.mjs'

export const name = 'xike-reflex-memory'
export const inject = ['webServer']

/** 默认的用户配置落盘路径（上线后才会写这里；原型/测试务必用参数或环境变量改道）。 */
export function defaultConfigPath(env = process.env) {
  if (env.DSH_XIKE_REFLEX_MEMORY_CONFIG) return env.DSH_XIKE_REFLEX_MEMORY_CONFIG
  const home = env.DSH_HOME || join(homedir(), '.dsh')
  return join(home, 'xike-reflex-memory', 'config.json')
}

// 生产入口动态解析宿主公开包；解析失败不手写缺 id 的消息对象，而是记下错误并在 apply 时明确 warn。
let hostLlm = null
let hostLlmError = null
try {
  hostLlm = await resolveHostLlm()
} catch (e) {
  hostLlmError = e
}

export function apply(ctx, config = {}) {
  try {
    const configPath = (config && typeof config.configPath === 'string' && config.configPath)
      ? config.configPath
      : defaultConfigPath()
    const plugin = createReflexPlugin({
      ctx,
      hostConfig: config,
      configPath,
      llm: hostLlm,
      llmError: hostLlmError,
    })
    plugin.install()
    return plugin
  } catch (e) {
    try { ctx?.logger?.warn?.('[xike-reflex-memory] apply failed: ' + String((e && e.message) || e)) } catch { /* ignore */ }
    return null
  }
}
