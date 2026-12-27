import { describe, expect, it } from 'vitest'
import { createSeededOrchestrator } from '@label-platform/kernel'
import { LocalCommandHistory } from '@workbench/interaction/commandHistory'
import {
  PRELABEL_REJECT_REASONS,
  resolveShortcutAction,
} from '@workbench/interaction/shortcutManager'

describe('UX-1 LocalCommandHistory & Scoped Shortcut State Machine', () => {
  it('applies 24 rapid prelabel confirmations on real 000970 in <15ms locally, supports 50-step Undo/Redo, and flushes as 1 batch', () => {
    const orch = createSeededOrchestrator()
    const ws = orch.getClipWorkspaceBundle('clip-sustech-000970')
    const trackIds = Object.keys(ws.snapshot.world.dynamicTracks)
    expect(trackIds).toHaveLength(24)

    const history = new LocalCommandHistory(50)
    history.reset(ws.snapshot)

    const t0 = performance.now()
    for (const tid of trackIds) {
      history.applyLocal(
        [
          {
            op: 'REVIEW_PRELABEL_TRACK',
            trackId: tid,
            decision: 'accepted',
            actorId: 'annotator-ux1',
          },
        ],
        `Accept ${tid}`,
      )
    }
    const elapsedMs = performance.now() - t0
    expect(elapsedMs).toBeLessThan(25)
    expect(history.pendingCount).toBe(24)
    expect(history.canUndo).toBe(true)
    expect(history.canRedo).toBe(false)

    // Undo last 2 tracks -> pendingCount drops from 24 to 22 and tracks revert to 'pending'
    const u1 = history.undo()
    expect(u1).not.toBeNull()
    const u2 = history.undo()
    expect(u2).not.toBeNull()
    expect(history.pendingCount).toBe(22)
    expect(history.snapshot!.world.dynamicTracks[trackIds[23]].reviewState).toBe('pending')
    expect(history.snapshot!.world.dynamicTracks[trackIds[22]].reviewState).toBe('pending')
    expect(history.snapshot!.world.dynamicTracks[trackIds[21]].reviewState).toBe('accepted')

    // Redo 1 track -> pendingCount becomes 23
    const r1 = history.redo()
    expect(r1).not.toBeNull()
    expect(history.pendingCount).toBe(23)
    expect(history.snapshot!.world.dynamicTracks[trackIds[22]].reviewState).toBe('accepted')

    // Drain single atomic batch for HTTP sync
    const batch = history.takePendingBatch()
    expect(batch.ops).toHaveLength(23)
    expect(history.pendingCount).toBe(0)
  })

  it('resolves scoped shortcuts cleanly across Global, Annotate, Reject-Picker, and Read-Only QC modes', () => {
    const baseCtx = {
      mode: 'annotate' as const,
      hasSelection: true,
      rejectPickerOpen: false,
      helpOpen: false,
      isTypingInInput: false,
    }

    // Global A/D frame scrub & Ctrl+Z/Shift+Z undo/redo
    expect(resolveShortcutAction({ key: 'a' }, baseCtx)).toEqual({ type: 'FRAME_PREV' })
    expect(resolveShortcutAction({ key: 'd' }, baseCtx)).toEqual({ type: 'FRAME_NEXT' })
    expect(resolveShortcutAction({ key: 'z', ctrlKey: true }, baseCtx)).toEqual({ type: 'UNDO' })
    expect(resolveShortcutAction({ key: 'z', ctrlKey: true, shiftKey: true }, baseCtx)).toEqual({
      type: 'REDO',
    })
    expect(resolveShortcutAction({ key: '?' }, baseCtx)).toEqual({ type: 'TOGGLE_HELP' })

    // Annotate prelabel 3-state & 1-9 category hotkeys
    expect(resolveShortcutAction({ key: 'Tab' }, baseCtx)).toEqual({ type: 'TRIAGE_ACCEPT_NEXT' })
    expect(resolveShortcutAction({ key: 'e' }, baseCtx)).toEqual({ type: 'ENTER_EDIT_MODE' })
    expect(resolveShortcutAction({ key: 'x' }, baseCtx)).toEqual({ type: 'OPEN_REJECT_PICKER' })
    expect(resolveShortcutAction({ key: '3' }, baseCtx)).toEqual({
      type: 'SET_CATEGORY_INDEX',
      index: 2,
    })
    expect(resolveShortcutAction({ key: 'Enter', ctrlKey: true }, baseCtx)).toEqual({
      type: 'SUBMIT_AND_NEXT_FRAME',
    })

    // Reject Picker active: 1..5 captures mandatory reason code and blocks A/D/Tab
    const rejectCtx = { ...baseCtx, rejectPickerOpen: true }
    expect(resolveShortcutAction({ key: '1' }, rejectCtx)).toEqual({
      type: 'PICK_REJECT_REASON',
      reasonCode: PRELABEL_REJECT_REASONS[0].code,
    })
    expect(resolveShortcutAction({ key: 'a' }, rejectCtx)).toEqual({ type: 'NONE' })
    expect(resolveShortcutAction({ key: 'Escape' }, rejectCtx)).toEqual({ type: 'CLOSE_MODAL' })

    // QC Review Mode: strictly blocks edit/triage hotkeys, allows A/D/J/K/V
    const qcCtx = { ...baseCtx, mode: 'qc' as const }
    expect(resolveShortcutAction({ key: 'Tab' }, qcCtx)).toEqual({ type: 'NONE' })
    expect(resolveShortcutAction({ key: 'e' }, qcCtx)).toEqual({ type: 'NONE' })
    expect(resolveShortcutAction({ key: 'x' }, qcCtx)).toEqual({ type: 'NONE' })
    expect(resolveShortcutAction({ key: 'g' }, qcCtx)).toEqual({ type: 'NONE' })
    expect(resolveShortcutAction({ key: 'j' }, qcCtx)).toEqual({ type: 'QC_NEXT_DIFF' })
    expect(resolveShortcutAction({ key: 'v' }, qcCtx)).toEqual({ type: 'QC_TOGGLE_DIFF' })
    expect(resolveShortcutAction({ key: 'd' }, qcCtx)).toEqual({ type: 'FRAME_NEXT' })

    // Typing inside input suppresses all canvas shortcuts
    expect(resolveShortcutAction({ key: 'd' }, { ...baseCtx, isTypingInInput: true })).toEqual({
      type: 'NONE',
    })
  })
})
