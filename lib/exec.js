/**
 * Child-process and HTTP helpers with cooperative cancellation.
 * @module dsh-bili2music/exec
 */

import { spawn } from 'node:child_process'
import { createWriteStream } from 'node:fs'
import { mkdir, rename, rm } from 'node:fs/promises'
import path from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'

/** Browser-like User-Agent; Bilibili's CDN rejects some library defaults. */
export const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'

/** Kill a spawned process and, on Windows, its whole tree. */
function killTree(child) {
  if (!child || child.killed) return
  try {
    if (process.platform === 'win32' && child.pid) {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => {})
    } else {
      child.kill('SIGTERM')
    }
  } catch {
    /* best effort */
  }
}

/**
 * Run a command, capturing bounded stdout/stderr.
 * @param {string} command executable path
 * @param {string[]} args arguments
 * @param {{signal?: AbortSignal, cwd?: string, timeoutMs?: number, maxOutput?: number}} [options]
 * @returns {Promise<{code: number|null, stdout: string, stderr: string, timedOut: boolean}>}
 */
export function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const maxOutput = options.maxOutput ?? 12 * 1024 * 1024
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let settled = false
    const child = spawn(command, args, {
      cwd: options.cwd,
      windowsHide: true,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const timer = options.timeoutMs
      ? setTimeout(() => { timedOut = true; killTree(child) }, options.timeoutMs)
      : undefined
    const onAbort = () => killTree(child)
    if (options.signal) {
      if (options.signal.aborted) {
        killTree(child)
      } else {
        options.signal.addEventListener('abort', onAbort, { once: true })
      }
    }
    const cleanup = () => {
      if (timer) clearTimeout(timer)
      if (options.signal) options.signal.removeEventListener('abort', onAbort)
    }
    child.stdout?.on('data', (chunk) => {
      if (stdout.length < maxOutput) stdout += chunk.toString('utf8')
    })
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < maxOutput) stderr += chunk.toString('utf8')
    })
    child.on('error', (error) => {
      if (settled) return
      settled = true
      cleanup()
      reject(error)
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      cleanup()
      resolve({ code, stdout, stderr, timedOut })
    })
  })
}

/**
 * Download a URL to a file atomically, following redirects.
 * @param {string} url source
 * @param {string} destination final path
 * @param {{signal?: AbortSignal, onProgress?: (bytes: number, total: number|undefined) => void, headers?: Record<string,string>}} [options]
 * @returns {Promise<number>} bytes written
 */
export async function downloadFile(url, destination, options = {}) {
  await mkdir(path.dirname(destination), { recursive: true })
  const temporary = `${destination}.part`
  const response = await fetch(url, {
    redirect: 'follow',
    signal: options.signal,
    headers: {
      'user-agent': USER_AGENT,
      'accept': '*/*',
      ...options.headers,
    },
  })
  if (!response.ok) throw new Error(`download failed: HTTP ${response.status} for ${url}`)
  const total = Number(response.headers.get('content-length')) || undefined
  let received = 0
  const body = Readable.fromWeb(response.body)
  if (options.onProgress) {
    body.on('data', (chunk) => {
      received += chunk.length
      options.onProgress(received, total)
    })
  }
  try {
    await pipeline(body, createWriteStream(temporary))
    await rm(destination, { force: true })
    await rename(temporary, destination)
  } catch (error) {
    await rm(temporary, { force: true })
    throw error
  }
  return received
}

/** Fetch a small binary (cover image) with Bilibili-friendly headers. */
export async function fetchBuffer(url, options = {}) {
  const response = await fetch(url, {
    redirect: 'follow',
    signal: options.signal,
    headers: {
      'user-agent': USER_AGENT,
      'referer': 'https://www.bilibili.com/',
      'accept': 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
      ...options.headers,
    },
  })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  if (response.body === null) throw new Error('empty response body')
  const buffer = Buffer.from(await response.arrayBuffer())
  if (buffer.length > 32 * 1024 * 1024) throw new Error('image too large')
  return buffer
}
