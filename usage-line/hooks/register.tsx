import { atom, read, update } from 'claude-code'
import type { Register } from 'claude-code'

import type { Limit } from '../types'

const NAMES: Record<string, string> = { five_hour: '5 Std.', seven_day: 'Woche' }
const DAYS = ['So', 'Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa']
const BAR = 10 // cells
// A finished turn that took at least this long plays the chime (shorter ones stay quiet).
const CHIME_AFTER_MS = 30_000
const CHIME_SCRIPT = "(New-Object System.Media.SoundPlayer 'C:\\Windows\\Media\\chimes.wav').PlaySync()"
const TRACK = 'promptBorder' // theme color, fine in light and dark
// Speed is only taken from responses long enough to measure (same limits session-band used).
const MIN_TOKENS = 20
const MIN_SECONDS = 0.5
const MAX_SPEED = 1000

const limits = atom({ plugin: 'usage-line', key: 'limits' } as const, [] as Limit[], {
  shape: 'limits-1',
})
const speed = atom({ plugin: 'usage-line', key: 'speed' } as const, null as number | null, {
  shape: 'speed-1',
})

const context = atom({ plugin: 'usage-line', key: 'context' } as const, null as number | null, {
  shape: 'context-1',
})

// The desktop app has no clip player for mods, so Windows plays the file itself.
async function chime($: any) {
  try {
    await $.process.run(['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', CHIME_SCRIPT], {
      timeoutMs: 15_000,
    })
  } catch {
    // no sound is no reason to fail a turn
  }
}

const pad = (n: number) => String(n).padStart(2, '0')

// green (0%) -> amber (60%) -> red (100%), blended so the color drifts as the limit fills.
const STOPS: [number, [number, number, number]][] = [
  [0, [63, 185, 80]],
  [60, [227, 160, 8]],
  [100, [229, 72, 77]],
]
function colorFor(percent: number): string {
  const p = Math.max(0, Math.min(100, percent))
  const i = Math.max(1, STOPS.findIndex(([at]) => p <= at))
  const [a, ca] = STOPS[i - 1]!
  const [b, cb] = STOPS[i]!
  const t = (p - a) / (b - a)
  const hex = ca.map((v, k) => Math.round(v + (cb[k]! - v) * t).toString(16).padStart(2, '0'))
  return `#${hex.join('')}`
}

// "18:40", or "Sa 15:00" for the weekly window.
function resetText(iso: string | undefined, withDay: boolean): string {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  return `↻ ${withDay ? `${DAYS[d.getDay()]} ` : ''}${pad(d.getHours())}:${pad(d.getMinutes())}`
}

const plain = (l: { kind: string; percentUsed: number; resetsAt?: string }): Limit => ({
  kind: l.kind,
  percentUsed: l.percentUsed,
  ...(l.resetsAt ? { resetsAt: l.resetsAt } : {}),
})

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    let list: Limit[] = []
    try {
      list = (await $.session.usage()).rateLimits.map(plain)
    } catch {
      // no reading yet
    }
    // A fresh session has no reading until its first response: show the last saved one,
    // marked stale ("~"), so the band is there from the start.
    if (list.length === 0 && (await read($, limits)).length === 0) {
      const saved = await $.store.get('limits')
      if (Array.isArray(saved)) {
        const now = await $.clock.now()
        list = (saved as Limit[]).map(l =>
          l.resetsAt && Date.parse(l.resetsAt) < now
            ? { kind: l.kind, percentUsed: 0, isStale: true } // that window has reset since
            : { ...l, isStale: true },
        )
      }
    }
    if (list.length > 0) await update($, limits, () => list)
    try {
      const percent = (await $.session.usage()).context.percent
      if (percent !== undefined) await update($, context, () => percent)
    } catch {
      // no reading yet
    }
    return next(e)
  })

  // Chime when a long answer is done, so there is no need to keep watching the window.
  on('turn.complete', async ($, e, next) => {
    const out = await next(e)
    if (e.agentId === undefined && e.reason === 'answer' && e.durationMs >= CHIME_AFTER_MS) void chime($)
    return out
  })

  on('session.measure', async ($, e, next) => {
    if (e.changed.includes('context') && e.context.percent !== undefined) {
      const percent = e.context.percent
      await update($, context, () => percent)
    }
    if (e.changed.includes('rateLimits')) {
      const list = e.rateLimits.map(plain)
      await update($, limits, () => list)
      await $.store.set('limits', list)
    }
    return next(e)
  })

  // tok/s of the main conversation's responses, timed from the first streamed item.
  on('turn.step', async function* ($, e, next) {
    if (e.agentId !== undefined) return yield* next(e)

    let startedAt: number | null = null
    for await (const chunk of next(e)) {
      if (startedAt === null) startedAt = await $.clock.now()

      if (chunk.kind === 'stop' && chunk.usage !== null) {
        const tokens = chunk.usage.output_tokens
        const seconds = ((await $.clock.now()) - startedAt) / 1000
        const perSecond = tokens / seconds
        if (tokens >= MIN_TOKENS && seconds >= MIN_SECONDS && perSecond <= MAX_SPEED) {
          await update($, speed, () => Math.round(perSecond))
        }
      }
      yield chunk
    }
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const list = await read($, limits)
    const tokPerSecond = await read($, speed)
    const fill = await read($, context)
    if (e.props.hasSurvey || (list.length === 0 && tokPerSecond === null && fill === null)) return next(e)

    const { Box, Text } = $.ui.resolve(e)

    return (
      <Box gap={3} paddingX={1} alignItems="center">
        <Box gap={1} alignItems="center">
          <Text color="warning">⚡</Text>
          <Text bold>{tokPerSecond === null ? '—' : tokPerSecond}</Text>
          <Text dimColor>tok/s</Text>
        </Box>
        {fill === null ? null : (
          <Box gap={1} alignItems="center">
            <Text dimColor>Kontext</Text>
            <Text bold color={colorFor(fill)}>
              {Math.round(fill)}%{fill >= 90 ? ' ⚠' : ''}
            </Text>
          </Box>
        )}
        {list.map(l => {
          const color = colorFor(l.percentUsed)
          const filled = l.percentUsed > 0 ? Math.max(1, Math.round((l.percentUsed / 100) * BAR)) : 0
          const isHot = l.percentUsed >= 90
          return (
            <Box gap={1} alignItems="center">
              <Text dimColor>{NAMES[l.kind] ?? l.kind}</Text>
              <Box width={BAR} height={1} backgroundColor={TRACK}>
                <Box width={Math.min(BAR, filled)} height={1} backgroundColor={color} />
              </Box>
              <Text bold color={color}>
                {l.isStale ? '~' : ''}{Math.round(l.percentUsed)}%{isHot ? ' ⚠' : ''}
              </Text>
              <Text dimColor>{resetText(l.resetsAt, l.kind === 'seven_day')}</Text>
            </Box>
          )
        })}
      </Box>
    )
  })
}
