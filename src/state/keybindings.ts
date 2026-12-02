/**
 * 可配置快捷键映射表（支持自定义、重置与 JSON 导入导出）
 */

export type ActionId =
  | 'tool.select'
  | 'tool.pan'
  | 'tool.draw'
  | 'tool.cluster'
  | 'tool.brush'
  | 'box.fit'
  | 'box.delete'
  | 'history.undo'
  | 'history.redo'

export type KeybindingMap = Record<ActionId, string>

export const DEFAULT_KEYBINDINGS: KeybindingMap = {
  'tool.select': 'v',
  'tool.pan': 'h',
  'tool.draw': 'n',
  'tool.cluster': 'c',
  'tool.brush': 'b',
  'box.fit': 'shift+f',
  'box.delete': 'delete',
  'history.undo': 'ctrl+z',
  'history.redo': 'ctrl+shift+z',
}

export class KeybindingManager {
  private map: KeybindingMap

  constructor(initial?: Partial<KeybindingMap>) {
    this.map = { ...DEFAULT_KEYBINDINGS, ...initial }
  }

  get(action: ActionId): string {
    return this.map[action]
  }

  set(action: ActionId, shortcut: string): void {
    this.map[action] = shortcut.trim().toLowerCase()
  }

  reset(): void {
    this.map = { ...DEFAULT_KEYBINDINGS }
  }

  exportJson(): string {
    return JSON.stringify(this.map, null, 2)
  }

  importJson(json: string): void {
    const parsed = JSON.parse(json) as Partial<KeybindingMap>
    for (const key of Object.keys(DEFAULT_KEYBINDINGS) as ActionId[]) {
      if (typeof parsed[key] === 'string' && parsed[key]!.trim()) {
        this.map[key] = parsed[key]!.trim().toLowerCase()
      }
    }
  }
}
