/**
 * An in-memory mirror of the store, for the synchronous prompt callback.
 *
 * Prompt assembly cannot await, but the store lives on disk. This class keeps a
 * copy that is refreshed on a timer and after every write, so the section
 * renders from memory while still tracking edits made by hand or by another
 * DSH window.
 *
 * @module dsh-multi-root/snapshot
 */

import { report, describeError } from './util.js'
import { workspaceKey } from './context.js'
import { readRootAgentsFile } from './browse.js'
import { detectCommands } from './build.js'
import { countSkills } from './skills.js'

/** How often the mirror re-reads the store. */
const REFRESH_INTERVAL_MS = 5000

/**
 * How long a root's skill count is reused.
 *
 * Counting stats one file per skill, so redoing it for every root on every
 * refresh would turn a cheap poll into a directory walk. A root's skills change
 * when a person adds or removes one, not between two timer ticks.
 */
const SKILL_COUNT_TTL_MS = 30_000

export class RootSnapshot {
  /** @type {InstanceType<import('./store.js').RootStore>} */
  #store
  /** @type {import('./git.js').GitStatusCache | undefined} */
  #git
  /** @type {object | undefined} */
  #logger
  /** @type {Map<string, { path: string, roots: { alias: string, path: string, mode: string }[] }>} */
  #byWorkspace = new Map()
  /** @type {Map<string, string>} root path → its AGENTS.md (or CLAUDE.md) notes */
  #agentsByRoot = new Map()
  /** @type {Map<string, object>} root path → detected build/test commands */
  #commandsByRoot = new Map()
  /** @type {Map<string, { count: number, at: number }>} root path → skills it contributes */
  #skillsByRoot = new Map()
  /** @type {boolean} */
  #ready = false
  /** @type {Promise<void> | undefined} the refresh in flight, if any. */
  #refreshing
  /** @type {(() => { showGit?: boolean }) | undefined} */
  #configOf

  /**
   * @param {object} options - dependencies.
   * @param {InstanceType<import('./store.js').RootStore>} options.store - the backing store.
   * @param {import('./git.js').GitStatusCache} [options.git] - optional git reporter.
   * @param {object} [options.logger] - a logger.
   * @param {() => { showGit?: boolean }} [options.configOf] - reads the live config.
   */
  constructor({ store, git, logger, configOf }) {
    this.#store = store
    this.#git = git
    this.#logger = logger
    this.#configOf = configOf
  }

  /** @returns {boolean} whether at least one successful read has happened. */
  get ready() {
    return this.#ready
  }

  /**
   * Re-read every workspace entry and warm git metadata for the roots.
   *
   * Refreshes are coalesced: the timer, every tool call and every panel poll
   * ask for one, and a slow root (network share, cold `git`) would otherwise
   * stack a second full scan on top of the first and let whichever finished
   * last win. Concurrent callers await the same run.
   *
   * @returns {Promise<void>} resolves when the mirror is current.
   */
  refresh() {
    if (this.#refreshing !== undefined) return this.#refreshing
    const run = this.#runRefresh().finally(() => {
      if (this.#refreshing === run) this.#refreshing = undefined
    })
    this.#refreshing = run
    return run
  }

  /**
   * One refresh pass.
   * @returns {Promise<void>} resolves when the mirror is current.
   */
  async #runRefresh() {
    try {
      const entries = await this.#store.entries()
      const next = new Map()
      for (const entry of entries) {
        next.set(workspaceKey(entry.path), { path: entry.path, roots: entry.roots })
      }
      this.#byWorkspace = next
      this.#ready = true
      const directories = entries.flatMap((entry) => entry.roots.map((root) => root.path))
      // The git column is optional: with it off the panel never reads a status,
      // so spawning one `git status` per root every five seconds is pure cost.
      if (this.#git !== undefined && this.#configOf?.()?.showGit !== false) {
        await this.#git.warm(directories)
      }
      await this.#readAgentsFiles(directories)
      await this.#detectCommands(directories)
      await this.#countSkills(entries.flatMap((entry) => entry.roots))
    } catch (error) {
      report(this.#logger, 'info', `could not refresh attached roots: ${describeError(error)}`)
    }
  }

