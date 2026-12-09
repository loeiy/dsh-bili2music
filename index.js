/**
 * dsh-bili2music — convert Bilibili videos into tagged local audio files that
 * NetEase Cloud Music (and similar players) can import into their local library.
 *
 * Host half: one model-facing tool and one user-facing `/bili` command over the
 * same conversion service.
 * @module dsh-bili2music
 */

import { spawn } from 'node:child_process'
import { mkdir } from 'node:fs/promises'
import { clearLoginCookie, currentLoginState, saveLoginCookie, STORED_COOKIE_FILE } from './lib/auth.js'
import { inspectFfmpeg } from './lib/binaries.js'
import { expandPath, resolveConfig } from './lib/paths.js'
import { cleanupTemp, ConversionError, convertBilibiliUrl, UrlError } from './lib/pipeline.js'
import { pollQrLogin, startQrLogin } from './lib/qr-login.js'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'bili2music'

/** Services this plugin registers into. */
export const inject = ['tools', 'commands']

const USAGE = [
  '用法:',
  '/bili <B站链接>      把视频/分P转成带封面的本地音频（默认 FLAC）',
  '/bili login [Cookie] 登录态：会员/Hi-Res 无损/登录可见内容需要',
  '/bili qr             扫码登录（等同面板里的「扫码登录」按钮）',
  '/bili logout         清除已保存的登录态',
  '/bili setup          首次使用前下载 ffmpeg（约 80 MB）',
  '/bili status         查看依赖、登录态与输出目录',
  '/bili open           打开音频输出文件夹',
  '',
  '示例: /bili https://www.bilibili.com/video/BV1xx411c7mD',
].join('\n')

const LOGIN_HELP = [
  '设置登录态（仅保存在本机，用于会员/登录可见视频和 Hi-Res 无损音轨）:',
  '',
  '方式一: 插件面板点「🔑 登录态」会直接显示二维码，用 B 站手机 App 扫码并在手机上确认。',
  '',
  '方式二: 用浏览器（Edge/Chrome）打开 bilibili.com 并登录，然后按 F12 →',
  'Application/应用 → Cookies → https://www.bilibili.com，找到 SESSDATA 复制其值，',
  '再发送：/bili login <SESSDATA 的值>（也可以直接粘贴整段 Cookie）。',
  '',
  '登录态会过期，届时重新扫码或复制即可；/bili logout 可清除。',
].join('\n')

function formatDuration(seconds) {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) return ''
  const total = Math.round(seconds)
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`
}

function formatSize(bytes) {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return ''
  return bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`
}

function fileLine(file, index) {
  const meta = [
    file.quality,
    formatDuration(file.duration ?? file.durationSeconds),
    formatSize(file.size ?? file.sizeBytes),
  ].filter(Boolean).join(' · ')
  return `${index + 1}. ${file.title} — ${file.artist}${meta ? ` (${meta})` : ''}\n   ${file.path}`
}

function describeFiles(result) {
  return [
    `✅ 已转换 ${result.files.length} 个音频文件`,
    ...result.files.map((file, index) => fileLine(file, index)),
    '',
    `📂 输出目录: ${result.outputDir}`,
    ...(result.notes?.length ? ['', 'ℹ️ 说明:', ...result.notes.map((note) => `- ${note}`)] : []),
    '💡 在网易云音乐「本地音乐 → 添加文件夹」选中该目录即可播放；手机 App 需在电脑端上传到「音乐云盘」。',
  ].join('\n')
}

function renderToolText(_args, value) {
  if (!value || value.ok !== true) return 'Conversion failed'
  return [
    `Converted ${value.files.length} audio file(s) into ${value.outputDir}`,
    ...value.files.map((file, index) => `${index + 1}. ${file.title} — ${file.artist} [${file.quality}] (${file.path})`),
    ...(value.notes?.length ? ['', 'Notes:', ...value.notes.map((note) => `- ${note}`)] : []),
    'Add the folder to NetEase Cloud Music: 本地音乐 → 添加文件夹.',
  ].join('\n')
}

function failureText(error) {
  const hint = error instanceof ConversionError && error.hint ? `\n${error.hint}` : ''
  return `${error.message}${hint}`
}

function loginHint(error) {
  const text = `${error?.message || ''} ${error?.hint || ''}`
  return /登录|会员|大会员|premium|login/i.test(text) ? '\n如需登录态，发送 /bili login 查看设置方法。' : ''
}

