import { atom, read, update } from 'claude-code'
import type { Register } from 'claude-code'

import type { Touch } from '../types'

const PANE = 'filetree-live'
const SKIP = new Set(['.git', 'node_modules', '.next', 'dist', '__pycache__'])
const MAX_ROWS = 400
const WRITERS = new Set(['Edit', 'Write', 'NotebookEdit'])
const READERS = new Set(['Read', 'Grep', 'Glob'])
const DIR_TOOLS = new Set(['Grep', 'Glob']) // their `path` is a directory

// Keys are absolute, "/" separated, lower-cased (Windows paths are case-insensitive).
const touched = atom(
  { plugin: 'filetree-live', key: 'touched' } as const,
  {} as Record<string, Touch>,
  { shape: 'touched-2' },
)
// The tree follows the work: '' = the session's cwd, else the folder of a file outside it.
const root = atom({ plugin: 'filetree-live', key: 'root' } as const, '', { shape: 'root-1' })

// Folders the person opened (true) or closed (false) by clicking; beats the automatic rule.
const expanded = atom(
  { plugin: 'filetree-live', key: 'expanded' } as const,
  {} as Record<string, boolean>,
  { shape: 'expanded-1' },
)

const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '')
const isAbs = (p: string) => /^([a-z]:)?\//i.test(p)
const inside = (dir: string, p: string) =>
  p.toLowerCase() === dir.toLowerCase() || p.toLowerCase().startsWith(dir.toLowerCase() + '/')

const win = (p: string) => p.replace(/\//g, '\\')

// Explorer opens a file with its default app, a folder as a window; `/select,` marks a file.
async function explorer($: any, arg: string) {
  try {
    // `start` goes through the shell's open verb, which brings the window forward more
    // reliably than a bare explorer.exe (its exit code 1 is normal). /select, needs explorer.
    const argv = arg.startsWith('/select,')
      ? ['explorer.exe', arg]
      : ['cmd.exe', '/c', 'start', '""', arg]
    await $.process.run(argv, { timeoutMs: 5000 })
  } catch {
    $.ui.toast(`Cannot open ${arg}`)
  }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'filetree',
      description: 'Show the live file tree (highlights files Claude reads/edits)',
    })
    // No pane open here: no surface is attached yet at session.start, and the engine
    // reports that refusal even when caught. session.attach opens it instead.
    return next(e)
  })

  // The app's surface attaches after session.start; the pane opens then.
  on('session.attach', async ($, e, next) => {
    $.ui.open({ id: PANE, title: 'Files' }).catch(() => {})
    return next(e)
  })

  on('command.run', { command: 'filetree' }, async $ => {
    await $.ui.open({ id: PANE, title: 'Files' })
    return { text: 'File tree pane opened.' }
  })

  on('tool.call', async ($, e, next) => {
    const input = e as unknown as Record<string, unknown>
    const kind = WRITERS.has(e.tool) ? 'write' : READERS.has(e.tool) ? 'read' : undefined
    const raw = input.file_path ?? input.notebook_path ?? input.path
    if (kind === undefined || typeof raw !== 'string' || !raw) return next(e)

    const cwd = norm(await $.session.cwd())
    const abs = norm(isAbs(norm(raw)) ? raw : `${cwd}/${raw}`)
    const key = abs.toLowerCase()
    // Outside the cwd: draw that file's folder (or the searched folder) instead.
    // Grep/Glob `path` may be a file or a folder; a Write target may not exist yet.
    const isDir = DIR_TOOLS.has(e.tool) && (await $.fs.stat(abs).then(s => s.kind === 'dir', () => false))
    const dir = isDir ? abs : abs.slice(0, abs.lastIndexOf('/')) || '/'
    const newRoot = inside(cwd, abs) ? '' : /^[a-z]:$/i.test(dir) ? `${dir}/` : dir

    await update($, root, () => newRoot)
    // A write stays "write" even if a later read touches the same file.
    await update($, touched, m => ({
      ...m,
      [key]: { kind: m[key]?.kind === 'write' ? 'write' : kind, isLive: true },
    }))
    const ran = await next(e)
    await update($, touched, m => ({ ...m, [key]: { ...m[key]!, isLive: false } }))
    return ran
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button } = $.ui.resolve(e)
    const marks = await read($, touched)
    const base = (await read($, root)) || norm(await $.session.cwd())
    const manual = await read($, expanded)
    const rows: { depth: number; name: string; key: string; path: string; isDir: boolean; isOpen: boolean }[] = []
    const keys = Object.keys(marks)

    // Automatically open only directories on the way to a touched file, so the tree stays short;
    // a click on a folder overrides that.
    const isOpen = (dirKey: string) =>
      dirKey === base.toLowerCase() || (manual[dirKey] ?? keys.some(k => k.startsWith(dirKey + '/')))

    async function walk(dir: string, depth: number) {
      const entries = await $.fs.list(dir)
      entries.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === 'dir' ? -1 : 1))
      for (const f of entries) {
        if (rows.length >= MAX_ROWS) return
        if (f.kind === 'dir' && SKIP.has(f.name)) continue
        const child = `${dir.replace(/\/$/, '')}/${f.name}`
        const isDir = f.kind === 'dir'
        const isOpened = isDir && isOpen(child.toLowerCase())
        rows.push({ depth, name: f.name, key: child.toLowerCase(), path: child, isDir, isOpen: isOpened })
        if (isOpened) await walk(child, depth + 1)
      }
    }
    try {
      await walk(base, 0)
    } catch {
      return <Text color="error">Cannot list {base}</Text>
    }

    const room = Math.max(1, (e.viewport?.rows ?? 24) - 5)
    // Keep the touched rows in view: window starts just above the first marked row.
    const first = Math.max(0, rows.findIndex(r => marks[r.key]))
    const start = Math.min(Math.max(0, first - 3), Math.max(0, rows.length - room))

    return (
      <Box flexDirection="column">
        <Button key="root" label={base} plain onPress={() => explorer($, win(base))} />
        {rows.slice(start, start + room).map(r => {
          const m = marks[r.key]
          const label = `${'  '.repeat(r.depth)}${r.isDir ? (r.isOpen ? '▾ ' : '▸ ') : '  '}${r.name}`
          // Folder: fold/unfold here. File: open with its default app.
          const open = r.isDir
            ? () => update($, expanded, x => ({ ...x, [r.key]: !r.isOpen }))
            : () => explorer($, win(r.path))
          // The 📂 button shows the item in Explorer.
          const reveal = () => explorer($, r.isDir ? win(r.path) : `/select,${win(r.path)}`)
          return (
            <Box gap={1}>
              {/* A Button takes a plain label only: no colors, so the mark is a glyph and
                  touched rows are the ones drawn at full strength. */}
              <Button
                key={r.path}
                label={m ? `${label} ${m.kind === 'write' ? '✎' : '◉'}` : label}
                plain
                dimColor={m ? undefined : !r.isDir}
                onPress={open}
              />
              {m || r.isDir ? <Button key={`${r.path}#dir`} label="📂" plain dimColor onPress={reveal} /> : null}
            </Box>
          )
        })}
      </Box>
    )
  })
}
