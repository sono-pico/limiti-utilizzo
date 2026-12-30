/** One window of a usage limit, as the pane draws it. */
export type Limit = {
  /** What the window is: "Limite di 5 ore", "Settimanale", ... */
  label: string
  /** 0..100 */
  percent: number
  /** When the window resets, ms since the epoch. */
  resetsAt?: number
}

/** The last known limits of one service. */
export type Snapshot = {
  limits: Limit[]
  /** When these figures were reported, ms since the epoch. */
  at: number
  /** Plan name or a short note. */
  note?: string
}

declare module 'claude-code' {
  interface PluginState {
    'usage-limits': {
      claude: Shaped<Snapshot | null>
      codex: Shaped<Snapshot | null>
      now: number
    }
  }
}
