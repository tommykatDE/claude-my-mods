import { atom, read, update } from 'claude-code'
import type { Register } from 'claude-code'

import type { Board, Ev, Tally, Touch } from '../types'

const PANE = 'flow-map'
const TITLE = 'Maptree'
const MAX_EVENTS = 60
const MAX_ROWS = 12
const LABEL_LEN = 42
const STALE_MS = 5 * 60_000 // a call "running" longer than this with no end is not running

const CATS = ['You', 'Model', 'Memory', 'Files', 'Shell', 'Network', 'Browser', 'Agents', 'Skills', 'Hooks'] as const
const GLYPH: Record<string, string> = {
  You: '☺',
  Model: '✦',
  Memory: '❖',
  Files: '▤',
  Shell: '>_',
  Network: '⇄',
  Browser: '◍',
  Agents: '⁂',
  Skills: '★',
  Hooks: '↯',
}

// Events and per-area counts live in ONE value, so one tool call is one write and one redraw.
const board = atom({ plugin: 'flow-map', key: 'board' } as const, { events: [], counts: {} } as Board, {
  shape: 'board-2',
})
const filter = atom({ plugin: 'flow-map', key: 'filter' } as const, '', { shape: 'filter-1' })
const model = atom({ plugin: 'flow-map', key: 'model' } as const, '', { shape: 'model-1' })
const context = atom({ plugin: 'flow-map', key: 'context' } as const, null as number | null, {
  shape: 'context-1',
})

// File tree (ported from filetree-live). Keys are absolute, "/" separated, lower-cased.
const touched = atom({ plugin: 'flow-map', key: 'touched' } as const, {} as Record<string, Touch>, {
  shape: 'touched-1',
})
// The tree follows the work: '' = the session's cwd, else the folder of a file outside it.
const root = atom({ plugin: 'flow-map', key: 'root' } as const, '', { shape: 'root-1' })
// Folders the person opened (true) or closed (false) by clicking; beats the automatic rule.
const expanded = atom({ plugin: 'flow-map', key: 'expanded' } as const, {} as Record<string, boolean>, {
  shape: 'expanded-1',
})

const SKIP = new Set(['.git', 'node_modules', '.next', 'dist', '__pycache__'])
const TREE_WALK = 400 // walk cap
const TREE_ROWS = 30 // rows drawn
const WRITERS = new Set(['Edit', 'Write', 'NotebookEdit'])
const READERS = new Set(['Read', 'Grep', 'Glob'])
const DIR_TOOLS = new Set(['Grep', 'Glob']) // their `path` is a directory

const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '')
const isAbs = (p: string) => /^([a-z]:)?\//i.test(p)
const inside = (dir: string, p: string) =>
  p.toLowerCase() === dir.toLowerCase() || p.toLowerCase().startsWith(dir.toLowerCase() + '/')
