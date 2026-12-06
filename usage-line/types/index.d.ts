// isStale: taken from the last session's saved reading, not yet confirmed by a response
export type Limit = { kind: string; percentUsed: number; resetsAt?: string; isStale?: boolean }

declare module 'claude-code' {
  interface PluginState {
    'usage-line': {
      limits: Shaped<Limit[]>
      // output tokens per second of the last response; null before the first
      speed: Shaped<number | null>
      // share of the context window in use, 0 to 100; null before the first reading
      context: Shaped<number | null>
    }
  }
}
