/**
 * Locate or provision the single external dependency: ffmpeg.
 * @module dsh-bili2music/binaries
 */

import { chmod, mkdir, rename, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import { downloadFile, run } from './exec.js'
import { BIN_DIR, TEMP_DIR } from './paths.js'

/** Directory-relative name of the provisioned ffmpeg executable. */
export const FFMPEG_NAME = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'

/** Single-file ffmpeg build for each supported platform (from the ffmpeg-static project). */
function ffmpegAsset() {
  const platform = process.platform
  const arch = process.arch
  if (platform === 'win32') return 'ffmpeg-win32-x64'
  if (platform === 'darwin') return arch === 'arm64' ? 'ffmpeg-darwin-arm64' : 'ffmpeg-darwin-x64'
  if (platform === 'linux') return arch === 'arm64' ? 'ffmpeg-linux-arm64' : 'ffmpeg-linux-x64'
  return null
}

const FFMPEG_URL = (asset) => `https://github.com/eugeneware/ffmpeg-static/releases/download/b6.0/${asset}`
const MIN_FFMPEG_BYTES = 20 * 1024 * 1024

async function fileExists(file) {
  try {
    const info = await stat(file)
    return info.isFile() && info.size > 0
  } catch {
    return false
  }
}

/** Find ffmpeg on PATH; returns null when it is not installed there. */
async function ffmpegFromPath() {
  const result = await run(process.platform === 'win32' ? 'where' : 'which', ['ffmpeg'], { timeoutMs: 10_000 }).catch(() => null)
  if (!result || result.code !== 0) return null
  const found = result.stdout.trim().split(/\r?\n/).filter(Boolean)[0] ?? ''
  return found && (await fileExists(found)) ? found : null
}

async function runs(executable, signal) {
  const result = await run(executable, ['-hide_banner', '-version'], { signal, timeoutMs: 30_000 }).catch(() => null)
  return result !== null && result.code === 0
}

/**
 * Ensure ffmpeg is available, downloading it once on first use.
 * @param {{ffmpegPath: string}} config
 * @param {{signal?: AbortSignal, onEvent?: (event: {phase: string, detail: string}) => void}} [options]
 * @returns {Promise<string>} absolute executable path
 */
export async function ensureFfmpeg(config, options = {}) {
  const emit = (phase, detail) => options.onEvent?.({ phase, detail })
  if (config.ffmpegPath) {
    if (!(await fileExists(config.ffmpegPath))) {
      throw new Error(`配置的 ffmpegPath 不存在: ${config.ffmpegPath}`)
    }
    return config.ffmpegPath
  }
  const provisioned = path.join(BIN_DIR, FFMPEG_NAME)
  if (await fileExists(provisioned)) return provisioned
  const system = await ffmpegFromPath()
  if (system) return system

  const asset = ffmpegAsset()
  if (!asset) {
    throw new Error(`当前平台 (${process.platform}/${process.arch}) 无法自动下载 ffmpeg，请安装后在插件配置里设置 ffmpegPath`)
  }
  emit('provision', '首次使用：正在下载 ffmpeg（约 80 MB）')
  await mkdir(BIN_DIR, { recursive: true })
  await mkdir(TEMP_DIR, { recursive: true })
  const partial = path.join(BIN_DIR, `${FFMPEG_NAME}.download`)
  let lastPercent = -1
  const bytes = await downloadFile(FFMPEG_URL(asset), partial, {
    signal: options.signal,
    onProgress: (received, total) => {
      if (!total) return
      const percent = Math.floor((received / total) * 100)
      if (percent >= lastPercent + 5) {
        lastPercent = percent
        emit('provision', `下载 ffmpeg：${percent}%`)
      }
    },
  })
  if (bytes < MIN_FFMPEG_BYTES) {
    throw new Error(`ffmpeg 下载文件异常（${bytes} 字节），下载源可能已变更`)
  }
  const finalPath = path.join(BIN_DIR, FFMPEG_NAME)
  await rm(finalPath, { force: true })
  await rename(partial, finalPath)
  if (process.platform !== 'win32') await chmod(finalPath, 0o755)
  if (!(await runs(finalPath, options.signal))) {
    throw new Error(`下载的 ffmpeg 无法运行: ${finalPath}`)
  }
  emit('provision', 'ffmpeg 已就绪')
  return finalPath
}

/** Inspect ffmpeg availability without downloading. */
export async function inspectFfmpeg(config) {
  if (config.ffmpegPath) {
    return { path: config.ffmpegPath, ready: await fileExists(config.ffmpegPath), source: 'config' }
  }
  const provisioned = path.join(BIN_DIR, FFMPEG_NAME)
  if (await fileExists(provisioned)) return { path: provisioned, ready: true, source: 'plugin' }
  const system = await ffmpegFromPath()
  if (system) return { path: system, ready: true, source: 'PATH' }
  return { path: null, ready: false, source: 'missing' }
}