const win = (p: string) => p.replace(/\//g, '\\')

// ---------- classification (pure, cheap) ----------

// Calls that are over in well under a second: recorded once, at the end (see `done`).
const QUICK_TOOLS = new Set(['Read', 'Edit', 'Write', 'NotebookEdit', 'Glob', 'Grep'])
const FILE_TOOLS = new Set(['Read', 'Edit', 'Write', 'NotebookEdit', 'Glob', 'Grep'])

function strs(i: Record<string, unknown>): string {
  let s = ''
  for (const k of ['file_path', 'path', 'notebook_path', 'command', 'pattern']) {
    const v = i[k]
    if (typeof v === 'string') s += ' ' + v.slice(0, 400)
  }
  return s.replace(/\\/g, '/')
}

function classify(tool: string, i: Record<string, unknown>): string | undefined {
  if (/^mcp__.*(claude-mem|memory)|^mem-/i.test(tool) || /(^|\/)memory\/|MEMORY\.md/i.test(strs(i))) return 'Memory'
  if (tool === 'Bash' || tool === 'PowerShell') return 'Shell'
  if (FILE_TOOLS.has(tool)) return 'Files'
  if (tool === 'WebFetch' || tool === 'WebSearch') return 'Network'
  if (/^mcp__(Claude_Browser|claude-in-chrome|computer-use)/.test(tool) || tool === 'computer') return 'Browser'
  if (tool === 'Agent' || tool === 'Task') return 'Agents'
  if (tool === 'Skill') return 'Skills'
  if (tool.startsWith('mcp__')) return 'Network' // other MCP servers are outside services
  return undefined
}

// ---------- relations between areas (heuristic, cheap, conservative) ----------

type Rel = { via?: string; also?: string[] }
const REL_MAX = 10 // relation events drawn as arcs

// Set by a main-loop Skill call; cleared at prompt.submit / turn.complete. Not an atom: no write, no redraw.
let skillDriven = false

const SH_FILES =
  /(?:^|[^>\d&=-])>>?\s*(?!&|\/dev\/null)[^\s|&;]|\btee\b|\bsed\s+(?:-\S+\s+)*-i|\b(?:cp|mv|rm|rmdir|mkdir|touch)\s|\bgit\s+(?:checkout|restore|apply|mv|rm)\b|\b(?:Set-Content|Add-Content|Out-File|New-Item|Remove-Item|Copy-Item|Move-Item)\b|\b(?:python3?|node)\s+-[ce]\b.*\b(?:write\w*|open\s*\()/i
const SH_NET =
  /\b(?:curl|wget)\b|\bgit\s+(?:push|pull|fetch|clone)\b|\b(?:npm|pnpm|yarn)\s+(?:install|i|add)\b|\bpip3?\s+install\b|\bclaude\s+plugin\s+marketplace\s+update\b/i

// Areas a shell command reaches besides Shell itself (Memory is added by relOf: classify already moves those calls).
function shellTargets(cmd: string): string[] {
  const c = cmd.slice(0, 1500).replace(/\\/g, '/')
  const out: string[] = []
  if (SH_FILES.test(c)) out.push('Files')
  if (SH_NET.test(c)) out.push('Network')
  return out
}

function relOf(tool: string, i: Record<string, unknown>, cat: string): Rel | undefined {
  let via: string | undefined
  let also: string[] | undefined
  if (tool === 'Bash' || tool === 'PowerShell') {
    const t = shellTargets(typeof i.command === 'string' ? i.command : '')
    if (cat === 'Memory') t.unshift('Memory')
    if (t.length) also = t
  }
  if (i.agentId) via = 'Agents'
  else if (skillDriven && tool !== 'Skill') via = 'Skills'
  if (via === cat) via = undefined
  return via || also ? { ...(via ? { via } : {}), ...(also ? { also } : {}) } : undefined
}

// Source -> target pairs of one event; 'Hooks' (denied) events draw nothing.
function edgesOf(x: Ev): [string, string][] {
  if (x.cat === 'Hooks') return []
  const out: [string, string][] = []
  if (x.via && x.via !== x.cat) out.push([x.via, x.cat])
  for (const t of x.also ?? []) if (t !== 'Shell') out.push(['Shell', t])
  return out
}

function labelOf(tool: string, i: Record<string, unknown>): string {
  const v = (k: string) => (typeof i[k] === 'string' ? (i[k] as string) : '')
  const base = (p: string) => p.replace(/\\/g, '/').split('/').pop() || p
  let t: string
  if (tool === 'Bash' || tool === 'PowerShell') t = v('command')
  else if (FILE_TOOLS.has(tool)) t = `${tool} ${base(v('file_path') || v('notebook_path') || v('path') || v('pattern'))}`
  else if (tool === 'WebFetch') t = v('url')
  else if (tool === 'WebSearch') t = v('query')
  else if (tool === 'Agent' || tool === 'Task') t = v('description') || v('subagent_type')
  else if (tool === 'Skill') t = v('skill')
  else t = tool.replace(/^mcp__/, '').replace(/__/g, ' ') + (v('url') ? ` ${v('url')}` : '')
  return t.replace(/\s+/g, ' ').trim().slice(0, LABEL_LEN)
}

function shortModel(m: string): string {
  return m.replace(/^claude-/, '').replace(/-\d{8}$/, '').slice(0, 18)
}

// ---------- state writes (never throw) ----------

async function begin($: any, id: string | undefined, cat: string, label: string, st: Ev['st'], rel?: Rel) {
  try {
    const t = await $.clock.now()
    const evId = id ?? `${cat}-${t}`
    await update($, board, b => ({
      events: [...b.events, { id: evId, cat, label, t, st, ...rel }].slice(-MAX_EVENTS),
      counts: { ...b.counts, [cat]: { n: (b.counts[cat]?.n ?? 0) + 1, err: b.counts[cat]?.err ?? 0 } },
    }))
  } catch {
    // the map is never worth a failed call
  }
}

// recat: a denied call moves from its tool's category to Hooks.
async function finish($: any, id: string, st: Ev['st'], cat: string, recat?: string) {
  try {
    const now = await $.clock.now()
    await update($, board, b => {
      const events = b.events.map(x => (x.id === id ? { ...x, st, d: now - x.t, ...(recat ? { cat: recat } : {}) } : x))
      if (st !== 'err' && !recat) return { events, counts: b.counts }
      const counts = { ...b.counts }
      const to = recat ?? cat
      if (recat) counts[cat] = { n: Math.max(0, (b.counts[cat]?.n ?? 0) - 1), err: b.counts[cat]?.err ?? 0 }
      counts[to] = { n: (counts[to]?.n ?? 0) + (recat ? 1 : 0), err: (counts[to]?.err ?? 0) + (st === 'err' ? 1 : 0) }
      return { events, counts }
    })
  } catch {
    // ignore
  }
}

// A quick call is recorded once, when it is over: one write, one redraw, no flicker.
async function done($: any, id: string, st: Ev['st'], cat: string, label: string, t0: number, recat?: string, rel?: Rel) {
  try {
    const now = await $.clock.now()
    const to = recat ?? cat
    await update($, board, b => ({
      events: [...b.events, { id, cat: to, label, t: t0, d: now - t0, st, ...rel }].slice(-MAX_EVENTS),
      counts: {
        ...b.counts,
        [to]: { n: (b.counts[to]?.n ?? 0) + 1, err: (b.counts[to]?.err ?? 0) + (st === 'err' ? 1 : 0) },
      },
    }))
  } catch {
    // ignore
  }
}

async function startModel($: any, turnId: string) {
  try {
    const now: string = await $.session.model()
    const prev = await read($, model)
    if (prev && prev !== now) await begin($, `sw-${turnId}`, 'Model', `${shortModel(prev)} → ${shortModel(now)}`, 'model')
    if (prev !== now) await update($, model, () => now)
    await begin($, turnId, 'Model', `${shortModel(now)} · Turn`, 'run')
  } catch {
    // ignore
  }
}

// ---------- file tree ----------

// Marks the file a file tool touches and moves the tree root; returns its key. Never throws.
async function mark($: any, tool: string, i: Record<string, unknown>): Promise<string | undefined> {
  try {
    const kind = WRITERS.has(tool) ? 'write' : READERS.has(tool) ? 'read' : undefined
    const raw = i.file_path ?? i.notebook_path ?? i.path
    if (kind === undefined || typeof raw !== 'string' || !raw) return undefined
    const cwd = norm(await $.session.cwd())
    const abs = norm(isAbs(norm(raw)) ? raw : `${cwd}/${raw}`)
    const key = abs.toLowerCase()
    // Outside the cwd: draw that file's folder (or the searched folder) instead.
    const isDir = DIR_TOOLS.has(tool) && (await $.fs.stat(abs).then((s: any) => s.kind === 'dir', () => false))
    const dir = isDir ? abs : abs.slice(0, abs.lastIndexOf('/')) || '/'
    const newRoot = inside(cwd, abs) ? '' : /^[a-z]:$/i.test(dir) ? `${dir}/` : dir
    await update($, root, () => newRoot)
    // A write stays "write" even if a later read touches the same file.
    await update($, touched, m => ({
      ...m,
      [key]: { kind: m[key]?.kind === 'write' ? 'write' : kind, isLive: true },
    }))
    return key
  } catch {
    return undefined
  }
}

async function unlive($: any, key: string | undefined) {
  if (key === undefined) return
  try {
    await update($, touched, m => (m[key] ? { ...m, [key]: { ...m[key], isLive: false } } : m))
  } catch {
    // ignore
  }
}

// Explorer opens a file with its default app, a folder as a window; `/select,` marks a file.
async function explorer($: any, arg: string) {
  try {
    // `start` brings the window forward more reliably than a bare explorer.exe;
    // /select, needs explorer.
    const argv = arg.startsWith('/select,') ? ['explorer.exe', arg] : ['cmd.exe', '/c', 'start', '""', arg]
    await $.process.run(argv, { timeoutMs: 5000 })
  } catch {
    $.ui.toast(`Cannot open ${arg}`)
  }
}

// Shortens a long name so a row never pushes the pane wider than the card.
const cut = (s: string, max: number, fromLeft = false) =>
  s.length <= max ? s : fromLeft ? `…${s.slice(s.length - max + 1)}` : `${s.slice(0, Math.max(8, max) - 1)}…`

type TreeRow = { depth: number; name: string; key: string; path: string; isDir: boolean; isOpen: boolean }
type TreeData = { base: string; rows: TreeRow[]; marks: Record<string, Touch>; start: number; isError: boolean }

// What the file tree shows: the visible rows, the marks, and where the window starts.
async function treeData($: any): Promise<TreeData> {
  const marks = await read($, touched)
  const base = (await read($, root)) || norm(await $.session.cwd())
  const manual = await read($, expanded)
  const rows: TreeRow[] = []
  const keys = Object.keys(marks)

  // Open automatically only directories on the way to a touched file; a click overrides that.
  const isOpen = (dirKey: string) =>
    dirKey === base.toLowerCase() || (manual[dirKey] ?? keys.some(k => k.startsWith(dirKey + '/')))

  async function walk(dir: string, depth: number) {
    const entries = await $.fs.list(dir)
    entries.sort((a: any, b: any) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === 'dir' ? -1 : 1))
    for (const f of entries) {
      if (rows.length >= TREE_WALK) return
      if (f.kind === 'dir' && SKIP.has(f.name)) continue
      const child = `${dir.replace(/\/$/, '')}/${f.name}`
      const isDir = f.kind === 'dir'
      const opened = isDir && isOpen(child.toLowerCase())
      rows.push({ depth, name: f.name, key: child.toLowerCase(), path: child, isDir, isOpen: opened })
      if (opened) await walk(child, depth + 1)
    }
  }
  try {
    await walk(base, 0)
  } catch {
    return { base, rows: [], marks, start: 0, isError: true }
  }

  // Window starts just above the first marked row.
  const first = Math.max(0, rows.findIndex(r => marks[r.key]))
  const start = Math.min(Math.max(0, first - 3), Math.max(0, rows.length - TREE_ROWS))
  return { base, rows, marks, start, isError: false }
}

// The clickable file tree as one column, for the terminal layout (the desktop draws it in the card).
async function fileTree($: any, e: any) {
  const { Box, Text, Button } = $.ui.resolve(e)
  const { base, rows, marks, start, isError } = await treeData($)
  if (isError) return <Text color="error">Cannot list {base}</Text>

  return (
    <Box flexDirection="column">
      <Button key="root" label={cut(base, 46, true)} plain onPress={() => explorer($, win(base))} />
      {rows.slice(start, start + TREE_ROWS).map(r => {
        const m = marks[r.key]
        const label = `${'  '.repeat(r.depth)}${r.isDir ? (r.isOpen ? '▾ ' : '▸ ') : '  '}${cut(r.name, 40 - 2 * r.depth)}`
        // Folder: fold/unfold here. File: open with its default app.
        const open = r.isDir
          ? () => update($, expanded, x => ({ ...x, [r.key]: !r.isOpen }))
          : () => explorer($, win(r.path))
        const reveal = () => explorer($, r.isDir ? win(r.path) : `/select,${win(r.path)}`)
        return (
          <Box gap={1}>
            {/* A Button takes a plain label only: marks are glyphs, untouched files are dim. */}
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
}

// ---------- drawing helpers (pure) ----------

type Node = { cat: string; n: number; err: number; state: 'active' | 'error' | 'idle' | 'none'; last?: Ev }

function nodesOf(evs: Ev[], cnt: Record<string, Tally>, now: number): Node[] {
  return CATS.map(cat => {
    const mine = evs.filter(x => x.cat === cat)
    const last = mine[mine.length - 1]
    const n = cnt[cat]?.n ?? 0
    const err = cnt[cat]?.err ?? 0
    const running = mine.some(x => x.st === 'run' && now - x.t < STALE_MS)
    const state = running ? 'active' : last?.st === 'err' ? 'error' : n > 0 ? 'idle' : 'none'
    return { cat, n, err, state, last }
  })
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

const CX = 180
const CY = 188
const RING = 124
const R_NODE = 25
const R_HUB = 46

// The card is one drawing: hub map on top, the event list below, so it reads as one piece.
const MAP_H = 376
const LIST_Y = 400
const ROW_H = 17
const WIDTH_PX = 440
// The card ends with a divider, the "Filetree" heading, the path and the tree rows (drawn, not clickable).
const TREE_ROW_H = 15
const TREE_MAX = 24 // rows drawn
const listEnd = (events: number) => MAP_H + (events === 0 ? 40 : 30 + events * ROW_H)
const treeLayout = (events: number, treeRows: number) => {
  const yDiv = listEnd(events) - 6
  const yHead = yDiv + 19
  const yPath = yHead + 16
  const yRow0 = yPath + 16
  const H = treeRows > 0 ? yRow0 + (treeRows - 1) * TREE_ROW_H + 14 : yPath + 12
  return { yDiv, yHead, yPath, yRow0, H }
}

// Galaxy look: one color per area, glowing halos (gradients only, no filters), curved links, stars.
const GOLD = '#f2c15d'
const CAT_COLOR: Record<string, string> = Object.fromEntries(
  ['You', 'Model', 'Memory', 'Files', 'Shell', 'Network', 'Browser', 'Agents', 'Skills', 'Hooks'].map(c => [c, GOLD]),
)
const ERR = '#ef4444'
const f1 = (v: number) => v.toFixed(1)

// Fixed pseudo-random stars (the same on every redraw, so nothing jumps); some twinkle.
function starfield(): string {
  let s = ''
  let r = 7
  const next = () => (r = (r * 1103515245 + 12345) % 2147483648)
  for (let i = 0; i < 64; i++) {
    const x = (next() % 3560) / 10 + 2
    const y = (next() % ((MAP_H - 6) * 10)) / 10 + 3
    const size = 0.4 + (next() % 10) / 11
    const op = 0.25 + (next() % 7) / 12
    s +=
      `<circle cx="${f1(x)}" cy="${f1(y)}" r="${f1(size)}" fill="#fff4d6" opacity="${op.toFixed(2)}">` +
      (i % 5 === 0
        ? `<animate attributeName="opacity" values="${op.toFixed(2)};${(op * 0.15).toFixed(2)};${op.toFixed(2)}" dur="${2 + (i % 4)}s" repeatCount="indefinite"/>`
        : '') +
      `</circle>`
  }
  return s
}

const nodePos = (k: number) => {
  const a = ((-90 + 36 * k) * Math.PI) / 180
  return [CX + RING * Math.cos(a), CY + RING * Math.sin(a)] as const
}

// Cause-and-effect arcs between satellite nodes: quadratic curves bowed toward the hub, source color,
// newest brightest, a running relation gets a travelling dot (solid lines only, no dashes).
function relationArcs(all: Ev[], now: number): string {
  const picked: Ev[] = []
  for (let k = all.length - 1; k >= 0 && picked.length < REL_MAX; k--) if (edgesOf(all[k]).length) picked.push(all[k])
  const seen = new Set<string>()
  let s = ''
  picked.forEach((x, rank) => {
    const live = x.st === 'run' && now - x.t < STALE_MS
    const fade = picked.length > 1 ? rank / (picked.length - 1) : 0
    for (const [from, to] of edgesOf(x)) {
      const i = CATS.indexOf(from as (typeof CATS)[number])
      const j = CATS.indexOf(to as (typeof CATS)[number])
      const key = `${from}-${to}`
      if (i < 0 || j < 0 || i === j || seen.has(key)) continue
      seen.add(key)
      // The arc runs along an inner orbit (inside the ring of nodes, outside the hub), the SHORTER way
      // round from the source to the target: it leaves the source node inward, follows the orbit, and
      // enters the target node from inside. It never cuts across the hub or over other nodes.
      const aS = ((-90 + 36 * i) * Math.PI) / 180
      const aT = ((-90 + 36 * j) * Math.PI) / 180
      const turn = ((((aT - aS) % (2 * Math.PI)) + 3 * Math.PI) % (2 * Math.PI)) - Math.PI // -pi..pi
      // One smooth curve from node to node, bowed inward: its middle sits on an inner orbit (three lanes,
      // so arcs side by side stay apart), the control point on the shorter way round. It stays between
      // the ring of nodes and the sun, so it never cuts across the sun or over other nodes.
      const lane = seen.size % 3
      const edgeR = RING - R_NODE - 2
      const orbit = RING - R_NODE - 22 - lane * 5
      const at = (a: number, r: number) => `${f1(CX + r * Math.cos(a))} ${f1(CY + r * Math.sin(a))}`
      const ctrlR = Math.max(40, 2 * orbit - edgeR * Math.cos(Math.abs(turn) / 2))
      const d = `M${at(aS, edgeR)} Q${at(aS + turn / 2, ctrlR)} ${at(aT, edgeR)}`
      const col = CAT_COLOR[from] ?? '#cbd2e8'
      const op = live ? 0.95 : 0.75 - 0.6 * fade
      s +=
        `<path data-rel="${key}" d="${d}" fill="none" stroke="${col}" stroke-opacity="${op.toFixed(2)}" stroke-width="${live ? 1.4 : 1}" stroke-linecap="round" stroke-linejoin="round"/>` +
        (live ? `<circle r="2.2" fill="#fff"><animateMotion dur="1.3s" repeatCount="indefinite" path="${d}"/></circle>` : '')
    }
  })
  return s
}

function buildSvg(
  nodes: Node[],
  modelName: string,
  ctx: number | null,
  anyActive: boolean,
  rows: Ev[],
  now: number,
  tree: TreeData,
  all: Ev[] = [],
) {
  const shownTree = tree.rows.slice(tree.start, tree.start + TREE_MAX)
  const { yDiv, yHead, yPath, yRow0, H } = treeLayout(rows.length, shownTree.length)
  const stop = (o: number, c: string, a: number) => `<stop offset="${o}" stop-color="${c}" stop-opacity="${a}"/>`

  let defs =
    `<linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">${stop(0, '#080d24', 1)}${stop(1, '#1a1033', 1)}</linearGradient>` +
    `<radialGradient id="neb1" cx="0.2" cy="0.16" r="0.6">${stop(0, '#7c3aed', 0.34)}${stop(1, '#7c3aed', 0)}</radialGradient>` +
    `<radialGradient id="neb2" cx="0.88" cy="0.5" r="0.5">${stop(0, '#0ea5a4', 0.24)}${stop(1, '#0ea5a4', 0)}</radialGradient>` +
    `<radialGradient id="neb3" cx="0.1" cy="0.62" r="0.45">${stop(0, '#db2777', 0.14)}${stop(1, '#db2777', 0)}</radialGradient>` +
    `<radialGradient id="hubfill" cx="0.5" cy="0.38" r="0.75">${stop(0, '#262a33', 1)}${stop(1, '#0f1218', 1)}</radialGradient>` +
    `<radialGradient id="hubhalo">${stop(0.45, '#f2c15d', anyActive ? 0.34 : 0.14)}${stop(1, '#f2c15d', 0)}</radialGradient>` +
    `<linearGradient id="hubring" x1="0" y1="0" x2="1" y2="1">${stop(0, '#ffe08a', 1)}${stop(1, '#d9a441', 1)}</linearGradient>` +
    `<radialGradient id="h-err">${stop(0.35, ERR, 0.5)}${stop(1, ERR, 0)}</radialGradient>`
  for (const [cat, c] of Object.entries(CAT_COLOR)) {
    defs += `<radialGradient id="h-${cat}">${stop(0.35, c, 0.5)}${stop(1, c, 0)}</radialGradient>`
  }

  // event list, in the same card
  let list = `<line x1="14" y1="${MAP_H + 2}" x2="346" y2="${MAP_H + 2}" stroke="#c9b27a" stroke-opacity="0.2"/>`
  if (rows.length === 0) list += `<text x="14" y="${LIST_Y}" font-size="10" fill="#7a7258">Noch keine Ereignisse.</text>`
  rows.forEach((x, k) => {
    const y = LIST_Y + k * ROW_H
    const [dot, color] = marker(x, now)
    const live = x.st === 'run' && now - x.t < STALE_MS
    const cc = x.st === 'err' ? ERR : (CAT_COLOR[x.cat] ?? '#cbd2e8')
    list +=
      `<g><title>${esc(`${x.cat}: ${x.label}`)}</title>` +
      `<text x="14" y="${y}" font-size="10" fill="${color ?? '#8a8167'}">${dot}</text>` +
      `<text x="28" y="${y}" font-size="10" font-weight="${live ? 700 : 600}" fill="${cc}">${x.cat}</text>` +
      `<text x="78" y="${y}" font-size="9.5" fill="#cfc7b0">${esc(x.label)}</text>` +
      (x.d !== undefined ? `<text x="346" y="${y}" text-anchor="end" font-size="9" fill="#8a8167">${fmtDur(x.d)}</text>` : '') +
      `</g>`
  })

  // links (curved) and nodes
  let links = ''
  let spokes = ''
  nodes.forEach((nd, k) => {
    const a = ((-90 + 36 * k) * Math.PI) / 180
    const ux = Math.cos(a)
    const uy = Math.sin(a)
    const x = CX + RING * ux
    const y = CY + RING * uy
    const base = CAT_COLOR[nd.cat] ?? '#cbd2e8'
    const col = nd.state === 'error' ? ERR : base
    const x1 = CX + R_HUB * ux
    const y1 = CY + R_HUB * uy
    const x2 = x - R_NODE * ux
    const y2 = y - R_NODE * uy
    // the usual hub links are straight
    const d = `M${f1(x1)} ${f1(y1)} L${f1(x2)} ${f1(y2)}`
    if (nd.state === 'active') {
      links +=
        `<path d="${d}" fill="none" stroke="${col}" stroke-opacity="0.2" stroke-width="6" stroke-linecap="round"/>` +
        // solid line; a light dot travels along it instead of dashes
        `<path d="${d}" fill="none" stroke="${col}" stroke-width="1.8" stroke-linecap="round"/>` +
        `<circle r="2.6" fill="#fff"><animateMotion dur="1.1s" repeatCount="indefinite" path="${d}"/></circle>`
    } else if (nd.state === 'error') {
      links += `<path d="${d}" fill="none" stroke="${ERR}" stroke-opacity="0.85" stroke-width="1.6" stroke-linecap="round"/>`
    } else if (nd.state === 'idle') {
      links += `<path d="${d}" fill="none" stroke="${col}" stroke-opacity="0.38" stroke-width="1.1"/>`
    } else {
      links += `<path d="${d}" fill="none" stroke="#c9b27a" stroke-opacity="0.12" stroke-width="1"/>`
    }

    const tip =
      `${nd.cat}: ${nd.n} Ereignisse` + (nd.err ? `, ${nd.err} Fehler` : '') + (nd.last ? `, zuletzt: ${nd.last.label}` : '')
    const below = y > CY
    const ly = below ? y + R_NODE + 14 : y - R_NODE - 6
    const dim = nd.state === 'none'
    const halo =
      nd.state === 'active' || nd.state === 'error'
        ? `<circle cx="${f1(x)}" cy="${f1(y)}" r="44" fill="url(#${nd.state === 'error' ? 'h-err' : `h-${nd.cat}`})"/>`
        : nd.state === 'idle'
          ? `<circle cx="${f1(x)}" cy="${f1(y)}" r="37" fill="url(#h-${nd.cat})" opacity="0.45"/>`
          : ''
    const pulse =
      nd.state === 'active'
        ? `<circle cx="${f1(x)}" cy="${f1(y)}" r="27" fill="none" stroke="${col}" stroke-width="1.6"><animate attributeName="r" values="27;37;27" dur="1.4s" repeatCount="indefinite"/><animate attributeName="opacity" values="0.9;0;0.9" dur="1.4s" repeatCount="indefinite"/></circle>`
        : ''
    const badge =
      nd.err > 0
        ? `<circle cx="${f1(x + 18)}" cy="${f1(y - 18)}" r="9" fill="${ERR}"/><text x="${f1(x + 18)}" y="${f1(y - 14)}" text-anchor="middle" font-size="10.5" font-weight="700" fill="#fff">${nd.err > 99 ? '99+' : nd.err}</text>`
        : ''
    spokes +=
      `<g><title>${esc(tip)}</title>${halo}${pulse}` +
      `<circle cx="${f1(x)}" cy="${f1(y)}" r="${R_NODE}" fill="#12151b" stroke="${dim ? '#c9b27a' : col}" stroke-opacity="${dim ? 0.28 : 1}" stroke-width="${nd.state === 'active' ? 2.4 : 1.5}"/>` +
      `<text x="${f1(x)}" y="${f1(y + 6)}" text-anchor="middle" font-size="${nd.cat === 'Shell' ? 15 : 19}" font-weight="${nd.cat === 'Shell' ? 700 : 400}" fill="${dim ? '#c9b27a' : col}" opacity="${dim ? 0.4 : 1}">${esc(GLYPH[nd.cat] ?? '?')}</text>` +
      `<text x="${f1(x)}" y="${f1(ly)}" text-anchor="middle" font-size="11" fill="${dim ? '#6e664f' : '#ece6d6'}">${nd.cat}${nd.n ? ` · ${nd.n}` : ''}</text>` +
      `${badge}</g>`
  })

  // file tree, drawn in the same card (not clickable); the full path shows as a tooltip
  let treeSvg =
    `<line x1="14" y1="${yDiv}" x2="346" y2="${yDiv}" stroke="#c9b27a" stroke-opacity="0.3"/>` +
    `<text x="14" y="${yHead}" font-size="11" font-weight="700" letter-spacing="0.6" fill="#fbbf24">Filetree</text>` +
    `<text x="14" y="${yPath}" font-size="10" fill="${tree.isError ? ERR : '#efe9d8'}"><title>${esc(tree.base)}</title>${esc(tree.isError ? `Cannot list ${cut(tree.base, 40, true)}` : cut(tree.base, 56, true))}</text>`
  shownTree.forEach((r, k) => {
    const y = yRow0 + k * TREE_ROW_H
    const m = tree.marks[r.key]
    const wrote = m?.kind === 'write'
    const x0 = 14 + r.depth * 10 + (r.isDir ? 0 : 9)
    const fill = m ? '#fff6dc' : r.isDir ? '#e6dfca' : '#8a8167'
    const glyph = r.isDir ? (r.isOpen ? '▾ ' : '▸ ') : ''
    treeSvg +=
      `<g><title>${esc(r.path)}</title>` +
      `<text x="${x0}" y="${y}" font-size="10" font-weight="400" fill="${fill}">${glyph}${esc(cut(r.name, 52 - 2 * r.depth))}` +
      (m ? ` <tspan fill="${wrote ? '#ffd166' : '#b89a5a'}">${wrote ? '✎' : '◉'}</tspan>` : '') +
      `</text></g>`
  })

  const ctxText =
    ctx === null ? '' : `<text x="${CX}" y="${CY - 17}" text-anchor="middle" font-size="10.5" fill="#c9bf9f">ctx ${Math.round(ctx)}%</text>`
  const mdl = modelName ? esc(shortModel(modelName)) : ''
  const hubPulse = anyActive
    ? `<circle cx="${CX}" cy="${CY}" r="${R_HUB}" fill="none" stroke="#ffc861" stroke-width="1.5"><animate attributeName="r" values="${R_HUB};${R_HUB + 9};${R_HUB}" dur="2s" repeatCount="indefinite"/><animate attributeName="opacity" values="0.8;0;0.8" dur="2s" repeatCount="indefinite"/></circle>`
    : ''

  // Three drawings stacked without a gap: when an action only changes the event list or the tree,
  // the map's markup stays identical and is not redrawn (no flicker). Each shows its own slice.
  const yCut = yDiv - 4
  const wrap = (y: number, h: number, inner: string) =>
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 ${y} 360 ${h}" width="${WIDTH_PX}" height="${Math.round((h * WIDTH_PX) / 360)}" font-family="Bahnschrift, 'Segoe UI', sans-serif" style="font-stretch:75%">${inner}</svg>`
  const mapInner =
    `<defs>${defs}</defs>` +
    starfield() +
    `<circle cx="${CX}" cy="${CY}" r="${RING}" fill="none" stroke="#c9b27a" stroke-opacity="0.12"/>` +
    `<circle cx="${CX}" cy="${CY}" r="80" fill="none" stroke="#c9b27a" stroke-opacity="0.09"/>` +
    relationArcs(all, now) +
    links +
    spokes +
    `<g><title>${esc(`Claude: ${modelName || 'Modell unbekannt'}${ctx === null ? '' : `, Kontext ${Math.round(ctx)}%`}`)}</title>` +
    `<circle cx="${CX}" cy="${CY}" r="66" fill="url(#hubhalo)"/>` +
    hubPulse +
    `<circle cx="${CX}" cy="${CY}" r="${R_HUB}" fill="url(#hubfill)" stroke="url(#hubring)" stroke-width="2.6"/>` +
    ctxText +
    `<text x="${CX}" y="${CY + 6}" text-anchor="middle" font-size="16" font-weight="700" letter-spacing="0.5" fill="#fff7e6">CLAUDE</text>` +
    `<text x="${CX}" y="${CY + 23}" text-anchor="middle" font-size="10" fill="#d6c9a0">${mdl}</text></g>`
  return {
    map: wrap(0, MAP_H, mapInner),
    list: wrap(MAP_H, yCut - MAP_H, list),
    tree: wrap(yCut, H - yCut, treeSvg),
    heights: [MAP_H, yCut - MAP_H, H - yCut] as const,
  }
}

function fmtDur(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
  return `${Math.floor(ms / 60_000)}m${Math.round((ms % 60_000) / 1000)}s`
}

function marker(x: Ev, now: number): [string, string | undefined] {
  if (x.st === 'run') return now - x.t < STALE_MS ? ['●', '#ffd166'] : ['…', undefined]
  if (x.st === 'err') return ['✕', '#e5484d']
  if (x.st === 'model') return ['◆', '#f5a524']
  return ['✓', undefined]
}

// ---------- demo: every effect at once, for looking at the design ----------

const DEMO_ROOT = 'C:/Users/thoma/.claude/my-mods/flow-map'

// Fills the board with made-up events (all areas, errors, running nodes, every kind of arc) and
// marks a few files in the tree. /maptree-demo again clears it.
async function demoOn($: any) {
  const now: number = await $.clock.now()
  const ev = (id: number, ago: number, e: Omit<Ev, 'id' | 't'>): Ev => ({ id: `demo-${id}`, t: now - ago * 1000, ...e })
  const events: Ev[] = [
    ev(1, 60, { cat: 'You', label: 'zeig mir alle Effekte auf einmal', st: 'ok' }),
    ev(2, 60, { cat: 'Model', label: 'sonnet-5-5 · Turn', st: 'run' }),
    ev(3, 50, { cat: 'Skills', label: 'plugin-authoring', st: 'ok', d: 120 }),
    ev(4, 48, { cat: 'Files', label: 'Read register.tsx', st: 'ok', d: 140, via: 'Skills' }),
    ev(5, 44, { cat: 'Memory', label: 'echo note > /memory/note.md', st: 'ok', d: 400, also: ['Memory'] }),
    ev(6, 40, { cat: 'Agents', label: '↳ prüft die Dateien', st: 'run' }),
    ev(7, 38, { cat: 'Files', label: '↳ Edit register.tsx', st: 'ok', d: 480, via: 'Agents' }),
    ev(8, 36, { cat: 'Shell', label: '↳ ls -la', st: 'ok', d: 90, via: 'Agents' }),
    ev(9, 34, { cat: 'Memory', label: '↳ speichert eine Notiz', st: 'ok', d: 210, via: 'Agents' }),
    ev(10, 30, { cat: 'Network', label: 'docs.example.com', st: 'ok', d: 600 }),
    ev(11, 25, { cat: 'Browser', label: 'computer', st: 'err', d: 54 }),
    ev(12, 20, { cat: 'Hooks', label: 'Write blockiert (Regel)', st: 'err', d: 20 }),
    ev(13, 15, { cat: 'Shell', label: 'echo x > a.txt && curl https://api', st: 'ok', d: 1200, also: ['Files', 'Network'] }),
    ev(14, 8, { cat: 'Files', label: 'Edit register.test.tsx', st: 'ok', d: 462 }),
    ev(15, 3, { cat: 'Shell', label: 'npm test > out.log', st: 'run', also: ['Files'] }),
  ]
  const counts: Record<string, Tally> = {
    You: { n: 2, err: 0 },
    Model: { n: 3, err: 0 },
    Memory: { n: 4, err: 0 },
    Files: { n: 38, err: 1 },
    Shell: { n: 23, err: 0 },
    Network: { n: 6, err: 0 },
    Browser: { n: 3, err: 1 },
    Agents: { n: 5, err: 0 },
    Skills: { n: 2, err: 0 },
    Hooks: { n: 2, err: 2 },
  }
  const k = (p: string) => `${DEMO_ROOT}/${p}`.toLowerCase()
  await update($, board, () => ({ events, counts }))
  await update($, model, () => 'claude-sonnet-5-5')
  await update($, context, () => 39)
  await update($, root, () => DEMO_ROOT)
  await update($, touched, () => ({
    [k('hooks/register.tsx')]: { kind: 'write', isLive: false },
    [k('hooks/register.test.tsx')]: { kind: 'write', isLive: false },
    [k('types/index.d.ts')]: { kind: 'read', isLive: false },
    [k('.claude-plugin/plugin.json')]: { kind: 'read', isLive: false },
  }))
}

async function demoOff($: any) {
  await update($, board, () => ({ events: [], counts: {} }))
  await update($, touched, () => ({}))
  await update($, root, () => '')
}

// ---------- the mod ----------

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'maptree', description: 'Show Maptree: the live map of what Claude is doing plus the file tree' })
    await $.command.register({ name: 'maptree-demo', description: 'Maptree demo: show every effect at once (run again to clear)' })
    try {
      const percent = (await $.session.usage()).context.percent
      if (percent !== undefined) await update($, context, () => percent)
    } catch {
      // no reading yet
    }
    return next(e)
  })

  // The surface attaches after session.start; opening there would raise "no-surface".
  on('session.attach', async ($, e, next) => {
    $.ui.open({ id: PANE, title: TITLE }).catch(() => {})
    return next(e)
  })

  on('command.run', { command: 'maptree-demo' }, async $ => {
    const b = await read($, board)
    await $.ui.open({ id: PANE, title: TITLE }).catch(() => {})
    if (b.events.some(x => x.id.startsWith('demo-'))) {
      await demoOff($)
      return { text: 'Demo aus, Karte geleert.' }
    }
    await demoOn($)
    return { text: 'Demo an. Mit /maptree-demo schaltest du sie wieder aus.' }
  })

  on('command.run', { command: 'maptree' }, async $ => {
    await $.ui.open({ id: PANE, title: TITLE })
    return { text: 'Karte geöffnet.' }
  })

  on('session.measure', async ($, e, next) => {
    try {
      if (e.changed.includes('context') && e.context.percent !== undefined) {
        const percent = e.context.percent
        await update($, context, () => percent)
      }
    } catch {
      // ignore
    }
    return next(e)
  })

  // One hook: the map event and the file-tree mark share a single pass over the call.
  on('tool.call', async ($, e, next) => {
    const key = await mark($, e.tool, e as unknown as Record<string, unknown>)
    try {
      return await recordCall($, e, next)
    } finally {
      await unlive($, key)
    }
  })

  on('prompt.submit', async ($, e, next) => {
    skillDriven = false
    if (!e.isMeta) await begin($, undefined, 'You', e.text.replace(/\s+/g, ' ').trim().slice(0, LABEL_LEN), 'ok')
    return next(e)
  })

  on('turn.start', async ($, e, next) => {
    if (e.agentId !== undefined) {
      await begin($, e.turnId, 'Agents', `↳ ${e.text.replace(/\s+/g, ' ').trim().slice(0, LABEL_LEN - 2) || 'Subagent'}`, 'run')
    } else {
      await startModel($, e.turnId)
    }
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    if (e.agentId === undefined) skillDriven = false
    const out = await next(e)
    const bad = e.reason === 'error' || e.reason === 'refusal'
    await finish($, e.turnId, bad ? 'err' : 'ok', e.agentId !== undefined ? 'Agents' : 'Model')
    return out
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const ui: any = $.ui.resolve(e)
    const { Box, Text, Button, Svg } = ui
    const { events: evs, counts: cnt } = await read($, board)
    const flt = await read($, filter)
    const mdl = await read($, model)
    const ctx = await read($, context)
    const now = await $.clock.now()
    const nodes = nodesOf(evs, cnt, now)
    const total = nodes.reduce((s, x) => s + x.n, 0)
    const anyActive = nodes.some(x => x.state === 'active')
    const shown = evs.filter(x => !flt || x.cat === flt).slice(-MAX_ROWS).reverse()

    // Desktop: one card, one drawing: map, events and file tree (the tree is not clickable here).
    if (e.surface === 'desktop' && Svg) {
      const td = await treeData($)
      const parts = buildSvg(nodes, mdl, ctx, anyActive, shown, now, td, evs)
      const px = (h: number) => Math.round((h * WIDTH_PX) / 360)
      // Three stacked drawings: the map is only redrawn when the map itself changes.
      return (
        <Box flexDirection="column">
          <Svg
            key="map"
            source={parts.map}
            alt={`Maptree: ${nodes.map(x => `${x.cat} ${x.n}`).join(', ')}`}
            width={WIDTH_PX}
            height={px(parts.heights[0])}
          />
          <Svg key="events" source={parts.list} alt="Ereignisse" width={WIDTH_PX} height={px(parts.heights[1])} />
          <Svg key="tree" source={parts.tree} alt={`Filetree ${td.base}`} width={WIDTH_PX} height={px(parts.heights[2])} />
        </Box>
      )
    }
    const tree = await fileTree($, e)
    const map = (
      <Text dimColor>{nodes.filter(x => x.n > 0).map(x => `${x.cat} ${x.n}${x.state === 'active' ? '*' : ''}`).join(' · ') || 'Noch nichts.'}</Text>
    )

    return (
      <Box flexDirection="column" gap={1}>
        {map}
        <Box flexWrap="wrap" gap={1}>
          <Button key="f-all" label={`${flt === '' ? '◉' : '○'} Alle ${total}`} plain onPress={() => update($, filter, () => '')} />
          {nodes.map(nd => (
            <Button
              key={`f-${nd.cat}`}
              label={`${flt === nd.cat ? '◉' : '○'} ${nd.cat} ${nd.n}`}
              plain
              dimColor={nd.n === 0}
              onPress={() => update($, filter, f => (f === nd.cat ? '' : nd.cat))}
            />
          ))}
          <Button
            key="clear"
            label="Leeren"
            plain
            onPress={async () => {
              await update($, board, () => ({ events: [], counts: {} }))
            }}
          />
        </Box>
        <Box flexDirection="column">
          {shown.length === 0 && <Text dimColor>Noch keine Ereignisse.</Text>}
          {shown.map(x => {
            const [dot, color] = marker(x, now)
            const live = x.st === 'run' && now - x.t < STALE_MS
            return (
              <Box gap={1}>
                <Text color={color} dimColor={!color}>
                  {dot}
                </Text>
                <Text bold={live}>{x.cat.padEnd(7)}</Text>
                <Text dimColor>{x.label}</Text>
                {x.d !== undefined && <Text dimColor>{fmtDur(x.d)}</Text>}
              </Box>
            )
          })}
        </Box>
        {tree}
      </Box>
    )
  })
}

// The map's own bookkeeping for one tool call; unchanged pass-through semantics.
async function recordCall($: any, e: any, next: (e: any) => Promise<unknown>) {
  {
    const i = e as unknown as Record<string, unknown>
    let cat: string | undefined
    let label = ''
    try {
      cat = classify(e.tool, i)
      if (cat) label = (i.agentId ? '↳ ' : '') + labelOf(e.tool, i)
    } catch {
      cat = undefined
    }
    if (!cat) return next(e)

    // Relations to other areas ride along in the same single write; never worth a failed call.
    let rel: Rel | undefined
    try {
      rel = relOf(e.tool, i, cat)
      if (e.tool === 'Skill' && !i.agentId) skillDriven = true
    } catch {
      rel = undefined
    }

    const id = e.tool_use_id
    const quick = QUICK_TOOLS.has(e.tool)
    const t0 = await $.clock.now()
    if (!quick) await begin($, id, cat, label, 'run', rel)
    let ran
    try {
      ran = await next(e)
    } catch (err) {
      if (quick) await done($, id, 'err', cat, label, t0, undefined, rel)
      else await finish($, id, 'err', cat)
      throw err
    }
    const r = ran as { deny?: string; isError?: boolean }
    const st: Ev['st'] = r.deny !== undefined || r.isError ? 'err' : 'ok'
    const recat = r.deny !== undefined ? 'Hooks' : undefined
    if (quick) await done($, id, st, cat, label, t0, recat, rel)
    else await finish($, id, st, cat, recat)
    return ran
  }
}
