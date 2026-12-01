/**
 * The bundle's own persistence: `$DSH_HOME/storages/dsh_multi_root.json`.
 *
 * Rules this module exists to enforce:
 *
 * 1. It never touches a file it does not own. `workspace.json`, session state
 *    and the profile's `cordis.patch.yml` are all read-only to this bundle.
 * 2. Every write is atomic (temp file + rename), so a crash cannot leave a
 *    half-written store behind.
 * 3. A damaged store is quarantined and treated as empty. Losing the root list
 *    is recoverable; refusing to load because of a stray character is not.
 * 4. Reads always hit disk. The file is tiny and may be edited by hand or by
 *    another DSH window, so an in-memory cache would only invent staleness.
 *
 * @module dsh-multi-root/store
 */

import { mkdir, open, stat, unlink } from 'node:fs/promises'
import { dirname } from 'node:path'

import { canonicalKey, readJsonFile, report, describeError, quarantine, writeJsonFileAtomic } from './util.js'
import { sanitizeRoots } from './roots.js'

/** Schema version written into the store. */
export const STORE_VERSION = 2

/** How long a writer waits for another process's lock, in milliseconds. */
const LOCK_WAIT_MS = 2000

/** A lock older than this is assumed to belong to a process that died. */
const LOCK_STALE_MS = 10_000

/**
 * Coerce whatever was on disk into the document shape this module writes.
 *
 * Keys are rewritten through `canonicalKey`, so a document written before the
 * store agreed with the rest of the plugin (backslash keys) merges into the
 * current spelling instead of looking empty. `rekeyed` tells the caller that
 * the document on disk should be rewritten.
 *
 * @param {unknown} value - parsed JSON, if any.
 * @returns {{ document: { version: number, workspaces: Record<string, { path: string, roots: { alias: string, path: string, mode: string }[], searchEnabled: boolean, updatedAt: string }> }, rekeyed: boolean }} the document plus whether keys changed.
 */
function coerceDocument(value) {
  const workspaces = {}
  let rekeyed = false
  const source = value?.workspaces
  if (source !== null && typeof source === 'object' && !Array.isArray(source)) {
    for (const [key, entry] of Object.entries(source)) {
      if (typeof key !== 'string' || key === '') continue
      const path = typeof entry?.path === 'string' && entry.path.trim() !== '' ? entry.path : undefined
      if (path === undefined) continue
      const target = canonicalKey(path)
      if (target !== key) rekeyed = true
      const previous = workspaces[target]
      const roots = sanitizeRoots(previous === undefined ? entry?.roots : [...previous.roots, ...(entry?.roots ?? [])])
      workspaces[target] = {
        path: previous?.path ?? path,
        roots,
        searchEnabled: (previous?.searchEnabled ?? true) && entry?.searchEnabled !== false,
        updatedAt: typeof entry?.updatedAt === 'string' ? entry.updatedAt : new Date(0).toISOString(),
      }
    }
  }
  return { document: { version: STORE_VERSION, workspaces }, rekeyed }
}

/**
 * Serialised, atomic access to the root store.
 *
 * All mutations go through one promise chain, so two tool calls in the same
 * process cannot interleave a read and a write and silently drop an entry.
 */
export class RootStore {
  /** @type {string} */
  #file
  /** @type {object | undefined} */
  #logger
  /** @type {Promise<unknown>} */
  #chain = Promise.resolve()
  /** @type {object | undefined} the last document that could be read. */
  #lastDocument
  /** @type {boolean} whether this instance currently holds the file lock. */
  #inLock = false

  /**
   * @param {{ file: string, logger?: object }} options - store location and a logger.
   */
  constructor({ file, logger }) {
    this.#file = file
    this.#logger = logger
  }

  /** @returns {string} the absolute path of the backing file. */
  get file() {
    return this.#file
  }

