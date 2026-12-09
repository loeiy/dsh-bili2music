/**
 * Bilibili QR-code login: create a scannable login session, poll its state, and
 * persist the resulting cookie through the shared login storage.
 * @module dsh-bili2music/qr-login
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

/** Cookie names carried by the URL the poll endpoint returns on success. */
const LOGIN_COOKIE_NAMES = ['SESSDATA', 'bili_jct', 'DedeUserID', 'DedeUserID__ckMd5', 'sid']

function headers() {
  return {
    'user-agent': USER_AGENT,
    'referer': REFERER,
    'origin': 'https://www.bilibili.com',
    'accept': 'application/json, text/plain, */*',
  }
}

async function fetchPassport(url, signal) {
  let response
  try {
    response = await fetch(url, { headers: headers(), signal })
  } catch (error) {
    if (error?.name === 'AbortError') throw error
    throw new BiliApiError('NETWORK', `连接 B 站通行证接口失败: ${error?.message || error}`)
  }
  if (!response.ok) throw new BiliApiError(response.status, `B 站通行证接口返回 HTTP ${response.status}`)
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
  return payload.data ?? {}
}

/**
 * Pack a QR matrix into base64 bits (row-major, most significant bit first) so
 * the client panel can draw it without shipping its own QR encoder.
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
  const data = await fetchPassport(`${PASSPORT_ORIGIN}/x/passport-login/web/qrcode/generate`, options.signal)
  const key = String(data.qrcode_key ?? '')
  const loginUrl = String(data.url ?? '')
  if (!key || !loginUrl) throw new BiliApiError('QR_GENERATE', 'B 站没有返回二维码信息，请稍后重试')
  const matrix = renderQrMatrix(loginUrl)
  return { key, loginUrl, size: matrix.size, bits: matrix.bits }
}

/**
 * Pull the login cookie out of the URL returned once a scan is confirmed.
 * @param {string} value
 * @returns {string} Cookie header value, empty when nothing usable is present
 */
function cookieFromLoginUrl(value) {
  let parsed
  try {
    parsed = new URL(value)
  } catch {
    return ''
  }
  const pairs = []
  for (const name of LOGIN_COOKIE_NAMES) {
    const found = parsed.searchParams.get(name)
    if (found) pairs.push(`${name}=${found}`)
  }
  return pairs.join('; ')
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
  const data = await fetchPassport(
    `${PASSPORT_ORIGIN}/x/passport-login/web/qrcode/poll?qrcode_key=${encodeURIComponent(trimmed)}`,
    options.signal,
  )
  const code = typeof data.code === 'number' ? data.code : -1
  if (code === 0) {
    const cookie = cookieFromLoginUrl(String(data.url ?? ''))
    if (!cookie) throw new BiliApiError('QR_COOKIE', '扫码成功但 B 站没有返回登录 Cookie，请重试')
    const account = await saveLoginCookie(cookie, { signal: options.signal })
    return { state: QR_STATE.CONFIRMED, code, account, message: data.message }
  }
  const state = POLL_STATES[code] ?? QR_STATE.UNKNOWN
  return { state, code, message: data.message }
}
