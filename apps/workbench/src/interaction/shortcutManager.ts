/**
 * ============================================================================
 * Scoped Shortcut State Machine & Mandatory Reject Reason Catalog (UX-1)
 * ============================================================================
 * Benchmarks CVAT 3D (scoped keymaps) & X-AnyLabeling (muscle-memory 1-9 class keys)
 * and resolves all key collisions:
 *   - Global: A/D frame scrub, Space play, Ctrl+Z/Shift+Z undo/redo, ? help
 *   - Annotate: Tab accept-and-next, E edit, X reject (mandatory 1-5 reason),
 *               G/R/S gizmo, 1-9 category assign, Shift+F PCA fit, P 4D propagate,
 *               Shift+C 1-click cluster, Ctrl+Enter submit & next frame
 *   - QC Review: read-only canvas protection, J/K diff jump, V toggle diff overlay
 */

export type WorkbenchMode = 'annotate' | 'qc'

export interface RejectReasonOption {
  key: '1' | '2' | '3' | '4' | '5'
  code: string
  label: string
}

export const PRELABEL_REJECT_REASONS: readonly RejectReasonOption[] = [
  { key: '1', code: 'PRELABEL_FALSE_POSITIVE', label: '误检幻觉' },
  { key: '2', code: 'PRELABEL_DUPLICATE_BOX', label: '重复叠框' },
  { key: '3', code: 'PRELABEL_WRONG_CATEGORY', label: '类别严重错误' },
  { key: '4', code: 'PRELABEL_SEVERE_DRIFT', label: '位置漂移/穿模' },
  { key: '5', code: 'PRELABEL_OUT_OF_RANGE', label: '越界/无效目标' },
]

export interface ShortcutCatalogItem {
  scope: '全局导航' | '标注 · 预标三态' | '标注 · 精修与 AI' | '质检模式'
  keys: string
  description: string
}

export const SHORTCUT_CATALOG: readonly ShortcutCatalogItem[] = [
  { scope: '全局导航', keys: 'A / D', description: '上一帧 / 下一帧（0-HTTP 本地切帧）' },
  { scope: '全局导航', keys: 'Space', description: '播放 / 暂停 4D 序列' },
  { scope: '全局导航', keys: 'Ctrl + Z / Ctrl + Shift + Z', description: '撤销 / 重做（本地 50 步命令栈）' },
  { scope: '全局导航', keys: '?', description: '打开 / 关闭快捷键速查面板' },
  { scope: '标注 · 预标三态', keys: 'Tab', description: '接受当前预标注并自动跳至下一待确认目标' },
  { scope: '标注 · 预标三态', keys: 'E', description: '进入当前目标精修模式（激活平移 Gizmo）' },
  { scope: '标注 · 预标三态', keys: 'X → 1~5', description: '拒绝当前预标注并必选原因码（按 1~5 即刻完成）' },
  { scope: '标注 · 预标三态', keys: 'Ctrl + Enter', description: '提交本帧合批变更、锁定并跳至下一帧' },
  { scope: '标注 · 精修与 AI', keys: 'G / R / S', description: '切换 Gizmo：平移 / 航向旋转 / 尺寸缩放' },
  { scope: '标注 · 精修与 AI', keys: '1 ~ 9', description: '快速修改当前选中框的本体类别' },
  { scope: '标注 · 精修与 AI', keys: 'Shift + F', description: 'PCA 点云主方向自动贴合' },
  { scope: '标注 · 精修与 AI', keys: 'Shift + C', description: '1-Click 点云聚类生框' },
  { scope: '标注 · 精修与 AI', keys: 'P', description: '4D 跨帧预测传播至后续帧' },
  { scope: '质检模式', keys: 'J / K', description: '跳至下一处 / 上一处预标与精标 Diff 差异' },
  { scope: '质检模式', keys: 'V', description: '切换预标 vs 精标双色叠影对比' },
]

export interface KeyEventLike {
  key: string
  ctrlKey?: boolean
  metaKey?: boolean
  shiftKey?: boolean
  altKey?: boolean
}

export interface ShortcutContext {
  mode: WorkbenchMode
  hasSelection: boolean
  rejectPickerOpen: boolean
  helpOpen: boolean
  isTypingInInput: boolean
}

