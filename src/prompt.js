/**
 * Rendering of the attached-root table.
 *
 * Two consumers read the same table: the model-facing prompt section and the
 * `workspace_roots` tool result. Keeping one renderer means the model cannot
 * be told two different things about the same workspace.
 *
 * Everything here is synchronous and pure so it can run inside a prompt
 * assembly callback, which has no opportunity to await.
 *
 * @module dsh-multi-root/prompt
 */

import { directoryOf } from './context.js'

/** Name of the prompt section this bundle owns. */
export const SECTION_NAME = 'dsh-multi-root:roots'

/** Tool name, re-exported so the entry point has a single source of truth. */
export const TOOL_NAME = 'workspace_roots'

/** Shown when a workspace has no roots attached yet. */
const EMPTY_LINE = 'No additional roots are attached to this workspace.'

/**
 * The workspace a prompt assembly is being rendered for.
 *
 * Uses the same structural lookup as the tool, so the table the model sees is
 * always the list the tool wrote.
 *
 * @param {{ scope?: object, signal?: AbortSignal } | undefined} context - assembly context.
 * @returns {string | undefined} the absolute session directory, if known.
 */
export function sectionWorkspacePath(context) {
  return directoryOf(context)
}

/**
 * Render the attached-root table.
 *
 * @param {object} input - what to render.
 * @param {string} input.workspacePath - the workspace the table belongs to.
 * @param {readonly { alias: string, path: string, mode: string }[]} input.roots - attached roots.
 * @param {(path: string) => { branch: string, dirty: boolean, ahead?: number, behind?: number } | undefined} [input.gitStatus]
 *   - a synchronous status lookup; omitted when git reporting is off.
 * @param {readonly string[]} [input.commands] - detected build/test lines, one per root.
 * @param {(path: string) => string | undefined} [input.notes]
 *   - a synchronous lookup of a root's own AGENTS.md text.
 * @param {(path: string) => number | undefined} [input.skills]
 *   - a synchronous lookup of how many skills a root contributes; undefined
 *     when that root keeps its skills to itself.
 * @param {number} [input.maxChars] - character budget for the whole table.
 * @param {string} [input.heading] - title line, so prompt and tool output can differ.
 * @returns {string} the table, or an empty string when there is nothing to say.
 */
export function renderRootsTable({ workspacePath, roots, gitStatus, commands, notes, skills, maxChars = 4000, heading }) {
  if (!Array.isArray(roots) || roots.length === 0) return ''
  const title = heading ?? 'Additional workspace roots (attached with dsh-multi-root)'
  const preamble = [title, '']
  if (typeof workspacePath === 'string' && workspacePath !== '') {
    preamble.push(`Primary workspace directory: ${workspacePath}`, '')
  }

  const withGit = typeof gitStatus === 'function'
    && roots.some((root) => gitStatus(root.path) !== undefined)

  // A root that keeps its skills to itself reports no number, so the column
  // exists only when at least one root shares them.
  const skillsOf = typeof skills === 'function' ? skills : undefined
  const withSkills = skillsOf !== undefined
    && roots.some((root) => typeof skillsOf(root.path) === 'number')

  const columns = ['alias', 'path', 'mode']
  if (withGit) columns.push('git')
  if (withSkills) columns.push('skills')

  const rows = roots.map((root) => {
    const row = [root.alias, root.path, root.mode]
    if (withGit) {
      const status = gitStatus(root.path)
      if (status === undefined) {
        row.push('—')
      } else {
        const divergence = `${status.ahead ? ` ↑${status.ahead}` : ''}${status.behind ? ` ↓${status.behind}` : ''}`
        row.push(`${status.branch}${status.dirty ? '*' : ''}${divergence}`)
      }
    }
    if (withSkills) {
      const count = skillsOf(root.path)
      row.push(typeof count === 'number' ? String(count) : '—')
    }
    return row
  })

  const widths = columns.map((column, index) =>
    Math.max(column.length, ...rows.map((row) => row[index].length)))
  const emit = (row) => `| ${row.map((cell, index) => cell.padEnd(widths[index])).join(' | ')} |`
  const header = [
    emit(columns),
    `| ${widths.map((width) => '-'.repeat(width)).join(' | ')} |`,
  ]

  const footer = [
    '',
    'These paths are absolute and outside the primary workspace directory.',
    '`readwrite` roots may be edited and used for commands; `readonly` roots must only be read.',
    'A `*` after a branch name means the working tree has uncommitted changes.',
  ]
  if (withSkills) {
    footer.push('The `skills` column counts the skills that root contributes to this session; `—` means it shares none.')
  }
  footer.push('Use the `workspace_roots` tool to list, attach or detach roots.')

  const budget = Number.isFinite(maxChars) && maxChars > 0 ? maxChars : 4000

  // Repo notes are appended after the table and share its budget: the table is
  // the navigational fact, the notes are commentary, so the table wins ties.
  const noteBlocks = []
  if (typeof notes === 'function') {
    for (const root of roots) {
      const text = notes(root.path)
      if (typeof text !== 'string' || text.trim() === '') continue
      noteBlocks.push(`#### ${root.alias} (${root.path})\n${text.trim()}`)
    }
  }
  const notesSection = noteBlocks.length === 0
    ? ''
    : `\n\nRepository notes (each root's own AGENTS.md):\n\n${noteBlocks.join('\n\n')}`

  const commandList = Array.isArray(commands) ? commands.filter((line) => typeof line === 'string' && line !== '') : []
  const commandsSection = commandList.length === 0
    ? ''
    : `\n\nBuild and test commands (detected for each root; override with \`/multi-root build <ref> "<command>"\`):\n\n${commandList.map((line) => `- ${line}`).join('\n')}`

  const extras = commandsSection + notesSection

  const fixed = [...preamble, ...header, ...footer].join('\n').length

  for (let count = rows.length; count >= 0; count -= 1) {
    const included = rows.slice(0, count)
    const omitted = rows.length - count
    const notice = omitted === 0
      ? ''
      : `\n\n… ${omitted} more root(s) omitted to stay within the prompt budget.${extras === '' ? '' : ' Repository notes were dropped too — raise promptMaxChars if the repo rules matter.'}`
    const body = included.map(emit).join('\n')
    const roomForExtras = omitted === 0 ? extras : ''
    const total = fixed + body.length + notice.length + roomForExtras.length
    if (count === 0 || total <= budget) {
      return [...preamble, ...header, body, ...footer].join('\n') + notice + roomForExtras
    }
  }
  return ''
}

/**
 * A single line for workspaces that have nothing attached.
 *
 * Kept in one place so the prompt does not vary in wording between steps, which
 * would make the model think something changed.
 * @returns {string} the empty-state line.
 */
export function renderEmptyRoots() {
  return EMPTY_LINE
}
