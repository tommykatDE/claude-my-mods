import { expect, test } from 'claude-code/testing'

const PANE = {
  plugin: 'flow-map',
  component: 'Pane',
  requestId: 'flow-map',
  props: {
    title: 'Maptree',
    isFocused: false,
    bodyColumns: 40,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 20 },
    view: {},
  },
} as const

const ent = (name: string, kind: 'dir' | 'file') => ({ name, kind, size: 1, mtimeMs: 1, isLink: false })

// cwd /proj with src/c.txt, a.txt, b.txt
function tree(on: any) {
  on('session.cwd', () => ({ value: '/proj' }))
  on('fs.stat', () => ({ value: { kind: 'file' } }))
  on('fs.list', (_: unknown, e: { path: string }) => {
    // the engine resolves paths against the platform ("C:\proj"); compare drive-less, "/" separated
    const p = e.path.replace(/\\/g, '/').replace(/^[a-z]:/i, '')
    const list = p === '/proj' ? [ent('src', 'dir'), ent('a.txt', 'file'), ent('b.txt', 'file')] : p === '/proj/src' ? [ent('c.txt', 'file')] : []
    return { value: list }
  })
}

test('desktop draws one drawing plus the tree, the terminal text, filter buttons and tree', async ($, on) => {
  let t = 1_000_000
  on('clock.now', () => ({ value: (t += 5) }))
  on('session.usage', () => ({ value: { context: {}, rateLimits: [] } }))
  on('command.register', () => ({ value: { command: 'maptree' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('tool.call', (_, e) => (e.tool === 'Write' ? { deny: 'no' } : { result: {} }))
  tree(on)

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.tool.call({ tool: 'Bash', command: 'echo hi' })
  await $.tool.call({ tool: 'Read', file_path: '/a/b/register.tsx' })
  await $.tool.call({ tool: 'Write', file_path: '/a/b/x.txt', content: '' })

  // desktop: map and event list are in the one Svg, the file tree is drawn beside it
  const desktop = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const svgs = await desktop.findAll({ type: 'Svg' })
  expect(svgs.length).toBe(3) // map, events, tree: stacked, so a change redraws only its own part
  const source = svgs.map((s: any) => s.props.source as string).join('\n')
  expect(source).toMatch(/^<svg[\s\S]*<\/svg>$/)
  expect(source).toContain('Hooks: 1 Ereignisse, 1 Fehler')
  expect(source).toContain('echo hi')
  expect(source).toContain('Read register.tsx')
  expect(source).toContain('Filetree')
  expect(await desktop.find({ type: 'Button' })).toBeUndefined()
  await desktop.unmount()

  const terminal = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await terminal.find({ type: 'Text', text: /echo hi/ }))?.text).toBe('echo hi')
  expect((await terminal.find({ type: 'Button', key: 'f-Hooks' }))?.text).toBe('○ Hooks 1')
  expect(await terminal.find({ type: 'Button', key: 'root' })).toBeDefined()
  await terminal.press({ key: 'f-Shell' })
  expect((await terminal.find({ type: 'Button', key: 'f-Shell' }))?.text).toBe('◉ Shell 1')
  await terminal.press({ key: 'clear' })
  expect((await terminal.find({ type: 'Text', text: /Noch keine/ }))?.text).toBe('Noch keine Ereignisse.')
  await terminal.unmount()
})

test('relation arcs: Shell->Files/Memory/Network, Agents->area, Skills->area', async ($, on) => {
  let t = 1_000_000
  on('clock.now', () => ({ value: (t += 5) }))
  on('tool.call', () => ({ result: {} }))
  on('prompt.submit', (_: unknown, e: { text: string }) => ({ text: e.text }))
  tree(on)

  const map = async () => {
    const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
    const src = ((await ui.findAll({ type: 'Svg' })) as any[])[0].props.source as string
    await ui.unmount()
    return src
  }
  expect(await map()).not.toContain('data-rel=')

  await $.tool.call({ tool: 'Bash', command: 'echo hi > /a/x.txt' })
  await $.tool.call({ tool: 'Bash', command: 'cat /home/u/.claude/projects/p/memory/MEMORY.md' })
  await $.tool.call({ tool: 'Bash', command: 'curl -s https://example.com 2>&1 | head' })
  await $.tool.call({ tool: 'Bash', command: 'ls -la 2>&1 > /dev/null' })
  await $.tool.call({ tool: 'Bash', command: 'git status', agentId: 'sub1' })
  await $.tool.call({ tool: 'Skill', skill: 'x' })
  await $.tool.call({ tool: 'Read', file_path: '/a/b/c.txt' })
  let src = await map()
  expect(src).toContain('data-rel="Shell-Files"')
  expect(src).toContain('data-rel="Shell-Memory"')
  expect(src).toContain('data-rel="Shell-Network"')
  expect(src).toContain('data-rel="Agents-Shell"')
  expect(src).toContain('data-rel="Skills-Files"')
  expect(src).not.toContain('stroke-dasharray')
  expect(src.length).toBeLessThan(60_000)
  // plain `ls` with a /dev/null redirect and the Skill call itself draw no extra relation
  expect((src.match(/data-rel=/g) ?? []).length).toBe(5)

  // a new prompt ends the skill-driven span
  await $.prompt.submit({ text: 'next' })
  await $.tool.call({ tool: 'Glob', pattern: '*.md', path: '/a' })
  src = await map()
  expect((src.match(/data-rel="Skills-Files"/g) ?? []).length).toBe(1)
})

test('file tree: marks, fold and Explorer', async ($, on) => {
  on('clock.now', () => ({ value: 1_000_000 }))
  on('tool.call', () => ({ result: {} }))
  tree(on)
  const runs: string[][] = []
  on('process.run', (_: unknown, e: { argv: string[] }) => {
    runs.push([...e.argv])
    return { value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })

  await $.tool.call({ tool: 'Read', file_path: '/proj/a.txt' })
  await $.tool.call({ tool: 'Write', file_path: '/proj/b.txt', content: '' })

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ type: 'Button', key: 'root' }))?.text).toBe('/proj')
  expect((await ui.find({ type: 'Button', key: '/proj/a.txt' }))?.text).toBe('  a.txt ◉')
  expect((await ui.find({ type: 'Button', key: '/proj/b.txt' }))?.text).toBe('  b.txt ✎')
  expect((await ui.find({ type: 'Button', key: '/proj/src' }))?.text).toBe('▸ src')

  await ui.press({ key: '/proj/src' })
  expect((await ui.find({ type: 'Button', key: '/proj/src' }))?.text).toBe('▾ src')
  expect((await ui.find({ type: 'Button', key: '/proj/src/c.txt' }))?.text).toBe('    c.txt')
  await ui.press({ key: '/proj/src' })
  expect((await ui.find({ type: 'Button', key: '/proj/src' }))?.text).toBe('▸ src')

  await ui.press({ key: 'root' })
  expect(runs[0]?.[0]).toBe('cmd.exe')
  await ui.press({ key: '/proj/a.txt#dir' })
  expect(runs[1]).toEqual(['explorer.exe', '/select,\\proj\\a.txt'])
  await ui.unmount()
})