export type ShortcutAction =
  | { type: 'NONE' }
  | { type: 'TOGGLE_HELP' }
  | { type: 'CLOSE_MODAL' }
  | { type: 'FRAME_PREV' }
  | { type: 'FRAME_NEXT' }
  | { type: 'TOGGLE_PLAY' }
  | { type: 'UNDO' }
  | { type: 'REDO' }
  | { type: 'TRIAGE_ACCEPT_NEXT' }
  | { type: 'ENTER_EDIT_MODE' }
  | { type: 'OPEN_REJECT_PICKER' }
  | { type: 'PICK_REJECT_REASON'; reasonCode: string }
  | { type: 'SET_GIZMO'; mode: 'translate' | 'rotate' | 'scale' }
  | { type: 'SET_CATEGORY_INDEX'; index: number }
  | { type: 'PCA_FIT' }
  | { type: 'PROPAGATE_4D' }
  | { type: 'CLUSTER_BOX' }
  | { type: 'SUBMIT_AND_NEXT_FRAME' }
  | { type: 'QC_NEXT_DIFF' }
  | { type: 'QC_PREV_DIFF' }
  | { type: 'QC_TOGGLE_DIFF' }

/**
 * Pure deterministic scoped shortcut resolver (0 DOM dependency, 100% unit-testable).
 */
export function resolveShortcutAction(
  ev: KeyEventLike,
  ctx: ShortcutContext,
): ShortcutAction {
  if (ctx.isTypingInInput) return { type: 'NONE' }

  const mod = Boolean(ev.ctrlKey || ev.metaKey)
  const shift = Boolean(ev.shiftKey)
  const key = ev.key
  const lower = key.toLowerCase()

  // Escape always closes active popovers first
  if (key === 'Escape') {
    if (ctx.rejectPickerOpen || ctx.helpOpen) return { type: 'CLOSE_MODAL' }
    return { type: 'NONE' }
  }

  // Help modal toggle (`?`)
  if (key === '?' || (lower === '/' && shift)) {
    return { type: 'TOGGLE_HELP' }
  }

  // When Reject Reason Picker is open, capture 1..5 exclusively
  if (ctx.rejectPickerOpen) {
    const matched = PRELABEL_REJECT_REASONS.find((r) => r.key === key)
    if (matched) return { type: 'PICK_REJECT_REASON', reasonCode: matched.code }
    return { type: 'NONE' }
  }

  // When Help Modal is open, block canvas hotkeys
  if (ctx.helpOpen) return { type: 'NONE' }

  // Global modifier combos
  if (mod && lower === 'z') {
    return shift ? { type: 'REDO' } : { type: 'UNDO' }
  }
  if (mod && lower === 'y') {
    return { type: 'REDO' }
  }
  if (mod && key === 'Enter' && ctx.mode === 'annotate') {
    return { type: 'SUBMIT_AND_NEXT_FRAME' }
  }
  if (mod || ev.altKey) return { type: 'NONE' }

  // Global navigation (works in both Annotate and QC modes)
  if (lower === 'a') return { type: 'FRAME_PREV' }
  if (lower === 'd') return { type: 'FRAME_NEXT' }
  if (key === ' ') return { type: 'TOGGLE_PLAY' }

  // QC Review Mode: strictly read-only, diff navigation only
  if (ctx.mode === 'qc') {
    if (lower === 'j') return { type: 'QC_NEXT_DIFF' }
    if (lower === 'k') return { type: 'QC_PREV_DIFF' }
    if (lower === 'v') return { type: 'QC_TOGGLE_DIFF' }
    return { type: 'NONE' }
  }

  // Annotate Mode: Prelabel 3-state triage + 3D/4D editing
  if (key === 'Tab') return { type: 'TRIAGE_ACCEPT_NEXT' }
  if (lower === 'e') return { type: 'ENTER_EDIT_MODE' }
  if (lower === 'x' && ctx.hasSelection) return { type: 'OPEN_REJECT_PICKER' }
  if (lower === 'g') return { type: 'SET_GIZMO', mode: 'translate' }
  if (lower === 'r') return { type: 'SET_GIZMO', mode: 'rotate' }
  if (lower === 's') return { type: 'SET_GIZMO', mode: 'scale' }
  if (lower === 'f' && shift && ctx.hasSelection) return { type: 'PCA_FIT' }
  if (lower === 'c' && shift) return { type: 'CLUSTER_BOX' }
  if (lower === 'p' && ctx.hasSelection) return { type: 'PROPAGATE_4D' }

  // Digit keys 1..9 quick-assign category on selected box (X-AnyLabeling ergonomics)
  if (ctx.hasSelection && key >= '1' && key <= '9') {
    return { type: 'SET_CATEGORY_INDEX', index: Number(key) - 1 }
  }

  return { type: 'NONE' }
}