  /**
   * Read and coerce the document, quarantining it if it cannot be parsed.
   *
   * A document that needed upgrading (legacy version, legacy key spelling) is
   * written back under the store lock, because both upgrades mint stable
   * identities: the ids of roots and the canonical key of each workspace.
   *
   * @returns {Promise<{ version: number, workspaces: Record<string, { path: string, roots: object[], searchEnabled: boolean, updatedAt: string }> }>} the current document.
   */
  async read() {
    const { value, damaged } = await readJsonFile(this.#file)
    if (damaged) {
      const backup = await quarantine(this.#file)
      report(this.#logger, 'warn',
        `store was not valid JSON; starting empty${backup === undefined ? '' : ` (kept the damaged copy at ${backup})`}`)
      const empty = coerceDocument(undefined).document
      this.#lastDocument = empty
      return empty
    }
    const { document, rekeyed } = coerceDocument(value)
    this.#lastDocument = document
    const legacyVersion = value !== undefined && value !== null && value.version !== STORE_VERSION
    // Upgrades are persisted under the same lock as every other mutation. A
    // bare read-then-write here could roll back an attachment another window
    // saved between our read and our write.
    if ((legacyVersion || rekeyed) && !this.#inLock) {
      await this.#persistUpgrade()
    }
    return document
  }

  /**
   * Write a coerced document back to disk when it needed upgrading.
   *
   * Re-reads inside the lock, so two windows upgrading the same legacy file
   * write it once instead of racing.
   *
   * @returns {Promise<void>}
   */
  async #persistUpgrade() {
    try {
      await this.#withLock(async () => {
        const { value, damaged } = await readJsonFile(this.#file)
        if (damaged) return
        const { document, rekeyed } = coerceDocument(value)
        const legacyVersion = value !== undefined && value !== null && value.version !== STORE_VERSION
        if (!legacyVersion && !rekeyed) return
        await writeJsonFileAtomic(this.#file, document)
        this.#lastDocument = document
      })
    } catch (error) {
      report(this.#logger, 'warn', `store upgrade could not be persisted: ${describeError(error)}`)
    }
  }

  /**
   * Take the cross-process lock, or give up after {@link LOCK_WAIT_MS}.
   *
   * The lock is an exclusively created sibling file: cheap enough for a store
   * written once per user action, and visible to every DSH window. Giving up
   * (or failing to create it at all) degrades to the old unlocked behaviour
   * rather than blocking the feature.
   *
   * @returns {Promise<(() => Promise<void>) | undefined>} the release function, undefined when unlocked.
   */
  async #acquireLock() {
    const lock = `${this.#file}.lock`
    const deadline = Date.now() + LOCK_WAIT_MS
    try {
      await mkdir(dirname(this.#file), { recursive: true })
    } catch {
      // writeJsonFileAtomic creates it for the write itself.
    }
    for (;;) {
      try {
        const handle = await open(lock, 'wx')
        try {
          await handle.writeFile(`${process.pid}\n${Date.now()}\n`)
        } catch {
          // An empty lock file is still a lock.
        }
        await handle.close()
        return async () => {
          try {
            await unlink(lock)
          } catch {
            // Someone else already cleaned up a lock we no longer own.
          }
        }
      } catch (error) {
        if (error?.code !== 'EEXIST') return undefined
        if (Date.now() >= deadline) return undefined
        try {
          const info = await stat(lock)
          if (Date.now() - info.mtimeMs > LOCK_STALE_MS) {
            await unlink(lock).catch(() => {})
            continue
          }
        } catch {
          // The lock vanished between open() and stat(); retry immediately.
          continue
        }
        await new Promise((resolve) => setTimeout(resolve, 20 + Math.random() * 30))
      }
    }
  }

  /**
   * Run an operation while holding the cross-process lock.
   *
   * @template T
   * @param {() => Promise<T>} run - the operation.
   * @returns {Promise<T>} its result.
   */
  async #withLock(run) {
    const release = await this.#acquireLock()
    this.#inLock = true
    try {
      return await run()
    } finally {
      this.#inLock = false
      if (release !== undefined) await release()
    }
  }

  /**
   * Read the document, falling back to the last good copy when the file cannot
   * be read (another program holding it open, a transient EACCES).
   *
   * Mutations deliberately do not use this: writing on top of a read that
   * failed would replace a good store with an empty one.
   *
   * @returns {Promise<object>} the current document.
   */
  async #readTolerant() {
    try {
      return await this.read()
    } catch (error) {
      report(this.#logger, 'warn',
        `store could not be read; serving the last known roots: ${describeError(error)}`)
      return this.#lastDocument ?? coerceDocument(undefined).document
    }
  }

  /**
   * Run a mutation against the document and persist the result.
   *
   * The mutator runs between a read and a write while the cross-process lock is
   * held, so it may be async but must stay short: another window is waiting.
   *
   * @template T
   * @param {(document: ReturnType<typeof coerceDocument>) => T | Promise<T>} mutate - the change.
   * @returns {Promise<T>} whatever the mutator returned.
   */
  async update(mutate) {
    const run = this.#chain.then(() => this.#withLock(async () => {
      const document = await this.read()
      const result = await mutate(document)
      await writeJsonFileAtomic(this.#file, document)
      this.#lastDocument = document
      return result
    }))
    // Keep the chain alive after a failure, otherwise one rejected write would
    // poison every later call.
    this.#chain = run.catch((error) => {
      report(this.#logger, 'warn', `store write failed: ${describeError(error)}`)
    })
    return run
  }

  /**
   * Read-modify-write of one workspace's roots, under the store lock.
   *
   * Every caller that used to do `list()` / change / `write()` (attach, detach,
   * rename, mode, move…) raced with another DSH window doing the same: both
   * read the same list, both wrote a full replacement, and the later write
   * erased the earlier one. Doing the whole sequence inside the lock makes the
   * read and the write see the same state.
   *
   * The mutator may be async (path checks stat the filesystem) but runs while
   * the lock is held, so it should stay short. Return `{ roots }` to persist a
   * new list; omit `roots` to leave the store untouched (a refusal).
   *
   * @template T
   * @param {string} workspacePath - absolute workspace directory.
   * @param {(roots: object[]) => T | Promise<T>} mutate - the change.
   * @returns {Promise<T>} whatever the mutator returned.
   */
  async updateRoots(workspacePath, mutate) {
    return this.update(async (document) => {
      const key = canonical(workspacePath)
      const existing = document.workspaces[key]
      const roots = existing === undefined ? [] : existing.roots.map((root) => ({ ...root }))
      const outcome = await mutate(roots)
      if (outcome === null || typeof outcome !== 'object' || outcome.roots === undefined) return outcome
      const next = sanitizeRoots(outcome.roots)
      if (next.length === 0) {
        delete document.workspaces[key]
      } else {
        document.workspaces[key] = {
          path: existing?.path ?? workspacePath,
          roots: next,
          searchEnabled: existing?.searchEnabled !== false,
          updatedAt: new Date().toISOString(),
        }
      }
      return outcome
    })
  }

  /**
   * The roots attached to one workspace.
   * @param {string} workspacePath - absolute workspace directory.
   * @returns {Promise<{ alias: string, path: string, mode: string }[]>} attached roots.
   */
  async list(workspacePath) {
    const document = await this.#readTolerant()
    const entry = document.workspaces[canonical(workspacePath)]
    return entry === undefined ? [] : entry.roots.map((root) => ({ ...root }))
  }

  /**
   * Replace the root list of one workspace.
   * @param {string} workspacePath - absolute workspace directory.
   * @param {{ alias: string, path: string, mode: string }[]} roots - the new list.
   * @returns {Promise<void>} resolves once persisted.
   */
  async write(workspacePath, roots) {
    await this.update((document) => {
      const key = canonical(workspacePath)
      if (roots.length === 0) {
        delete document.workspaces[key]
        return
      }
      document.workspaces[key] = {
        path: workspacePath,
        roots: sanitizeRoots(roots),
        searchEnabled: document.workspaces[key]?.searchEnabled !== false,
        updatedAt: new Date().toISOString(),
      }
    })
  }

  /**
   * Whether content search (`workspace_grep`) is enabled for one workspace.
   *
   * Defaults to `true`: the toggle exists so a workspace with huge roots can
   * opt out, not so every workspace has to opt in.
   *
   * @param {string} workspacePath - absolute workspace directory.
   * @returns {Promise<boolean>} the flag.
   */
  async searchEnabled(workspacePath) {
    const document = await this.#readTolerant()
    const entry = document.workspaces[canonical(workspacePath)]
    return entry === undefined ? true : entry.searchEnabled !== false
  }

  /**
   * Turn content search on or off for one workspace.
   *
   * Creating the entry when it does not exist keeps the flag independent from
   * the root list: a workspace can disable search before attaching anything.
   *
   * @param {string} workspacePath - absolute workspace directory.
   * @param {boolean} enabled - the new value.
   * @returns {Promise<boolean>} the value that was stored.
   */
  async setSearchEnabled(workspacePath, enabled) {
    const value = enabled !== false
    await this.update((document) => {
      const key = canonical(workspacePath)
      const existing = document.workspaces[key]
      document.workspaces[key] = {
        path: existing?.path ?? workspacePath,
        roots: existing?.roots ?? [],
        searchEnabled: value,
        updatedAt: new Date().toISOString(),
      }
    })
    return value
  }

  /**
   * Every workspace entry, for diagnostics and migration.
   * @returns {Promise<{ path: string, roots: { alias: string, path: string, mode: string }[], searchEnabled: boolean }[]>} the entries.
   */
  async entries() {
    const document = await this.#readTolerant()
    return Object.values(document.workspaces).map((entry) => ({
      path: entry.path,
      roots: entry.roots.map((root) => ({ ...root })),
      searchEnabled: entry.searchEnabled !== false,
    }))
  }
}

/**
 * Canonical map key for a workspace path.
 *
 * Delegates to `canonicalKey` so the store, the routes and the tools all spell
 * a workspace the same way; two spellings of one directory used to produce two
 * separate entries.
 *
 * @param {string} path - workspace directory.
 * @returns {string} the key.
 */
function canonical(path) {
  return canonicalKey(path)
}
