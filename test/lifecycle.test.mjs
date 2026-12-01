/**
 * The lifecycle contract this plugin depends on.
 *
 * Cordis' `ctx.effect(execute)` runs `execute` immediately and collects the
 * function it returns as the disposer; it does not defer `execute` until
 * unload. Registering `ctx.effect(() => dispose)` therefore runs `dispose` the
 * moment the contribution is made and unregisters it again. Handing the
 * disposer over — `ctx.effect(() => dispose)` — is the correct shape.
 *
 * The context built here follows that contract, so `apply` is replayed the way
 * the host replays it. `apply.test.mjs` uses a context whose `effect` is an
 * empty stub and whose services never dispose anything; that is why the
 * inverted call shipped with a green suite.
 */

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { apply } from '../src/index.js'

const SECTION_NAME = 'dsh-multi-root:roots'
const ROUTES = ['/dsh-multi-root/browse', '/dsh-multi-root/file', '/dsh-multi-root/state']
const TOOLS = ['workspace_find', 'workspace_git', 'workspace_grep', 'workspace_roots']

/** A throwaway DSH home, restored afterwards. */
async function temporaryHome(t) {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-multi-root-lifecycle-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = directory
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  })
  return directory
}

/** Counts every teardown the plugin's services observe. */
function counters() {
  return { settings: 0, section: 0, session: 0, commands: 0, tools: [], routes: [] }
}

/**
 * A context that behaves like Cordis does: effects run now, disposers are
 * collected, and the plugin's services hand back real disposers.
 * @param {object} services - the borrowed services.
 * @param {ReturnType<typeof counters>} calls - teardown counters.
 */
function cordisContext(services, calls) {
  const disposers = []
  return {
    disposers,
    ctx: {
      logger: { debug() {}, info() {}, warn() {} },
      effect(execute, label) {
        const produced = execute()
        assert.ok(
          produced === undefined || typeof produced === 'function',
          `an effect body must return a disposer or nothing (${String(label)})`,
        )
        if (typeof produced === 'function') disposers.push(produced)
        // Cordis returns a disposer for the effect registration itself.
        return () => {}
      },
      on(event, listener, options) {
        assert.equal(event, 'session/event')
        assert.deepEqual(options, { global: true })
        return () => {
          calls.session += 1
        }
      },
      get(name) {
        return services[name]
      },
    },
  }
}

/** The services a fully composed host provides. */
function makeServices(calls) {
  return {
    tools: {
      register(definition) {
        calls.tools.push(definition.name)
        return () => {}
      },
      guard() {
        return () => {}
      },
    },
    settings: {
      configure() {
        return () => {
          calls.settings += 1
        }
      },
      describe() {
        return { namespaces: [] }
      },
    },
    systemPrompt: {
      getSectionOrder() {
        return 500
      },
      section(section) {
        assert.equal(section.name, SECTION_NAME)
        return () => {
          calls.section += 1
        }
      },
    },
    commands: {
      register() {
        calls.commands += 1
        return () => {}
      },
    },
    skills: {
      registerProvider() {
        return () => {}
      },
    },
    webServer: {
      getOrigin() {
        return 'http://127.0.0.1:1'
      },
      register(definition) {
        calls.routes.push(definition.path)
        return () => {}
      },
    },
  }
}

test('apply hands every contribution to the fiber instead of disposing it at once', async (t) => {
  await temporaryHome(t)
  const calls = counters()
  const { ctx, disposers } = cordisContext(makeServices(calls), calls)

  apply(ctx, { enabled: true })

  assert.equal(calls.settings, 0, 'the settings form is still registered')
  assert.equal(calls.section, 0, 'the prompt section is still registered')
  assert.equal(calls.session, 0, 'the session listener is still registered')
  assert.deepEqual([...calls.tools].sort(), TOOLS)
  assert.deepEqual([...calls.routes].sort(), ROUTES)
  assert.ok(
    disposers.length >= 4,
    'settings, prompt, listener and the refresh timer hand a disposer to the fiber',
  )
})

test('unloading the fiber still runs the collected disposers', async (t) => {
  await temporaryHome(t)
  const calls = counters()
  const { ctx, disposers } = cordisContext(makeServices(calls), calls)

  apply(ctx, { enabled: true })
  for (const dispose of disposers) dispose()

  assert.equal(calls.settings, 1, 'unload tears the settings form down')
  assert.equal(calls.section, 1, 'unload tears the prompt section down')
  assert.equal(calls.session, 1, 'unload tears the session listener down')
})

test('the periodic refresh timer outlives apply', async (t) => {
  await temporaryHome(t)
  const calls = counters()
  const { ctx } = cordisContext(makeServices(calls), calls)

  const intervals = new Set()
  const realSetInterval = globalThis.setInterval
  const realClearInterval = globalThis.clearInterval
  globalThis.setInterval = (callback, delay, ...rest) => {
    const handle = realSetInterval(callback, delay, ...rest)
    intervals.add(handle)
    return handle
  }
  globalThis.clearInterval = (handle) => {
    intervals.delete(handle)
    return realClearInterval(handle)
  }

  try {
    apply(ctx, { enabled: true })
    assert.equal(intervals.size, 1, 'the five second refresh timer is still armed')
    assert.equal(calls.session, 0, 'the listener was not disposed while arming the timer')
  } finally {
    globalThis.setInterval = realSetInterval
    globalThis.clearInterval = realClearInterval
    for (const handle of intervals) realClearInterval(handle)
  }
})
