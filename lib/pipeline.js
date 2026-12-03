/**
 * The conversion pipeline: parse link -> video info -> DASH audio -> tagged container.
 * @module dsh-bili2music/pipeline
 */

import { copyFile, mkdir, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { resolveCookie } from './auth.js'
import { parseBilibiliInput, UrlError } from './bilibili.js'
import {
  BiliApiError,
  downloadAudioStream,
  getAudioStreams,
  getVideoInfo,
} from './bilibili-api.js'
import { ensureFfmpeg } from './binaries.js'
import { fetchBuffer, run } from './exec.js'
import { TEMP_DIR } from './paths.js'

/** Failure with a user-facing message and an optional follow-up hint. */
export class ConversionError extends Error {
  constructor(message, hint) {
    super(message)
    this.name = 'ConversionError'
    this.hint = hint
  }
}

/** Audio stream ids, best first. 30251 is Hi-Res FLAC, 30250 is Dolby. */
const STREAM_PREFERENCE = [30251, 30250, 30280, 30232, 30216]

/** Serialize conversions so one long download does not fight another. */
let conversionQueue = Promise.resolve()

/**
 * Convert a Bilibili link into local audio files.
 * @param {{url: string, config: ReturnType<import('./paths.js').resolveConfig>, signal?: AbortSignal, onEvent?: (event: {phase: string, detail: string}) => void}} input
 * @returns {Promise<{files: Array<{path: string, title: string, artist: string, duration: number|null, size: number, url: string, quality: string, lossless: boolean}>, outputDir: string, notes: string[]}>}
 */
export async function convertBilibiliUrl(input) {
  const job = conversionQueue.then(() => convert(input), () => convert(input))
  conversionQueue = job.catch(() => {})
  return job
}

async function convert({ url, config, signal, onEvent }) {
  const emit = (phase, detail) => onEvent?.({ phase, detail })
  emit('prepare', '解析 B 站链接')
  const target = await parseBilibiliInput(url, { signal })
  if (target.kind === 'bangumi') {
    throw new ConversionError(
      '暂不支持番剧链接',
      '请改用普通投稿视频链接（https://www.bilibili.com/video/BV...）。番剧通常需要大会员登录，可以先用浏览器导出 cookies 并在插件配置里设置 cookiesFile 后重试。',
    )
  }

  const cookie = await resolveCookie(config)
  emit('prepare', '读取视频信息')
  const view = await getVideoInfo({ bvid: target.bvid, aid: target.aid, cookie, signal })
  const parts = selectParts(view, target.page, config)

  emit('prepare', '检查 ffmpeg')
  const ffmpeg = await ensureFfmpeg(config, { signal, onEvent: (event) => emit(event.phase, event.detail) })
  await mkdir(config.outputDir, { recursive: true })

  const files = []
  const notes = new Set()
  for (let index = 0; index < parts.length; index += 1) {
    if (signal?.aborted) throw abortError(signal)
    const part = parts[index]
    const label = `(${index + 1}/${parts.length})`
    emit('convert', `${label} ${part.title}`)
    const file = await convertPart({ part, view, index: index + 1, total: parts.length, config, signal, emit, ffmpeg, cookie, label, notes })
    files.push(file)
    if (index < parts.length - 1) await delay(300, signal)
  }
  return { files, outputDir: config.outputDir, notes: [...notes] }
}

function abortError(signal) {
  const reason = signal?.reason
  const error = new Error(typeof reason === 'string' ? reason : '转换已取消')
  error.name = 'AbortError'
  return error
}

function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError(signal))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(abortError(signal))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/** Turn video info into the ordered parts to convert. */
function selectParts(view, requestedPage, config) {
  const pages = view.pages
  const multi = pages.length > 1
  if (requestedPage !== undefined) {
    const page = pages.find((entry) => entry.page === requestedPage)
    if (!page) throw new ConversionError(`链接里的分P不存在: p=${requestedPage}`)
    return [buildPart(view, page, { multi })]
  }
  if (config.parts === 'first') return [buildPart(view, pages[0], { multi })]
  if (pages.length > config.maxParts) {
    throw new ConversionError(
      `该视频有 ${pages.length} 个分P，超过上限 maxParts=${config.maxParts}`,
      '可以在链接里用 ?p=<分P序号> 只转换一个分P，或在插件配置里调大 maxParts。',
    )
  }
  return pages.map((page) => buildPart(view, page, { multi }))
}

function buildPart(view, page, { multi }) {
  return {
    cid: page.cid,
    page: page.page,
    title: multi ? composeTitle(view.title, page) : view.title,
    duration: page.duration ?? view.duration,
    cover: view.cover,
    artist: view.uploader,
    webpageUrl: multi
      ? `https://www.bilibili.com/video/${view.bvid}?p=${page.page}`
      : `https://www.bilibili.com/video/${view.bvid}`,
  }
}

function composeTitle(videoTitle, page) {
  const part = (page.part || '').trim()
  if (!part || part === videoTitle) return `${videoTitle} P${page.page}`
  if (/^p\d+$/i.test(part) || part.length <= 3) return `${videoTitle} P${page.page}`
  return part
}