function openFolder(folder) {
  const command = process.platform === 'win32' ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open'
  try {
    const child = spawn(command, [folder], { detached: true, stdio: 'ignore', windowsHide: false })
    child.on('error', () => {})
    child.unref()
    return true
  } catch {
    return false
  }
}

function describeFfmpeg(status) {
  return `${status.ready ? '✓' : '✗'} ffmpeg: ${status.path ?? '(未安装，首次转换时自动下载)'}`
}

function describeLogin(state) {
  if (state.source === 'none') return '未登录（仅公开视频、有损 AAC 音轨）'
  if (!state.loggedIn) return 'Cookie 无效或已过期（/bili login 重新设置）'
  const vip = state.vip ? `，大会员${state.vipLabel ? `（${state.vipLabel}）` : ''}` : ''
  return `已登录: ${state.uname}${vip}`
}

/**
 * Register the tool and command.
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {Record<string, unknown>} config raw row config from cordis.patch.yml
 */
export function apply(ctx, config) {
  const baseConfig = resolveConfig(config)
  void cleanupTemp()

  /** Run one conversion, mapping pipeline failures to model-facing errors. */
  async function convert(url, overrides, signal) {
    const runConfig = { ...baseConfig }
    if (overrides.outputDir) runConfig.outputDir = expandPath(overrides.outputDir)
    if (overrides.format) runConfig.format = overrides.format
    if (overrides.parts) runConfig.parts = overrides.parts
    try {
      return await convertBilibiliUrl({ url, config: runConfig, signal })
    } catch (error) {
      if (error?.name === 'AbortError') throw error
      if (error instanceof UrlError) throw new Error(`无法识别的链接: ${error.message}`)
      throw new Error(`${failureText(error)}${loginHint(error)}`)
    }
  }

  /** Shared setup: make sure ffmpeg exists before the first conversion. */
  async function provision(signal) {
    const { ensureFfmpeg } = await import('./lib/binaries.js')
    await ensureFfmpeg(baseConfig, { signal })
    await mkdir(baseConfig.outputDir, { recursive: true })
    return inspectFfmpeg(baseConfig)
  }

  ctx.tools.register({
    name: 'bilibili_to_local_audio',
    description: 'Download the audio track of a Bilibili video and save it as a tagged local audio file (FLAC by default, with cover art) so it can be added to a music app such as NetEase Cloud Music. Supports single videos and multi-part videos. Hi-Res lossless audio requires the user to have saved a Bilibili login (/bili login); otherwise the best lossy AAC track is used. The first call may download ffmpeg (~80 MB).',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        url: {
          type: 'string',
          description: 'Bilibili video URL (www.bilibili.com/video/BV...), short link (b23.tv/...), or a bare BV/av id.',
        },
        parts: {
          type: 'string',
          enum: ['all', 'first'],
          description: 'For multi-part videos: convert every part, or only the first. Defaults to the plugin config.',
        },
        format: {
          type: 'string',
          enum: ['flac', 'mp3', 'm4a'],
          description: 'Output container; defaults to the plugin config (flac).',
        },
        outputDir: {
          type: 'string',
          description: 'Absolute destination folder. Defaults to the plugin config output folder.',
        },
      },
      required: ['url'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          outputDir: { type: 'string' },
          files: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                path: { type: 'string' },
                title: { type: 'string' },
                artist: { type: 'string' },
                quality: { type: 'string' },
                lossless: { type: 'boolean' },
                durationSeconds: { type: 'number' },
                sizeBytes: { type: 'number' },
                sourceUrl: { type: 'string' },
              },
              required: ['path', 'title', 'artist'],
            },
          },
          notes: { type: 'array', items: { type: 'string' } },
        },
        required: ['ok', 'outputDir', 'files'],
      },
      render: (args, value) => [{ type: 'text', text: renderToolText(args, value) }],
    },
    async execute(args, exec) {
      const result = await convert(args.url, args, exec.signal)
      return {
        ok: true,
        outputDir: result.outputDir,
        files: result.files.map((file) => ({
          path: file.path,
          title: file.title,
          artist: file.artist,
          quality: file.quality,
          lossless: file.lossless,
          durationSeconds: file.duration ?? 0,
          sizeBytes: file.size ?? 0,
          sourceUrl: file.url ?? '',
        })),
        notes: result.notes ?? [],
      }
    },
  })

  ctx.commands.register({
    name: 'bili',
    description: '把 B 站视频转成带封面的本地音频（默认 FLAC，可登录取 Hi-Res 无损）',
    input: { hint: '<B站链接> | login | logout | setup | status | open' },
    async handler(invocation) {
      const input = String(invocation.rawInput ?? '').trim()
      try {
        if (input.length === 0 || input === 'help' || input === '-h' || input === '--help') {
          return { kind: 'success', text: `${USAGE}\n\n输出目录: ${baseConfig.outputDir}` }
        }
        if (input === 'setup') {
          const status = await provision(invocation.signal)
          return {
            kind: 'success',
            text: [`ffmpeg 已就绪:\n${describeFfmpeg(status)}`, '', `输出目录: ${baseConfig.outputDir}`].join('\n'),
          }
        }
        if (input === 'qr') {
          const session = await startQrLogin({ signal: invocation.signal })
          return {
            kind: 'success',
            text: [
              `QR|${session.key}|${session.size}|${session.bits}`,
              '请用 B 站手机 App 扫码登录（约 180 秒内有效）。',
              `登录态只保存在本机: ${STORED_COOKIE_FILE}`,
            ].join('\n'),
          }
        }
        if (input.startsWith('qr ')) {
          const qrKey = input.slice('qr '.length).trim()
          const polled = await pollQrLogin(qrKey, { signal: invocation.signal })
          if (polled.state === 'confirmed' && polled.account) {
            return {
              kind: 'success',
              text: `CONFIRMED|${polled.account.uname}|${polled.account.vip ? '1' : '0'}|${polled.account.vipLabel || ''}`,
            }
          }
          return { kind: 'success', text: `${polled.state.toUpperCase()}|${qrKey}` }
        }
        if (input === 'login') {
          return { kind: 'success', text: LOGIN_HELP }
        }
        if (input.startsWith('login ')) {
          const raw = input.slice('login '.length).trim()
          const state = await saveLoginCookie(raw, { signal: invocation.signal })
          const vip = state.vip ? `，大会员${state.vipLabel ? `（${state.vipLabel}）` : ''}` : ''
          return {
            kind: 'success',
            text: [
              `✅ 登录成功: ${state.uname}${vip}`,
              `登录态已保存到: ${STORED_COOKIE_FILE}`,
              '会员/登录可见视频与 Hi-Res 无损音轨现在可用；转换时会自动优先取 Hi-Res FLAC。',
            ].join('\n'),
          }
        }
        if (input === 'logout') {
          await clearLoginCookie()
          return { kind: 'success', text: '已清除本机保存的登录态。' }
        }
        if (input === 'status') {
          const status = await inspectFfmpeg(baseConfig)
          let login
          try {
            login = describeLogin(await currentLoginState(baseConfig, invocation.signal))
          } catch (error) {
            login = `未知（读取登录态失败: ${error?.message || error}）`
          }
          return {
            kind: 'success',
            text: [
              '依赖状态:',
              describeFfmpeg(status),
              '',
              `登录态: ${login}`,
              `输出目录: ${baseConfig.outputDir}`,
              `格式: ${baseConfig.format.toUpperCase()}${baseConfig.format === 'mp3' ? ` ${baseConfig.bitrate}` : ''}`,
              `分P: ${baseConfig.parts === 'all' ? '全部' : '仅第一个'}（上限 ${baseConfig.maxParts}）`,
              `Cookie 来源: ${baseConfig.cookie ? 'config.cookie' : baseConfig.cookiesFile || '未配置（/bili login 保存）'}`,
            ].join('\n'),
          }
        }
        if (input === 'open') {
          const opened = openFolder(baseConfig.outputDir)
          return {
            kind: opened ? 'success' : 'error',
            text: opened ? `已打开: ${baseConfig.outputDir}` : `无法打开文件夹: ${baseConfig.outputDir}`,
          }
        }
        const tokens = input.split(/\s+/)
        const flags = new Set(tokens.filter((token) => token.startsWith('-')))
        const url = tokens.find((token) => !token.startsWith('-')) ?? ''
        const overrides = { parts: flags.has('--first') || flags.has('-1') ? 'first' : undefined }
        const result = await convert(url, overrides, invocation.signal)
        return { kind: 'success', text: describeFiles(result) }
      } catch (error) {
        if (error?.name === 'AbortError') return { kind: 'error', text: '已取消转换' }
        return { kind: 'error', text: `${failureText(error)}${loginHint(error)}` }
      }
    },
  })
}
