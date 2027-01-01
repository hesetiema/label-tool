import { applyCommandOps, type AnnotationSnapshot, type CommandOp } from '@label-platform/kernel'

export interface HistoryEntry {
  snapshotBefore: AnnotationSnapshot
  snapshotAfter: AnnotationSnapshot
  ops: CommandOp[]
  message: string
  /** Number of ops in this entry that are still pending remote flush */
  pendingOpCount: number
}

/**
 * Local Optimistic Command History & Batch Queue (UX-1).
 *
 * - Applies `CommandOp[]` locally via M3 structural-sharing `applyCommandOps` (< 0.1 ms).
 * - Maintains a bounded 50-step Undo/Redo stack with zero deep cloning.
 * - Accumulates `pendingOps` so 24 rapid `Tab` confirmations flush in 1 single HTTP request.
 */
export class LocalCommandHistory {
  private undoStack: HistoryEntry[] = []
  private redoStack: HistoryEntry[] = []
  private pendingOps: CommandOp[] = []
  private pendingMessages: string[] = []
  private currentSnapshot: AnnotationSnapshot | null = null
  private maxDepth: number

  constructor(maxDepth = 50) {
    this.maxDepth = Math.max(5, maxDepth)
  }

  reset(snapshot: AnnotationSnapshot): void {
    this.currentSnapshot = snapshot
    this.undoStack = []
    this.redoStack = []
    this.pendingOps = []
    this.pendingMessages = []
  }

  get snapshot(): AnnotationSnapshot | null {
    return this.currentSnapshot
  }

  get canUndo(): boolean {
    return this.undoStack.length > 0
  }

  get canRedo(): boolean {
    return this.redoStack.length > 0
  }

  get pendingCount(): number {
    return this.pendingOps.length
  }

  get undoDepth(): number {
    return this.undoStack.length
  }

  applyLocal(
    ops: CommandOp[],
    message: string,
  ): { nextSnapshot: AnnotationSnapshot; pendingCount: number } {
    if (!this.currentSnapshot) {
      throw new Error('LocalCommandHistory is not initialized with a snapshot')
    }
    const before = this.currentSnapshot
    const after = applyCommandOps(before, ops)

    this.undoStack.push({
      snapshotBefore: before,
      snapshotAfter: after,
      ops,
      message,
      pendingOpCount: ops.length,
    })
    if (this.undoStack.length > this.maxDepth) {
      this.undoStack.shift()
    }
    this.redoStack = []
    this.pendingOps.push(...ops)
    if (message) this.pendingMessages.push(message)
    this.currentSnapshot = after

    return {
      nextSnapshot: after,
      pendingCount: this.pendingOps.length,
    }
  }

  undo(): { snapshot: AnnotationSnapshot; undoneMessage: string } | null {
    const entry = this.undoStack.pop()
    if (!entry) return null
    this.redoStack.push(entry)
    this.currentSnapshot = entry.snapshotBefore

    // If this entry's ops were still sitting at the tail of pendingOps, strip them cleanly
    if (entry.pendingOpCount > 0 && this.pendingOps.length >= entry.pendingOpCount) {
      this.pendingOps.splice(this.pendingOps.length - entry.pendingOpCount, entry.pendingOpCount)
    }
    return {
      snapshot: entry.snapshotBefore,
      undoneMessage: entry.message,
    }
  }

  redo(): { snapshot: AnnotationSnapshot; redoneMessage: string } | null {
    const entry = this.redoStack.pop()
    if (!entry) return null
    this.undoStack.push(entry)
    this.currentSnapshot = entry.snapshotAfter
    if (entry.pendingOpCount > 0) {
      this.pendingOps.push(...entry.ops)
    }
    return {
      snapshot: entry.snapshotAfter,
      redoneMessage: entry.message,
    }
  }

  /** Drain accumulated optimistic ops for a single atomic batch commit to the server. */
  takePendingBatch(): { ops: CommandOp[]; summaryMessage: string } {
    const ops = [...this.pendingOps]
    const msgs = [...this.pendingMessages]
    this.pendingOps = []
    this.pendingMessages = []
    // Mark all existing undo entries as already flushed so future undo won't splice wrong tail
    for (const entry of this.undoStack) {
      entry.pendingOpCount = 0
    }
    const summaryMessage =
      msgs.length === 0
        ? '批量提交'
        : msgs.length === 1
          ? msgs[0]
          : `批量提交 ${ops.length} 项精修 (${msgs[msgs.length - 1]})`
    return { ops, summaryMessage }
  }
}
