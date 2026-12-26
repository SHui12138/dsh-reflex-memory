// 宿主 @deepseek-ai/dsh-llm 的解析。
// 生产：动态 import('@deepseek-ai/dsh-llm')，只用公开的 createUserMessage / createMessage（自带非空 id）。
// 隔离测试目录解析不到这个包 → 由调用方注入等价的 provider（见 test/helpers/fake-llm.mjs）。
// 解析失败不手写缺 id 的消息对象，而是明确报错（由 index.mjs 记 warn，功能停用）。

export const HOST_LLM_SPECIFIER = '@deepseek-ai/dsh-llm'

/**
 * @param {string} [specifier]
 * @returns {Promise<{createUserMessage: Function, createMessage: Function}>}
 */
export async function resolveHostLlm(specifier = HOST_LLM_SPECIFIER) {
  let mod
  try {
    mod = await import(specifier)
  } catch (e) {
    const err = new Error(`无法解析宿主包 ${specifier}：${String((e && e.message) || e)}`)
    err.code = 'DSH_LLM_UNAVAILABLE'
    throw err
  }
  if (typeof mod?.createUserMessage !== 'function' || typeof mod?.createMessage !== 'function') {
    const err = new Error(`宿主包 ${specifier} 缺少 createUserMessage/createMessage 导出`)
    err.code = 'DSH_LLM_INCOMPLETE'
    throw err
  }
  return { createUserMessage: mod.createUserMessage, createMessage: mod.createMessage }
}
