/**
 * Bilibili URL recognition and normalization.
 * @module dsh-bili2music/bilibili
 */

import { USER_AGENT } from './exec.js'

/** Hosts whose links this plugin accepts. */
const ALLOWED_HOSTS = [
  'bilibili.com',
  'b23.tv',
  'bili2233.cn',
  'bili22.cn',
  'bili23.cn',
  'bili33.cn',
]

const SHORT_LINK_HOSTS = new Set(['b23.tv', 'bili2233.cn', 'bili22.cn', 'bili23.cn', 'bili33.cn'])

export class UrlError extends Error {}

function isAllowedHost(hostname) {
  const host = hostname.toLowerCase()
  return ALLOWED_HOSTS.some((allowed) => host === allowed || host.endsWith(`.${allowed}`))
}

/**
 * Recognize what a user-supplied link points at.
 * @param {string} input raw URL, short link, BV/av id, or bangumi link
 * @param {{signal?: AbortSignal}} [options]
 * @returns {Promise<{kind: 'video', bvid?: string, aid?: string, page?: number} | {kind: 'bangumi', epId?: string, seasonId?: string}>}
 */
export async function parseBilibiliInput(input, options = {}) {
  if (typeof input !== 'string') throw new UrlError('缺少 B 站链接')
  const raw = input.trim()
  if (raw.length === 0) throw new UrlError('缺少 B 站链接')

  const bare = raw.match(/^(BV[0-9A-Za-z]{10}|av\d+)$/i)
  if (bare) return bareId(bare[1])

  let url
  try {
    url = new URL(raw.startsWith('http') ? raw : `https://${raw}`)
  } catch {
    throw new UrlError(`不是 B 站链接或视频号: ${raw.slice(0, 120)}`)
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new UrlError('只支持 http(s) 的 B 站链接')
  }
  if (!isAllowedHost(url.hostname)) throw new UrlError(`不是 B 站域名: ${url.hostname}`)

  if (SHORT_LINK_HOSTS.has(url.hostname.toLowerCase())) {
    const resolved = await resolveShortLink(url, options)
    if (resolved) url = resolved
  }
  const page = Number(url.searchParams.get('p')) || undefined

  const ep = url.pathname.match(/\/bangumi\/play\/(ep\d+)/i)
  if (ep) return { kind: 'bangumi', epId: ep[1] }
  const ss = url.pathname.match(/\/bangumi\/play\/(ss\d+)/i)
  if (ss) return { kind: 'bangumi', seasonId: ss[1] }

  const video = url.pathname.match(/\/video\/(BV[0-9A-Za-z]{10}|av\d+)/i)
  if (video) return { ...bareId(video[1]), page }
  const list = url.searchParams.get('bvid')
  if (list && /^BV[0-9A-Za-z]{10}$/i.test(list)) return { ...bareId(list), page }
  const aid = url.searchParams.get('aid')
  if (aid && /^\d+$/.test(aid)) return { kind: 'video', aid }

  throw new UrlError(`无法从链接中识别视频: ${url.pathname}`)
}

function bareId(value) {
  if (/^BV/i.test(value)) return { kind: 'video', bvid: value }
  return { kind: 'video', aid: value.slice(2) }
}

async function resolveShortLink(url, options) {
  try {
    const response = await fetch(url.toString(), {
      redirect: 'follow',
      signal: options.signal,
      headers: { 'user-agent': USER_AGENT, 'accept': 'text/html,*/*' },
    })
    const finalUrl = response.url
    if (response.body) await response.body.cancel().catch(() => {})
    if (finalUrl && finalUrl !== url.toString()) return new URL(finalUrl)
  } catch {
    /* the link may already be a full URL after following redirects at request time */
  }
  return null
}
