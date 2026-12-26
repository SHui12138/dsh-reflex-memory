// 查询词清洗：只处理 payload.messages 里 source.kind === 'user' 的本轮新输入。
// 思路参考 dsh-world 的 extractRecallSourceText（渠道包裹/快照），但这里独立实现，不 import 它的私有模块。
import { MAX_QUERY_CHARS } from './constants.mjs'

const SNAPSHOT_HEADING = '【本次消息快照】'
const QUOTED_BLOCK = /(?:^|\r?\n)【引用 \{[^\r\n]*\}】(?:\r?\n>[^\r\n]*)*/gu
const CHANNEL_HEADER_LINE = /^【(?:消息来源 \{.*\}|[^【】\n]*，chatId [^【】\n]+)】$/u
const DSH_IM_BLOCK = /<dsh_im_([a-zA-Z0-9_-]+)\b[^>]*>[\s\S]*?<\/dsh_im_\1>/gi
const DSH_IM_TAG = /<\/?dsh_im_[a-zA-Z0-9_-]*\b[^>]*>/gi
const IMAGE_NOTICE = '【收到微信图片】'

/** 去掉渠道头、引用块、<dsh_im_*> 包裹与空行。 */
export function stripChannelWrappers(raw) {
  let s = String(raw ?? '')
  s = s.replace(QUOTED_BLOCK, '')
  s = s.replace(DSH_IM_BLOCK, ' ')
  s = s.replace(DSH_IM_TAG, ' ')
  const lines = s.split(/\r?\n/u).map((line) => line.trim()).filter((line) => {
    if (!line) return false
    if (line === IMAGE_NOTICE) return false
    if (CHANNEL_HEADER_LINE.test(line)) return false
    return true
  })
  return lines.join('\n').trim()
}

/** 单段文本清洗：若含「本次消息快照」就解析其中 messages[].text；解析失败退回普通清洗。 */
export function cleanText(raw) {
  const text = String(raw ?? '')
  const index = text.indexOf(SNAPSHOT_HEADING)
  if (index !== -1) {
    const after = text.slice(index + SNAPSHOT_HEADING.length)
    const start = after.indexOf('{')
    if (start !== -1) {
      let parsed
      const firstLine = after.slice(start).split(/\r?\n/u, 1)[0]?.trim() ?? ''
      try {
        parsed = JSON.parse(firstLine)
      } catch {
        const end = after.lastIndexOf('}')
        if (end > start) {
          try { parsed = JSON.parse(after.slice(start, end + 1)) } catch { parsed = undefined }
        }
      }
      if (parsed && Array.isArray(parsed.messages)) {
        return parsed.messages
          .map((item) => (typeof item?.text === 'string' ? stripChannelWrappers(item.text) : ''))
          .filter(Boolean)
          .join('\n')
          .trim()
      }
    }
  }
  return stripChannelWrappers(text)
}

/** 取一条消息的 text 块（兼容 content 为字符串的极端情况）。 */
export function textBlocksOf(message) {
  const content = message?.content
  if (typeof content === 'string') return [content]
  if (!Array.isArray(content)) return []
  const out = []
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') out.push(block.text)
  }
  return out
}

/**
 * 从本轮 fresh 消息里拼出查询词。
 * @param {Array} freshMessages payload.messages（这里仍会再过滤一次 kind==='user' 兜底）
 * @returns {{ text: string, chars: number, rawChars: number, truncated: boolean }}
 */
export function buildQuery(freshMessages, maxChars = MAX_QUERY_CHARS) {
  const parts = []
  for (const m of Array.isArray(freshMessages) ? freshMessages : []) {
    if (m?.source?.kind !== 'user') continue
    const cleaned = textBlocksOf(m).map((t) => cleanText(t)).filter(Boolean)
    if (cleaned.length) parts.push(cleaned.join('\n'))
  }
  let text = parts.join('\n').trim()
  const rawChars = Array.from(text).length
  const limit = Number.isFinite(maxChars) && maxChars > 0 ? Math.floor(maxChars) : MAX_QUERY_CHARS
  let truncated = false
  let chars = rawChars
  if (rawChars > limit) {
    const cps = Array.from(text)
    // 2026-12-25：超预算不再只截开头，保留「开头 + 结尾」——开头带主题，结尾带问题/结论。
    const head = Math.floor(limit * 0.45)
    const tail = limit - head - 1
    text = cps.slice(0, head).join('') + '\n' + cps.slice(-tail).join('')
    chars = head + 1 + tail
    truncated = true
  }
  return { text, chars, rawChars, truncated }
}
