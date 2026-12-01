/**
 * Tests for `RootSnapshot`'s refresh loop.
 *
 * The timer, every tool call and every panel poll ask for a refresh, so two
 * calls landing while one pass is still reading a slow root must not start a
 * second pass: whichever finished last would win the mirror. The git column is
 * optional, and with it off no `git` process may be spawned at all.
 */

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { RootSnapshot } from '../src/snapshot.js'

const WORKSPACE = 'D:\\work\\api'

function root(path, alias = 'api') {
  return { id: alias, alias, path, mode: 'readwrite', skillsEnabled: false }
}

function entry(path, roots) {
  return { path, roots, searchEnabled: true, updatedAt: '2026-01-01T00:00:00.000Z' }
}

async function temporaryTree(t) {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-multi-root-snapshot-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  return directory
}

test('concurrent refresh calls share one pass', async (t) => {
  const tree = await temporaryTree(t)
  let reads = 0
  let release = () => {}
  const gate = new Promise((resolve) => {
    release = resolve
  })
  const store = {
    async entries() {
      reads += 1
      await gate
      return [entry(WORKSPACE, [root(tree)])]
    },
  }
  const snapshot = new RootSnapshot({ store, logger: {}, configOf: () => ({ showGit: false }) })

  const first = snapshot.refresh()
  const second = snapshot.refresh()
  assert.equal(second, first, 'the second caller joins the pass already in flight')

  release()
  await Promise.all([first, second])
  assert.equal(reads, 1, 'the store was read once for both callers')

  await snapshot.refresh()
  assert.equal(reads, 2, 'a later call starts a fresh pass')
  assert.equal(snapshot.ready, true)
})

test('the skills count follows sharing, not what the root ships', async (t) => {
  const tree = await temporaryTree(t)
  await mkdir(join(tree, '.claude', 'skills', 'alpha'), { recursive: true })
  await writeFile(join(tree, '.claude', 'skills', 'alpha', 'SKILL.md'), '---\nname: alpha\ndescription: one\n---\n')
  await mkdir(join(tree, '.agents', 'skills', 'beta'), { recursive: true })
  await writeFile(join(tree, '.agents', 'skills', 'beta', 'SKILL.md'), '---\nname: beta\ndescription: two\n---\n')

  let enabled = true
  const store = {
    async entries() {
      return [entry(WORKSPACE, [{ ...root(tree), skillsEnabled: enabled }])]
    },
  }
  const snapshot = new RootSnapshot({ store, logger: {}, configOf: () => ({ showGit: false }) })

  await snapshot.refresh()
  assert.equal(snapshot.skillCountOf(tree), 2, 'both skill directories are counted')

  enabled = false
  await snapshot.refresh()
  assert.equal(snapshot.skillCountOf(tree), undefined, 'a root that stops sharing reports no count')

  enabled = true
  await snapshot.refresh()
  assert.equal(snapshot.skillCountOf(tree), 2, 'turning sharing back on counts again instead of serving a stale 0')
})

test('the git column is only warmed while it is switched on', async (t) => {
  const tree = await temporaryTree(t)
  let warmed = 0
  const store = { async entries() { return [entry(WORKSPACE, [root(tree)])] } }
  const git = {
    async warm() {
      warmed += 1
    },
  }

  const off = new RootSnapshot({ store, git, configOf: () => ({ showGit: false }) })
  await off.refresh()
  assert.equal(warmed, 0, 'no git process is spawned with the column off')

  const on = new RootSnapshot({ store, git, configOf: () => ({ showGit: true }) })
  await on.refresh()
  assert.equal(warmed, 1, 'the column being on warms every root')

  const absent = new RootSnapshot({ store, configOf: () => undefined })
  await absent.refresh()
  assert.equal(warmed, 1, 'a missing config still warms, matching the default')
})