/** Pick the best available audio stream: Hi-Res FLAC, then Dolby, then AAC. */
function pickStream(streams) {
  for (const id of STREAM_PREFERENCE) {
    const found = streams.find((stream) => stream.id === id)
    if (found) return found
  }
  return [...streams].sort((left, right) => right.bandwidth - left.bandwidth)[0]
}

function isFlacStream(stream) {
  return stream.id === 30251 || /flac/i.test(stream.codecs) || /flac/i.test(stream.mimeType || '')
}

function isAacStream(stream) {
  return /mp4a|aac/i.test(stream.codecs) || /audio\/mp4/i.test(stream.mimeType || '')
}

/** Human-readable label for the chosen source stream. */
function describeQuality(stream) {
  if (isFlacStream(stream)) return 'Hi-Res FLAC'
  if (stream.id === 30250) return 'Dolby'
  if (stream.id === 30280) return 'AAC 192k'
  if (stream.id === 30232) return 'AAC 128k'
  if (stream.id === 30216) return 'AAC 64k'
  return `${Math.round((stream.bandwidth || 0) / 1000)} kbps`
}

async function convertPart({ part, view, index, total, config, signal, emit, ffmpeg, cookie, label, notes }) {
  const workDir = path.join(TEMP_DIR, `job-${Date.now().toString(36)}-${index}-${Math.random().toString(36).slice(2, 8)}`)
  await mkdir(workDir, { recursive: true })
  try {
    emit('download', `${label} 获取音频流`)
    const streams = await getAudioStreams({ bvid: view.bvid, cid: part.cid, cookie, signal })
      .catch((error) => { throw apiFailure(error) })
    const stream = pickStream(streams)
    const quality = describeQuality(stream)
    const sourceFlac = isFlacStream(stream)
    if (!cookie && streams.every((entry) => !isFlacStream(entry))) {
      notes.add('未设置登录态：当前只能取到有损 AAC 音轨。要 Hi-Res 无损/大会员码率，请用 /bili login 登录。')
    }
    if (config.format === 'flac' && !sourceFlac) {
      notes.add('源音轨是有损 AAC，转成 FLAC 不会提升音质，只是换成无损容器（文件更大）；登录大会员后会自动优先取 Hi-Res FLAC。')
    } else if (config.format !== 'flac' && sourceFlac) {
      notes.add(`源音轨为 Hi-Res FLAC，已转码为 ${config.format.toUpperCase()}。`)
    }

    emit('download', `${label} 下载音频（${quality}）`)
    const audioPath = path.join(workDir, 'audio.m4s')
    await downloadAudioStream({
      urls: stream.urls,
      destination: audioPath,
      cookie,
      signal,
      onProgress: (received, totalBytes) => {
        if (!totalBytes) return
        emit('download', `${label} 下载音频 ${Math.floor((received / totalBytes) * 100)}%`)
      },
    }).catch((error) => {
      if (error?.name === 'AbortError') throw error
      throw apiFailure(error)
    })

    let coverPath = ''
    if (config.embedCover && part.cover) {
      emit('convert', `${label} 准备封面`)
      coverPath = await prepareCover(ffmpeg, part.cover, workDir, signal)
    }

    emit('convert', `${label} 编码 ${config.format.toUpperCase()}`)
    const stem = outputFileName(part, { index, total, config })
    const outputPath = await uniqueOutputPath(config.outputDir, stem, config.format)
    await transcode({ audioPath, coverPath, outputPath, part, config, ffmpeg, signal, source: stream })
    if (coverPath) {
      const sidecar = outputPath.replace(/\.[^.]+$/, '.jpg')
      await copyFile(coverPath, sidecar).catch(() => {})
    }
    const info = await stat(outputPath)
    emit('done', `${label} 已保存 ${outputPath}`)
    return {
      path: outputPath,
      title: part.title,
      artist: part.artist,
      duration: part.duration,
      size: info.size,
      url: part.webpageUrl,
      quality,
      lossless: sourceFlac,
    }
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => {})
  }
}

/** Map API failures to user-facing conversion errors, keeping the hint. */
function apiFailure(error) {
  if (error instanceof BiliApiError) return new ConversionError(error.message, error.hint)
  if (error instanceof ConversionError) return error
  return new ConversionError(`转换失败: ${error?.message || error}`)
}

/** Download a cover and produce a 500x500 JPEG. */
async function prepareCover(ffmpeg, thumbnailUrl, workDir, signal) {
  const buffer = await fetchBuffer(thumbnailUrl, { signal })
  const raw = path.join(workDir, `cover-raw${imageExtension(buffer)}`)
  await writeFile(raw, buffer)
  const square = path.join(workDir, 'cover.jpg')
  const result = await run(ffmpeg, [
    '-y', '-hide_banner', '-loglevel', 'error',
    '-i', raw,
    '-vf', 'scale=500:500:force_original_aspect_ratio=increase,crop=500:500,setsar=1',
    '-frames:v', '1', '-q:v', '3',
    square,
  ], { signal, timeoutMs: 60_000 })
  return result.code === 0 ? square : raw
}

