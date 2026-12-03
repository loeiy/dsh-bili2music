/**
 * Direct calls to Bilibili's public web API: video info, WBI-signed playback
 * URLs, and DASH audio streams. No external downloader is involved.
 * @module dsh-bili2music/bilibili-api
 */

import { createHash } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { USER_AGENT } from './exec.js'

const API_ORIGIN = 'https://api.bilibili.com'
const REFERER = 'https://www.bilibili.com/'

/** Standard WBI mixin table published in many Bilibili client implementations. */
const MIXIN_KEY_ENC_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39,
  12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63,
  57, 62, 11, 36, 20, 34, 44, 52,
]

/** Failure reported by the Bilibili API, with an optional user hint. */
export class BiliApiError extends Error {
  constructor(code, message, hint) {
    super(message)
    this.name = 'BiliApiError'
    this.code = code
    this.hint = hint
  }
}

const ERROR_HINTS = {
  '-352': 'B 站风控拦截了请求，请稍后再试；登录可见的内容可在插件配置里设置 cookiesFile。',
  '-412': 'B 站风控拦截了请求，请稍后再试。',
  '-403': '该视频需要登录、付费或不在当前地区。',
  '-404': '视频不存在或已被删除。',
  '62002': '该视频不可见（可能已删除或仅作者可见）。',
  '62004': '该视频正在审核中。',
  '62012': '该视频仅 UP 主自己可见。',
  '10403': '该视频在当前地区不可播放。',
  '87007': '该视频是充电专属内容。',
  '87008': '该视频是充电专属内容。',
}

function headers(cookie) {
  /** @type {Record<string, string>} */
  const result = {
    'user-agent': USER_AGENT,
    'referer': REFERER,
    'origin': 'https://www.bilibili.com',
    'accept': 'application/json, text/plain, */*',
  }
  if (cookie) result.cookie = cookie
  return result
}

async function fetchJson(url, { cookie, signal, allowErrorCode = false } = {}) {
  let response
  try {
    response = await fetch(url, { headers: headers(cookie), signal })
  } catch (error) {
    if (error?.name === 'AbortError') throw error
    throw new BiliApiError('NETWORK', `连接 B 站失败: ${error?.message || error}`)
  }
  if (response.status === 412) {
    throw new BiliApiError(-412, 'B 站拒绝了请求 (HTTP 412)', ERROR_HINTS['-412'])
  }
  if (!response.ok) {
    throw new BiliApiError(response.status, `B 站返回 HTTP ${response.status}`)
  }
  let payload
  try {
    payload = await response.json()
  } catch {
    throw new BiliApiError('PARSE', 'B 站返回了无法解析的响应')
  }
  if (typeof payload?.code !== 'number') {
    throw new BiliApiError('PARSE', 'B 站返回了无法识别的响应')
  }
  if (payload.code !== 0) {
    if (allowErrorCode && payload.data !== undefined && payload.data !== null) return payload.data
    const hint = ERROR_HINTS[String(payload.code)] || ''
    throw new BiliApiError(payload.code, `B 站接口错误 ${payload.code}: ${payload.message || '未知错误'}`, hint)
  }
  return payload.data
}

/** Cached WBI signing keys (one fetch per hour). */
let wbiCache = null

async function getMixinKey(signal) {
  if (wbiCache && Date.now() < wbiCache.expiresAt) return wbiCache.mixinKey
  const payload = await fetchJson(`${API_ORIGIN}/x/web-interface/nav`, { signal, allowErrorCode: true })
  const imgUrl = payload?.wbi_img?.img_url ?? ''
  const subUrl = payload?.wbi_img?.sub_url ?? ''
  const imgKey = imgUrl.slice(imgUrl.lastIndexOf('/') + 1, imgUrl.lastIndexOf('.'))
  const subKey = subUrl.slice(subUrl.lastIndexOf('/') + 1, subUrl.lastIndexOf('.'))
  if (!imgKey || !subKey) throw new BiliApiError('WBI', '未能取得 B 站签名密钥')
  const raw = imgKey + subKey
  const mixinKey = MIXIN_KEY_ENC_TAB.map((index) => raw[index] ?? '').join('').slice(0, 32)
  wbiCache = { mixinKey, expiresAt: Date.now() + 60 * 60 * 1000 }
  return mixinKey
}

function signQuery(params, mixinKey) {
  const withTimestamp = { ...params, wts: Math.floor(Date.now() / 1000) }
  const query = Object.keys(withTimestamp)
    .sort()
    .map((key) => `${encodeURIComponent(key)}=${encodeURIComponent(String(withTimestamp[key]))}`)
    .join('&')
  const wRid = createHash('md5').update(query + mixinKey).digest('hex')
  return `${query}&w_rid=${wRid}`
}

