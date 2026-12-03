/**
 * Smoke-test the browser module without a browser: stub the DSH module loader,
 * React, and the client services, then check what the factory registers.
 * Usage: node scripts/test-client.mjs
 */
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const source = await readFile(path.join(here, '..', 'client.js'), 'utf8')

const registrations = []
const registered = []
const localeCalls = []
const effectCalls = []

let captured = null
const window = {
  __ModuleLoader__: {
    load(entry) {
      captured = entry
    },
  },
}

function fakeReact() {
  return {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState: (initial) => [initial, () => {}],
    useEffect: () => {},
    useRef: () => ({ current: null }),
    Fragment: 'fragment',
  }
}

const moduleRequire = (name) => {
  if (name === 'react') return fakeReact()
  throw new Error(`unexpected module request: ${name}`)
}

// eslint-disable-next-line no-new-func
new Function('window', source)(window)
if (!captured) throw new Error('client.js did not call window.__ModuleLoader__.load')
if (captured.id !== 'dsh-bili2music') throw new Error(`loader id mismatch: ${captured.id}`)

const plugin = captured.factory(moduleRequire)
if (typeof plugin?.apply !== 'function') throw new Error('factory did not return a plugin with apply()')
if (!Array.isArray(plugin.inject)) throw new Error('plugin.inject must be an array')
console.log('✓ module id:', captured.id)
console.log('✓ plugin inject:', plugin.inject.join(', '))

const ctx = {
  effect: (callback, label) => {
    effectCalls.push(label)
    const cleanup = callback()
    return typeof cleanup === 'function' ? cleanup : () => {}
  },
  locale: {
    register: (namespace, dictionaries) => {
      localeCalls.push({ namespace, languages: Object.keys(dictionaries) })
      return () => {}
    },
  },
  slots: {
    inject: (ownerKey, callback) => {
      registrations.push({ ownerKey, callback })
    },
    register: (options, component) => {
      registered.push({ options, component })
      return () => {}
    },
  },
  remote: { commands: { execute: async () => ({ ok: true }) } },
}

const disposers = []
plugin.apply(ctx)
for (const [index, registration] of registrations.entries()) {
  console.log(`✓ slots.inject #${index + 1}:`, registration.ownerKey)
  const cleanup = registration.callback()
  if (typeof cleanup === 'function') disposers.push(cleanup)
}

if (registrations.length !== 1) throw new Error(`expected 1 slot injection, got ${registrations.length}`)
if (registrations[0].ownerKey !== 'conversation.composer.dock') throw new Error('unexpected slot')
if (registered.length !== 1) throw new Error(`expected 1 slot registration, got ${registered.length}`)

const { options, component } = registered[0]
console.log('✓ register options:', JSON.stringify({ name: options.name, id: options.id, order: options.order, locale: options.locale }))
console.log('✓ locale dictionaries:', JSON.stringify(localeCalls))
console.log('✓ effects:', JSON.stringify(effectCalls))
if (options.name !== 'conversation.composer.dock' || options.id !== 'bili2music') throw new Error('slot registration mismatch')
if (localeCalls.length !== 1 || localeCalls[0].namespace !== 'bili2music') throw new Error('locale registration mismatch')

const injected = options.inject('session-123')
console.log('✓ injected props:', Object.keys(injected))
if (typeof injected.submit !== 'function') throw new Error('submit prop missing')

// Render the panel once with stubbed hooks and a fake translator.
const tree = component({ t: (key) => key, submit: injected.submit, sessionId: 'session-123' })
console.log('✓ rendered root:', typeof tree, tree?.type ?? 'unknown')