test('a value an earlier version stored is declined', async ($, on) => {
  on('clock.now', () => ({ value: 1_000_000 }))
  on('state.get', () => ({ value: { value: [{ x: 1 }], version: 1 } }))
  tree(on)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await ui.findAll({ type: 'Svg' })).map((s: any) => s.props.source).join('')).toContain('Noch keine Ereignisse.')
  await ui.unmount()
})

test('demo command fills every effect at once and clears again', async ($, on) => {
  on('clock.now', () => ({ value: 1_000_000 }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.cwd', () => ({ value: '/proj' }))
  on('fs.list', () => ({ value: [] }))

  const out = await $.command.run({ command: 'maptree-demo' })
  expect(out.text).toContain('Demo an')

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const source = (await ui.findAll({ type: 'Svg' })).map((s: any) => s.props.source as string).join('\n')
  for (const rel of ['Skills-Files', 'Shell-Memory', 'Agents-Files', 'Agents-Shell', 'Agents-Memory', 'Shell-Files', 'Shell-Network']) {
    expect(source).toContain(`data-rel="${rel}"`)
  }
  expect(source).not.toContain('stroke-dasharray')
  expect(source).toContain('Hooks · 2')
  await ui.unmount()

  const off = await $.command.run({ command: 'maptree-demo' })
  expect(off.text).toContain('Demo aus')
})
