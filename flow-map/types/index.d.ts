// st: run = in flight, ok = done, err = error/denied, model = model switch marker
export type Ev = {
  id: string
  cat: string
  label: string
  t: number
  d?: number
  st: 'run' | 'ok' | 'err' | 'model'
  // relation arcs between areas: `via` = source area -> this event's own area (subagent or Skill-driven call);
  // `also` = extra target areas a Shell command reaches (Shell -> each)
  via?: string
  also?: string[]
}
export type Tally = { n: number; err: number }
// ring buffer (oldest first, at most 60) and events/errors per category, this session
export type Board = { events: Ev[]; counts: Record<string, Tally> }
export type Touch = { kind: 'read' | 'write'; isLive: boolean }

declare module 'claude-code' {
  interface PluginState {
    'flow-map': {
      // events and counts in one value: a tool call is one write, so one redraw
      board: Shaped<Board>
      // category the list is filtered to; '' = all
      filter: Shaped<string>
      // last model name seen at turn.start
      model: Shaped<string>
      // share of the context window in use, 0 to 100; null before the first reading
      context: Shaped<number | null>
      // file tree: keys are absolute paths, "/" separated, lower-cased
      touched: Shaped<Record<string, Touch>>
      // directory the tree is drawn from; '' = the session's cwd
      root: Shaped<string>
      // folders opened (true) or closed (false) by a click, keyed like `touched`
      expanded: Shaped<Record<string, boolean>>
    }
  }
}
