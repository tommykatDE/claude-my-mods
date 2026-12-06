export type Touch = { kind: 'read' | 'write'; isLive: boolean }

declare module 'claude-code' {
  interface PluginState {
    'filetree-live': {
      // keys: absolute paths, "/" separated, lower-cased
      touched: Shaped<Record<string, Touch>>
      // directory the tree is drawn from; '' = the session's cwd
      root: Shaped<string>
      // folders opened (true) or closed (false) by a click, keyed like `touched`
      expanded: Shaped<Record<string, boolean>>
    }
  }
}
