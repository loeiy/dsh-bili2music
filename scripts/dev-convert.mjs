/**
 * Development harness: exercise the conversion pipeline without DSH.
 * Usage: node scripts/dev-convert.mjs <bilibili-url> [outDir]
 * Env: FORMAT=flac|mp3|m4a, PARTS=all|first
 */
import path from 'node:path'
import { resolveConfig } from '../lib/paths.js'
import { convertBilibiliUrl } from '../lib/pipeline.js'

const url = process.argv[2]
const outDir = process.argv[3] || path.resolve('dev-out')
if (!url) {
  console.error('usage: node scripts/dev-convert.mjs <url> [outDir]')
  process.exit(2)
}

const config = resolveConfig({
  outputDir: outDir,
  parts: process.env.PARTS === 'all' ? 'all' : 'first',
  format: process.env.FORMAT || 'flac',
})
const started = Date.now()
const stamp = () => `${((Date.now() - started) / 1000).toFixed(1)}s`
try {
  const result = await convertBilibiliUrl({
    url,
    config,
    onEvent: (event) => console.log(`[${stamp()}] [${event.phase}] ${event.detail}`),
  })
  console.log('--- result ---')
  console.log(JSON.stringify(result, null, 2))
  console.log(`elapsed: ${((Date.now() - started) / 1000).toFixed(1)}s`)
} catch (error) {
  console.error('FAILED:', error.name, error.message)
  if (error.hint) console.error('hint:', error.hint)
  process.exitCode = 1
}
