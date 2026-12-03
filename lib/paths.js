/**
 * Path and configuration plumbing for dsh-bili2music.
 * @module dsh-bili2music/paths
 */

import os from 'node:os'
import path from 'node:path'

/** Root for plugin-owned runtime data (ffmpeg binary, temporary downloads). */
export const DATA_DIR = path.join(os.homedir(), '.dsh', 'bili2music')

/** Directory holding the provisioned ffmpeg executable. */
export const BIN_DIR = path.join(DATA_DIR, 'bin')

/** Scratch directory for in-flight downloads. */
export const TEMP_DIR = path.join(DATA_DIR, 'tmp')

/** Default destination: a folder NetEase Cloud Music can import as local music. */
export function defaultOutputDir() {
  return path.join(os.homedir(), 'Music', 'Bilibili Audio')
}

/** Expand `~` and Windows-style `%VAR%` references in a user-supplied path. */
export function expandPath(value) {
  if (typeof value !== 'string' || value.length === 0) return ''
  let out = value.trim()
  if (out === '~') return os.homedir()
  if (out.startsWith('~/') || out.startsWith('~\\')) out = path.join(os.homedir(), out.slice(2))
  out = out.replace(/%([^%]+)%/g, (whole, key) => {
    const found = process.env[key]
    return found === undefined ? whole : found
  })
  return path.resolve(out)
}

/** Default plugin configuration before `cordis.patch.yml` overrides apply. */
export const DEFAULT_CONFIG = Object.freeze({
  /** Destination folder for converted audio. Empty means {@link defaultOutputDir}. */
  outputDir: '',
  /** Container written for playback: flac (default), mp3, or m4a (AAC copy). */
  format: 'flac',
  /** Target bitrate for lossy formats. */
  bitrate: '320k',
  /** `{title}` `{artist}` `{index}` placeholders for the output file name. */
  filenameTemplate: '{title}',
  /** Download every part of a multi-part video, or only the first part. */
  parts: 'all',
  /** Safety cap on how many parts one link may convert. */
  maxParts: 20,
  /** Embed the cover image and write a same-name .jpg next to each file. */
  embedCover: true,
  /** Raw Cookie header for member/login-only content; wins over the saved login. */
  cookie: '',
  /** Netscape-format cookie file exported from a logged-in browser. */
  cookiesFile: '',
  /** Explicit ffmpeg executable path; empty means auto-provision under the plugin data directory. */
  ffmpegPath: '',
})

/** Resolve the plugin config, validating user-supplied fields. */
export function resolveConfig(raw) {
  const merged = { ...DEFAULT_CONFIG, ...(raw && typeof raw === 'object' ? raw : {}) }
  const format = String(merged.format ?? 'flac').toLowerCase()
  if (!['mp3', 'm4a', 'flac'].includes(format)) {
    throw new Error(`bili2music: format 必须是 mp3、m4a 或 flac（当前为 "${format}"）`)
  }
  const bitrate = String(merged.bitrate ?? '320k')
  if (!/^\d{2,3}k$/.test(bitrate)) {
    throw new Error(`bili2music: bitrate 需要形如 "128k" / "192k" / "320k"（当前为 "${bitrate}"）`)
  }
  const parts = merged.parts === 'first' ? 'first' : 'all'
  const maxParts = Number.isInteger(merged.maxParts) && merged.maxParts > 0 ? Math.min(merged.maxParts, 200) : 20
  return {
    outputDir: merged.outputDir ? expandPath(merged.outputDir) : defaultOutputDir(),
    format,
    bitrate,
    filenameTemplate: String(merged.filenameTemplate || '{title}'),
    parts,
    maxParts,
    embedCover: merged.embedCover !== false,
    cookie: String(merged.cookie || '').trim(),
    cookiesFile: merged.cookiesFile ? expandPath(merged.cookiesFile) : '',
    ffmpegPath: merged.ffmpegPath ? expandPath(merged.ffmpegPath) : '',
  }
}
