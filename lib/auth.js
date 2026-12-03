/**
 * Login state handling: resolve a Cookie header from config, the saved login
 * file, or a browser cookie export; validate it against Bilibili; persist it.
 * @module dsh-bili2music/auth
 */

import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { BiliApiError, getLoginState } from './bilibili-api.js'
import { DATA_DIR } from './paths.js'

/** Cookies saved by `/bili login`, in Netscape format (like a browser export). */
export const STORED_COOKIE_FILE = path.join(DATA_DIR, 'cookies.txt')

const COOKIE_NAME = /^[A-Za-z0-9_.-]+$/

/**
 * Read a Netscape-format cookie file into a Cookie header for bilibili.com.
 * @param {string} file absolute path
 * @returns {Promise<string>}
 */
export async function loadCookieFile(file) {
  if (!file) return ''
  let text
  try {
    text = await readFile(file, 'utf8')
  } catch {
    return ''
  }
  const pairs = []
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed.length === 0 || trimmed.startsWith('#')) continue
    const fields = trimmed.split('\t')
    if (fields.length < 7) continue
    const [domain, , , , , name, value] = fields
    if (!/(^|\.)bilibili\.com$/i.test(domain.replace(/^\./, ''))) continue
    if (!name || !COOKIE_NAME.test(name)) continue
    pairs.push(`${name}=${value}`)
  }
  return pairs.join('; ')
}

/**
 * Normalize user input into a Cookie header value: either a full cookie string
 * (`SESSDATA=...; bili_jct=...`) or a bare SESSDATA value.
 * @param {string} raw
 * @returns {string}
 */
export function normalizeCookieInput(raw) {
  const text = String(raw ?? '').trim()
  if (text.length === 0) return ''
  if (/[=;]/.test(text)) {
    return text
      .split(/;\s*/)
      .map((pair) => pair.trim())
      .filter((pair) => {
        const index = pair.indexOf('=')
        return index > 0 && COOKIE_NAME.test(pair.slice(0, index))
      })
      .join('; ')
  }
  return `SESSDATA=${text}`
}

/**
 * Resolve the Cookie header for API calls. Priority:
 * explicit config cookie > configured cookie file > `/bili login` saved file.
 * @param {{cookie?: string, cookiesFile?: string}} config
 * @returns {Promise<string>}
 */
export async function resolveCookie(config) {
  if (config.cookie && String(config.cookie).trim()) return normalizeCookieInput(config.cookie)
  if (config.cookiesFile) {
    const fromFile = await loadCookieFile(config.cookiesFile)
    if (fromFile) return fromFile
  }
  return loadCookieFile(STORED_COOKIE_FILE)
}

/**
 * Validate and persist a login cookie.
 * @param {string} raw SESSDATA value or full cookie string
 * @param {{signal?: AbortSignal}} [options]
 * @returns {Promise<{loggedIn: boolean, uname: string, vip: boolean, vipLabel: string}>}
 */
export async function saveLoginCookie(raw, options = {}) {
  const header = normalizeCookieInput(raw)
  if (!header) throw new BiliApiError('NO_COOKIE', '请输入 SESSDATA 或整段 Cookie')
  const state = await getLoginState(header, options.signal)
  if (!state.loggedIn) {
    throw new BiliApiError('NOT_LOGGED_IN', 'Cookie 无效或已过期，请重新从浏览器复制 SESSDATA')
  }
  await mkdir(DATA_DIR, { recursive: true })
  const lines = ['# Netscape HTTP Cookie File', '# Saved by dsh-bili2music /bili login']
  for (const pair of header.split(/;\s*/)) {
    const index = pair.indexOf('=')
    if (index <= 0) continue
    const name = pair.slice(0, index)
    const value = pair.slice(index + 1)
    lines.push(['.bilibili.com', 'TRUE', '/', 'FALSE', '0', name, value].join('\t'))
  }
  await writeFile(STORED_COOKIE_FILE, `${lines.join('\n')}\n`, { mode: 0o600 })
  if (process.platform !== 'win32') await chmod(STORED_COOKIE_FILE, 0o600).catch(() => {})
  return state
}

/** Remove the saved login cookie. */
export async function clearLoginCookie() {
  await rm(STORED_COOKIE_FILE, { force: true })
}

/**
 * Current login state for the configured cookie.
 * @param {{cookie?: string, cookiesFile?: string}} config
 * @param {AbortSignal} [signal]
 */
export async function currentLoginState(config, signal) {
  const cookie = await resolveCookie(config)
  const state = await getLoginState(cookie, signal)
  return { ...state, source: cookie ? (config.cookie ? 'config' : config.cookiesFile ? 'file' : 'saved') : 'none' }
}
