declare module 'claude-code' {
  interface PluginState {
    'task-eta': { startedAt: number | null; now: number; history: number[] }
  }
}
export type _TaskEta = never
