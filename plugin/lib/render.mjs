// 渲染与预算：把网关 results 变成带 <recall> 的注入文本。
// 规则：按返回顺序取，最多 topN 条；正文 < > & 转义，属性 date/speaker 也转义；
//       每条是一个完整块，装不下就整块丢（继续看后面的块），绝不截半句；
//       总长（含固定说明头与标签）≤ maxChars。
import { RECALL_HEADER } from './constants.mjs'

export function escapeXmlText(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

export function escapeXmlAttr(value) {
  return escapeXmlText(value)
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

/** 单条结果 → 一个完整 <item> 块。 */
export function renderItem(result) {
  const date = escapeXmlAttr(String(result?.date ?? '').trim() || '未知')
  const speaker = String(result?.speaker ?? '').trim()
  const speakerAttr = speaker ? ` speaker="${escapeXmlAttr(speaker)}"` : ''
  const body = escapeXmlText(String(result?.text ?? '').trim())
  return `<item date="${date}"${speakerAttr}>${body}</item>`
}

/**
 * @param {Array} results 网关 results（已按返回顺序）
 * @param {{ maxChars: number, topN: number, header?: string }} options
 * @returns {{ text: string, kept: number, dropped: number, usedChars: number, considered: number }}
 */
export function renderRecall(results, { maxChars, topN, header = RECALL_HEADER } = {}) {
  const list = Array.isArray(results) ? results.slice(0, Math.max(0, Math.floor(Number(topN) || 0))) : []
  const budget = Math.max(0, Math.floor(Number(maxChars) || 0))
  const open = '<recall>'
  const close = '</recall>'
  const blocks = []
  let dropped = 0
  // 初始长度 = 说明头 + \n + <recall> + \n + \n + </recall>
  let total = header.length + 1 + open.length + 1 + close.length

  for (const r of list) {
    const bodyText = String(r?.text ?? '').trim()
    if (!bodyText) { dropped++; continue }
    const item = renderItem(r)
    const add = item.length + (blocks.length ? 1 : 0) // 块间换行
    if (total + add > budget) { dropped++; continue } // 整块丢，不截断
    blocks.push(item)
    total += add
  }

  if (!blocks.length) {
    return { text: '', kept: 0, dropped, usedChars: 0, considered: list.length }
  }
  const text = `${header}\n${open}\n${blocks.join('\n')}\n${close}`
  return { text, kept: blocks.length, dropped, usedChars: text.length, considered: list.length }
}