function imageExtension(buffer) {
  if (buffer.length > 8 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return '.png'
  if (buffer.length > 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return '.jpg'
  return '.img'
}

/** Filesystem-safe file stem from the configured template. */
export function outputFileName(part, { index, total, config }) {
  const template = config.filenameTemplate || '{title}'
  let stem = template
    .replaceAll('{title}', part.title)
    .replaceAll('{artist}', part.artist)
    .replaceAll('{index}', String(index).padStart(2, '0'))
  stem = sanitizeStem(stem)
  if (total > 1) stem = `${String(index).padStart(2, '0')} ${stem}`
  return stem
}

/** Strip characters Windows and most players reject in file names. */
export function sanitizeStem(value) {
  let stem = String(value)
    .replace(/[\u0000-\u001f<>:"/\\|?*]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+|[.\s]+$/g, '')
  if (stem.length > 150) stem = stem.slice(0, 150).trim()
  const reserved = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i
  if (reserved.test(stem)) stem = `_${stem}`
  return stem.length > 0 ? stem : 'audio'
}

async function uniqueOutputPath(directory, stem, format) {
  let candidate = path.join(directory, `${stem}.${format}`)
  let counter = 2
  while (await exists(candidate)) {
    candidate = path.join(directory, `${stem} (${counter}).${format}`)
    counter += 1
    if (counter > 500) throw new ConversionError(`输出目录里有太多同名文件: ${stem}`)
  }
  return candidate
}

async function exists(file) {
  try {
    await stat(file)
    return true
  } catch {
    return false
  }
}

async function transcode({ audioPath, coverPath, outputPath, part, config, ffmpeg, signal, source }) {
  try {
    await encode({ audioPath, coverPath, outputPath, part, config, ffmpeg, signal, source })
  } catch (error) {
    if (!coverPath) throw error
    // Some containers reject attached pictures; fall back to audio-only plus the sidecar JPEG.
    await encode({ audioPath, coverPath: '', outputPath, part, config, ffmpeg, signal, source })
  }
}

async function encode({ audioPath, coverPath, outputPath, part, config, ffmpeg, signal, source }) {
  const temporary = `${outputPath}.encoding`
  const args = ['-y', '-hide_banner', '-loglevel', 'error', '-i', audioPath]
  if (coverPath) args.push('-i', coverPath)
  args.push('-map', '0:a:0', '-map_metadata', '-1', '-map_chapters', '-1')
  if (coverPath) {
    args.push(
      '-map', '1:v:0',
      '-c:v', 'mjpeg',
      '-disposition:v', 'attached_pic',
      '-metadata:s:v', 'title=Album cover',
      '-metadata:s:v', 'comment=Cover (front)',
    )
  }
  const sourceFlac = isFlacStream(source)
  if (config.format === 'mp3') {
    args.push('-c:a', 'libmp3lame', '-b:a', config.bitrate, '-ar', '44100', '-id3v2_version', '3')
  } else if (config.format === 'm4a') {
    if (isAacStream(source) && !sourceFlac) args.push('-c:a', 'copy')
    else args.push('-c:a', 'aac', '-b:a', '256k')
    args.push('-movflags', '+faststart')
  } else if (sourceFlac) {
    // Remux the Hi-Res FLAC track without touching its samples.
    args.push('-c:a', 'copy')
  } else {
    // The source is lossy AAC, so 16-bit is lossless enough for this container and saves ~1/3 of the size.
    args.push('-c:a', 'flac', '-compression_level', '8', '-sample_fmt', 's16')
  }
  for (const [key, value] of Object.entries(metadataTags(part))) {
    const clean = String(value).replace(/[\u0000-\u001f]/g, ' ').trim()
    if (clean.length > 0) args.push('-metadata', `${key}=${clean}`)
  }
  args.push('-f', config.format === 'm4a' ? 'ipod' : config.format)
  args.push(temporary)
  const result = await run(ffmpeg, args, { signal, timeoutMs: 60 * 60 * 1000 })
  if (result.timedOut) throw new ConversionError('音频编码超时')
  if (result.code !== 0) {
    await rm(temporary, { force: true }).catch(() => {})
    const detail = result.stderr.trim().split(/\r?\n/).slice(-3).join(' ')
    throw new ConversionError(`ffmpeg 编码失败: ${detail || `退出码 ${result.code}`}`)
  }
  await rm(outputPath, { force: true })
  await rename(temporary, outputPath)
}

/**
 * NetEase matches local files by title/artist, so only those two tags are kept.
 * @param {{title: string, artist: string}} part
 */
function metadataTags(part) {
  return { title: part.title, artist: part.artist }
}

/** Best-effort cleanup of stale scratch directories (e.g. after a crash). */
export async function cleanupTemp(olderThanMs = 6 * 60 * 60 * 1000) {
  try {
    const entries = await readdir(TEMP_DIR)
    const now = Date.now()
    for (const entry of entries) {
      const full = path.join(TEMP_DIR, entry)
      try {
        const info = await stat(full)
        if (info.isDirectory() && now - info.mtimeMs > olderThanMs) await rm(full, { recursive: true, force: true })
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* ignore */
  }
}

export { UrlError }
