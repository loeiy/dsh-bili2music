/**
 * Bilibili QR-code login: create a scannable login session, poll its state, and
 * persist the resulting cookie through the shared login storage.
 * @module bili2music/qr-login
 */

import { saveLoginCookie } from './auth.js'
import { BiliApiError } from './bilibili-api.js'
import { USER_AGENT } from './exec.js'
import qrcode from './qr.js'

const PASSPORT_ORIGIN = 'https://passport.bilibili.com'
const REFERER = 'https://www.bilibili.com/'

/** States reported by {@link pollQrLogin}. */
export const QR_STATE = Object.freeze({
  PENDING: 'pending',
  SCANNED: 'scanned',
  CONFIRMED: 'confirmed',
  EXPIRED: 'expired',
  UNKNOWN: 'unknown',
})

/** Inner `data.code` values the poll endpoint returns before confirmation. */
const POLL_STATES = {
  86101: QR_STATE.PENDING,
  86090: QR_STATE.SCANNED,
  86038: QR_STATE.EXPIRED,
}

/** Cookie names needed for authenticated Bilibili web API calls. */
const LOGIN_COOKIE_NAMES = ['SESSDATA', 'bili_jct', 'DedeUserID', 'DedeUserID__ckMd5', 'sid']

function headers() {
  return {
    'user-agent': USER_AGENT,
    'referer': REFERER,
    'origin': 'https://www.bilibili.com',
    'accept': 'application/json, text/plain, */*',
  }
}

function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError())
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(abortError())
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function abortError() {
  const error = new Error('转换已取消')
  error.name = 'AbortError'
  return error
}

/**
 * One passport API call. Returns the payload data plus any Set-Cookie headers:
 * the QR poll endpoint may hand the login cookies back either in `data.url`
 * or as response cookies, depending on the account/flow.
 */
async function fetchPassportOnce(url, signal) {
  let response
  try {
    response = await fetch(url, { headers: headers(), signal })
  } catch (error) {
    if (error?.name === 'AbortError') throw error
    const detail = error?.cause?.code || error?.cause?.message || error?.message || '网络不可达'
    throw new BiliApiError('NETWORK', `连接 B 站通行证接口失败: ${detail}`)
  }
  if (!response.ok) {
    throw new BiliApiError(response.status, `B 站通行证接口返回 HTTP ${response.status}`)
  }
  let payload
  try {
    payload = await response.json()
  } catch {
    throw new BiliApiError('PARSE', 'B 站通行证接口返回了无法解析的响应')
  }
  if (typeof payload?.code !== 'number') {
    throw new BiliApiError('PARSE', 'B 站通行证接口返回了无法识别的响应')
  }
  if (payload.code !== 0) {
    throw new BiliApiError(payload.code, `B 站接口错误 ${payload.code}: ${payload.message || '未知错误'}`)
  }
  let setCookies = []
  try {
    setCookies = response.headers.getSetCookie?.() ?? []
  } catch {
    setCookies = []
  }
  return { data: payload.data ?? {}, setCookies }
}

/** Retry transient network failures a couple of times before giving up. */
async function fetchPassport(url, signal) {
  let lastError
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await fetchPassportOnce(url, signal)
    } catch (error) {
      if (error?.name === 'AbortError') throw error
      if (error instanceof BiliApiError && error.code !== 'NETWORK') throw error
      lastError = error
      if (attempt < 2) await delay(700 * (attempt + 1), signal)
    }
  }
  throw lastError
}

/**
 * Pack a QR matrix into base64 bits (row-major, most significant bit first) so
 * a UI can draw it without shipping its own QR encoder.
 * @param {{getModuleCount: () => number, isDark: (row: number, col: number) => boolean}} qr
 * @returns {{size: number, bits: string}}
 */
function packMatrix(qr) {
  const size = qr.getModuleCount()
  const bytes = new Uint8Array(Math.ceil((size * size) / 8))
  for (let row = 0; row < size; row += 1) {
    for (let col = 0; col < size; col += 1) {
      if (!qr.isDark(row, col)) continue
      const index = row * size + col
      bytes[index >> 3] |= 0x80 >> (index & 7)
    }
  }
  return { size, bits: Buffer.from(bytes).toString('base64') }
}

/**
 * Encode text as a QR matrix.
 * @param {string} text
 * @param {'L'|'M'|'Q'|'H'} [errorCorrectionLevel]
 * @returns {{size: number, bits: string}}
 */
export function renderQrMatrix(text, errorCorrectionLevel = 'M') {
  const qr = qrcode(0, errorCorrectionLevel)
  qr.addData(text)
  qr.make()
  return packMatrix(qr)
}