  /**
   * Read each root's top-level agent instructions, best effort.
   *
   * A repository's `AGENTS.md` is the strongest hint about how to work in it,
   * and the official discovery never looks outside the session directory. The
   * text is capped per root so a chatty file cannot flood the prompt.
   *
   * @param {string[]} directories - every attached root path.
   * @returns {Promise<void>}
   */
  async #readAgentsFiles(directories) {
    const next = new Map()
    for (const directory of directories) {
      if (next.has(directory)) continue
      try {
        const text = await readRootAgentsFile(directory)
        if (text !== undefined) next.set(directory, text)
      } catch {
        // An unreadable file is the same as an absent one.
      }
    }
    this.#agentsByRoot = next
  }

  /**
   * The agent instructions declared by one root.
   * @param {string} directory - an absolute root path.
   * @returns {string | undefined} its notes, if any.
   */
  agentsOf(directory) {
    return this.#agentsByRoot.get(directory)
  }

  /**
   * Sniff each new root's build system, once.
   *
   * Detection reads a bounded slice of the tree, so it runs only for paths the
   * mirror has not seen yet: a settled workspace costs nothing after the first
   * refresh, and a newly attached root costs one shallow scan.
   *
   * @param {string[]} directories - every attached root path.
   * @returns {Promise<void>}
   */
  async #detectCommands(directories) {
    for (const directory of directories) {
      if (this.#commandsByRoot.has(directory)) continue
      try {
        this.#commandsByRoot.set(directory, await detectCommands(directory))
      } catch {
        this.#commandsByRoot.set(directory, { kind: 'none' })
      }
    }
  }

  /**
   * The build/test commands detected for one root.
   * @param {string} directory - an absolute root path.
   * @returns {{ build?: { command: string }, test?: { command: string } } | undefined} what was sniffed.
   */
  commandsOf(directory) {
    return this.#commandsByRoot.get(directory)
  }

  /**
   * Count each root's skills, for the tables that say how many it contributes.
   *
   * Only roots with sharing switched on are counted: the column exists to show
   * what a root adds to the session, and an off root adds nothing regardless of
   * what it ships. Counts are reused for `SKILL_COUNT_TTL_MS`, and an entry
   * disappears the moment sharing is switched off, so turning it back on counts
   * again instead of serving a stale number.
   *
   * @param {{ path: string, skillsEnabled?: boolean }[]} roots - every attached root.
   * @returns {Promise<void>}
   */
  async #countSkills(roots) {
    const now = Date.now()
    const live = new Set()
    for (const root of roots) {
      if (root.skillsEnabled !== true) continue
      if (live.has(root.path)) continue
      live.add(root.path)
      const cached = this.#skillsByRoot.get(root.path)
      if (cached !== undefined && now - cached.at < SKILL_COUNT_TTL_MS) continue
      let count = 0
      try {
        count = await countSkills(root)
      } catch {
        // An unreadable root simply contributes no skills.
      }
      this.#skillsByRoot.set(root.path, { count, at: now })
    }
    for (const path of [...this.#skillsByRoot.keys()]) {
      if (!live.has(path)) this.#skillsByRoot.delete(path)
    }
  }

  /**
   * The number of skills one root contributes, from memory.
   * @param {string} directory - an absolute root path.
   * @returns {number | undefined} the count, or undefined when sharing is off.
   */
  skillCountOf(directory) {
    return this.#skillsByRoot.get(directory)?.count
  }

  /**
   * Every attached root, across all workspaces.
   *
   * The readonly guard needs this: when a tool names an absolute path it does
   * not say which workspace the path belongs to, and a path inside any
   * readonly root should be refused regardless of which session asked.
   *
   * @returns {{ alias: string, path: string, mode: string, workspace: string }[]} all roots.
   */
  allRoots() {
    const roots = []
    for (const entry of this.#byWorkspace.values()) {
      for (const root of entry.roots) {
        roots.push({ alias: root.alias, path: root.path, mode: root.mode, workspace: entry.path })
      }
    }
    return roots
  }

  /**
   * The roots attached to a workspace, from memory.
   * @param {string} workspacePath - an absolute workspace directory.
   * @returns {{ alias: string, path: string, mode: string }[]} attached roots.
   */
  rootsOf(workspacePath) {
    return this.#byWorkspace.get(workspaceKey(workspacePath))?.roots ?? []
  }

  /**
   * A synchronous git lookup for the prompt table.
   * @param {string} directory - an absolute directory path.
   * @returns {{ branch: string, dirty: boolean } | undefined} cached status, if fresh.
   */
  gitStatus(directory) {
    return this.#git?.peek(directory, true)
  }

  /**
   * Start the periodic refresh.
   * @param {object} ctx - the plugin context, for disposal.
   * @returns {() => void} a stop function.
   */
  start(ctx) {
    const timer = setInterval(() => {
      void this.refresh()
    }, REFRESH_INTERVAL_MS)
    // Never hold the process open just to poll a JSON file.
    if (typeof timer?.unref === 'function') timer.unref()
    const stop = () => clearInterval(timer)
    try {
      // Cordis runs the body now and keeps the returned function as the
      // disposer; passing `stop` itself would clear the timer immediately.
      ctx.effect(() => stop)
    } catch {
      // Without an effect API the timer still exists; it is unref'd either way.
    }
    return stop
  }
}