/** Read current account state from the nav endpoint (works with or without login). */
export async function getLoginState(cookie, signal) {
  const data = await fetchJson(`${API_ORIGIN}/x/web-interface/nav`, { cookie, signal, allowErrorCode: true })
  const loggedIn = data?.isLogin === true
  return {
    loggedIn,
    uname: loggedIn ? String(data.uname || '') : '',
    vip: data?.vipStatus === 1 || data?.vip_status === 1,
    vipLabel: String(data?.vip_label || ''),
  }
}

/**
 * Fetch one video's metadata by BV id or aid.
 * @param {{bvid?: string, aid?: string, cookie?: string, signal?: AbortSignal}} request
 */
export async function getVideoInfo({ bvid, aid, cookie, signal }) {
  const query = bvid ? `bvid=${encodeURIComponent(bvid)}` : `aid=${encodeURIComponent(aid)}`
  const data = await fetchJson(`${API_ORIGIN}/x/web-interface/view?${query}`, { cookie, signal })
  if (!data || !Array.isArray(data.pages) || data.pages.length === 0) {
    throw new BiliApiError('EMPTY', '该视频没有可播放的分P')
  }
  return {
    bvid: String(data.bvid),
    aid: Number(data.aid),
    title: String(data.title || 'Untitled').trim(),
    uploader: String(data.owner?.name || 'Bilibili').trim(),
    cover: typeof data.pic === 'string' ? data.pic : '',
    duration: typeof data.duration === 'number' ? data.duration : null,
    pages: data.pages.map((page) => ({
      cid: Number(page.cid),
      page: Number(page.page),
      part: String(page.part || '').trim(),
      duration: typeof page.duration === 'number' ? page.duration : null,
    })),
  }
}

/**
 * Fetch DASH audio streams for one part.
 * @param {{bvid: string, cid: number, cookie?: string, signal?: AbortSignal}} request
 * @returns {Promise<Array<{id: number, bandwidth: number, codecs: string, urls: string[]}>>}
 */
export async function getAudioStreams({ bvid, cid, cookie, signal }) {
  const mixinKey = await getMixinKey(signal)
  const query = signQuery({ bvid, cid, fnval: '16', fourk: '1', fnver: '0' }, mixinKey)
  const data = await fetchJson(`${API_ORIGIN}/x/player/wbi/playurl?${query}`, { cookie, signal })
  const dash = data?.dash
  if (dash && Array.isArray(dash.audio) && dash.audio.length > 0) {
    return dash.audio
      .filter((stream) => typeof stream?.baseUrl === 'string')
      .map((stream) => ({
        id: Number(stream.id),
        bandwidth: Number(stream.bandwidth) || 0,
        codecs: String(stream.codecs || ''),
        urls: [stream.baseUrl, ...(Array.isArray(stream.backupUrl) ? stream.backupUrl : [])].filter(Boolean),
      }))
      .sort((left, right) => right.id - left.id || right.bandwidth - left.bandwidth)
  }
  throw new BiliApiError('NO_AUDIO', '没有找到可播放的音频流（该视频可能只有画面或受版权保护）')
}

/**
 * Download one DASH audio stream to a file, trying fallback URLs.
 * @param {{urls: string[], destination: string, cookie?: string, signal?: AbortSignal, onProgress?: (received: number, total: number|undefined) => void}} request
 */
export async function downloadAudioStream({ urls, destination, cookie, signal, onProgress }) {
  let lastError = null
  for (const url of urls) {
    try {
      const received = await downloadOnce(url, destination, { cookie, signal, onProgress })
      if (received < 32 * 1024) throw new Error(`audio stream is too small (${received} bytes)`)
      return received
    } catch (error) {
      if (error?.name === 'AbortError') throw error
      lastError = error
      if (signal?.aborted) throw error
    }
  }
  throw new BiliApiError('DOWNLOAD', `音频下载失败: ${lastError?.message || '没有可用的 CDN 地址'}`)
}

async function downloadOnce(url, destination, { cookie, signal, onProgress }) {
  let response
  try {
    response = await fetch(url, {
      signal,
      headers: {
        'user-agent': USER_AGENT,
        'referer': REFERER,
        'origin': 'https://www.bilibili.com',
        'accept': '*/*',
        ...(cookie ? { cookie } : {}),
      },
    })
  } catch (error) {
    if (error?.name === 'AbortError') throw error
    throw new Error(`network error: ${error?.message || error}`)
  }
  if (!response.ok || response.body === null) throw new Error(`HTTP ${response.status}`)
  const total = Number(response.headers.get('content-length')) || undefined
  let received = 0
  let lastReport = 0
  const body = Readable.fromWeb(response.body)
  body.on('data', (chunk) => {
    received += chunk.length
    if (onProgress && total) {
      const percent = Math.floor((received / total) * 100)
      if (percent >= lastReport + 10) {
        lastReport = percent
        onProgress(received, total)
      }
    }
  })
  await pipeline(body, createWriteStream(destination))
  return received
}