/**
 * Start a QR login session.
 * @param {{signal?: AbortSignal}} [options]
 * @returns {Promise<{key: string, loginUrl: string, size: number, bits: string}>}
 */
export async function startQrLogin(options = {}) {
  const { data } = await fetchPassport(`${PASSPORT_ORIGIN}/x/passport-login/web/qrcode/generate`, options.signal)
  const key = String(data.qrcode_key ?? '')
  const loginUrl = String(data.url ?? '')
  if (!key || !loginUrl) throw new BiliApiError('QR_GENERATE', 'B 站没有返回二维码信息，请稍后重试')
  const matrix = renderQrMatrix(loginUrl)
  return { key, loginUrl, size: matrix.size, bits: matrix.bits }
}

/**
 * Collect login cookie pairs from whatever carrier the poll response used.
 * @param {string} value URL or bare query string returned in `data.url`
 * @param {string[]} setCookies Set-Cookie header values from the poll response
 * @returns {string} Cookie header value ('' when nothing usable was found)
 */
function cookieFromPollResponse(value, setCookies) {
  const found = new Map()

  const absorbUrl = (candidate) => {
    const raw = String(candidate || '').trim()
    if (!raw) return
    try {
      const parsed = new URL(raw)
      for (const [name, val] of parsed.searchParams) if (val) found.set(name, val)
      return
    } catch {
      /* not an absolute URL; fall through to query parsing */
    }
    const query = raw.includes('?') ? raw.slice(raw.indexOf('?') + 1) : raw
    for (const pair of query.split('&')) {
      const index = pair.indexOf('=')
      if (index <= 0) continue
      try {
        found.set(decodeURIComponent(pair.slice(0, index)), decodeURIComponent(pair.slice(index + 1)))
      } catch {
        /* ignore malformed pairs */
      }
    }
  }

  absorbUrl(value)

  for (const header of setCookies) {
    const [pair] = String(header).split(';')
    const index = pair.indexOf('=')
    if (index <= 0) continue
    const name = pair.slice(0, index).trim()
    if (LOGIN_COOKIE_NAMES.includes(name)) found.set(name, pair.slice(index + 1).trim())
  }

  const pairs = []
  for (const name of LOGIN_COOKIE_NAMES) {
    const val = found.get(name)
    if (val) pairs.push(`${name}=${val}`)
  }
  return pairs.join('; ')
}

/** Poll the endpoint once, keeping the payload and any response cookies. */
async function pollOnce(key, signal) {
  const { data, setCookies } = await fetchPassport(
    `${PASSPORT_ORIGIN}/x/passport-login/web/qrcode/poll?qrcode_key=${encodeURIComponent(key)}`,
    signal,
  )
  return { data, setCookies, code: typeof data.code === 'number' ? data.code : -1 }
}

/**
 * Poll one QR login session. A confirmed scan validates and saves the cookie.
 * @param {string} key `qrcode_key` from {@link startQrLogin}
 * @param {{signal?: AbortSignal}} [options]
 * @returns {Promise<{state: string, code?: number, message?: string, account?: {loggedIn: boolean, uname: string, vip: boolean, vipLabel: string}}>}
 */
export async function pollQrLogin(key, options = {}) {
  const trimmed = String(key ?? '').trim()
  if (!trimmed) throw new BiliApiError('QR_KEY', '缺少二维码 key')

  let poll = await pollOnce(trimmed, options.signal)
  if (poll.code !== 0) {
    const state = POLL_STATES[poll.code] ?? QR_STATE.UNKNOWN
    return { state, code: poll.code, message: poll.data.message }
  }

  let cookie = cookieFromPollResponse(poll.data.url, poll.setCookies)
  if (!cookie) {
    // The confirm response occasionally lands without the cookie carrier; a
    // second poll usually carries it. Keep the first payload for diagnostics.
    await delay(500, options.signal)
    const retry = await pollOnce(trimmed, options.signal)
    if (retry.code === 0) cookie = cookieFromPollResponse(retry.data.url, retry.setCookies)
  }
  if (!cookie) {
    const carriers = [
      `url=${poll.data.url ? '有' : '无'}`,
      `Set-Cookie=${poll.setCookies.length} 条`,
      `返回字段=${Object.keys(poll.data).join(',') || '空'}`,
    ].join('，')
    throw new BiliApiError('QR_COOKIE', `扫码成功但没拿到登录 Cookie（${carriers}）`)
  }

  const account = await saveLoginCookie(cookie, { signal: options.signal })
  return { state: QR_STATE.CONFIRMED, code: 0, account, message: poll.data.message }
}
