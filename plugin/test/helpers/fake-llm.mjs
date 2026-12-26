// 隔离测试用的 @deepseek-ai/dsh-llm 等价替身：行为对齐宿主 createMessage / createUserMessage
// （structuredClone + 生成非空 randomUUID id + 深度冻结；createUserMessage 补 role:'user'）。
import { randomUUID } from 'node:crypto'

function deepFreeze(v) {
  if (v && typeof v === 'object' && !Object.isFrozen(v)) {
    Object.freeze(v)
    for (const k of Object.keys(v)) deepFreeze(v[k])
  }
  return v
}

export function createFakeLlm() {
  const calls = { createMessage: 0, createUserMessage: 0 }
  return {
    calls,
    createMessage(input) {
      calls.createMessage++
      return deepFreeze({ ...structuredClone(input), id: randomUUID() })
    },
    createUserMessage(input) {
      calls.createUserMessage++
      return deepFreeze({ ...structuredClone(input), role: 'user', id: randomUUID() })
    },
  }
}

/** 故意坏的工厂：返回缺 id 的消息，用来验证插件不会把缺 id 的消息塞进 decision。 */
export function createBrokenLlm() {
  const calls = { createMessage: 0, createUserMessage: 0 }
  return {
    calls,
    createMessage(input) {
      calls.createMessage++
      return { ...structuredClone(input), role: 'system' } // 没有 id
    },
    createUserMessage(input) {
      calls.createUserMessage++
      return { ...structuredClone(input), role: 'user' } // 没有 id
    },
  }
}
