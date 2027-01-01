import { computed, reactive } from 'vue'
import {
  deriveOccupancyForFrame,
  deriveSceneFlowForFrame,
  evaluateQualityGate,
  exportClipToOpenLabel,
  extractTrackTrajectories,
  materializeFrameBoxes,
  planTrackPropagationOps,
  type AnnotationCommit,
  type AnnotationSnapshot,
  type CommandOp,
  type EvalFailureSlice,
  type InstructionSegment,
  type MaterializedBox4D,
  type OpenLabelDocument,
  type ResidualIssue,
  type Vec3,
} from '@label-platform/kernel'
import {
  autoFitBoxToPoints,
  clusterAndFitBoxAtPoint,
  type PointCloudData,
} from '@label-platform/pointcloud-io'
import {
  PlatformApiClient,
  type BootstrapPayload,
  type WorkspaceBundle,
} from '../api/platformClient'
import { LocalCommandHistory } from '../interaction/commandHistory'

export type NavSection = 'studio' | 'curation' | 'releases' | 'flywheel'
export type UserRole = 'annotator' | 'qa_reviewer'

const client = new PlatformApiClient()
const history = new LocalCommandHistory(50)

const state = reactive({
  initialized: false,
  loading: false,
  backendMode: 'local_isomorphic' as 'remote_sqlite_cas' | 'local_isomorphic',
  theme: 'dark' as 'dark' | 'light',
  activeNav: 'studio' as NavSection,
  userRole: 'annotator' as UserRole,
  actorId: 'annotator-chen',
  toastMessage: '',
  toastKind: 'info' as 'info' | 'success' | 'error',

  showShortcutHelp: false,
  rejectPickerTrackId: null as string | null,
  pendingSyncCount: 0,
  canUndo: false,
  canRedo: false,
  lockedFrames: {} as Record<string, boolean>,
  qcShowDiff: true,

  bootstrap: null as BootstrapPayload | null,
  activeClipId: 'clip-urban-000970',
  activeBranch: '' as string,
  frameIdx: 0,
  playing: false,

  workspace: null as WorkspaceBundle | null,
  pointCloud: null as PointCloudData | null,
  clipCommits: [] as AnnotationCommit[],
  selectedTrackIds: [] as string[],
})

let playTimer: ReturnType<typeof setInterval> | null = null
let toastTimer: ReturnType<typeof setTimeout> | null = null
let batchFlushTimer: ReturnType<typeof setTimeout> | null = null
let taskSessionStartMs = Date.now()

function syncHistoryFlags(): void {
  state.canUndo = history.canUndo
  state.canRedo = history.canRedo
  state.pendingSyncCount = history.pendingCount
}

function consumeActiveDurationDeltaMs(): number {
  const now = Date.now()
  const elapsed = Math.max(500, Math.min(300_000, now - taskSessionStartMs))
  taskSessionStartMs = now
  return elapsed
}

function notify(message: string, kind: 'info' | 'success' | 'error' = 'info'): void {
  state.toastMessage = message
  state.toastKind = kind
  if (toastTimer) clearTimeout(toastTimer)
  toastTimer = setTimeout(() => {
    state.toastMessage = ''
  }, 4500)
}

export function usePlatformStore() {
  const frameBoxes = computed<MaterializedBox4D[]>(() => {
    if (!state.workspace) return []
    return materializeFrameBoxes(
      state.workspace.snapshot.world,
      state.workspace.frameRef.timestampMs,
    )
  })

  const trajectories = computed(() => {
    if (!state.workspace) return []
    const timestamps = state.workspace.clip.timeline.map((f) => f.timestampMs)
    return extractTrackTrajectories(state.workspace.snapshot.world, timestamps)
  })

  const openIssues = computed<ResidualIssue[]>(() => {
    if (!state.workspace) return []
    return state.workspace.gateReport.residualIssues.filter(
      (i) => !i.resolution || i.resolution.status === 'open',
    )
  })

  const issueTrackIds = computed<Set<string>>(() => {
    const ids = new Set<string>()
    for (const iss of openIssues.value) {
      if (iss.targetRef.domain === 'track') ids.add(iss.targetRef.id)
    }
    return ids
  })

  const selectedPrimaryBox = computed<MaterializedBox4D | null>(() => {
    const id = state.selectedTrackIds[0]
    if (!id) return null
    return frameBoxes.value.find((b) => b.trackId === id) ?? null
  })

  async function initialize(): Promise<void> {
    state.loading = true
    try {
      const boot = await client.init()
      state.backendMode = client.backendMode
      state.bootstrap = boot
      await loadClipWorkspace(state.activeClipId, undefined, 0)
      state.initialized = true
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), 'error')
    } finally {
      state.loading = false
    }
  }

  async function refreshBootstrap(): Promise<void> {
    state.bootstrap = await client.fetchBootstrap()
  }

  async function loadClipWorkspace(
    clipId: string,
    branch?: string,
    frameIdx = 0,
  ): Promise<void> {
    const clipMeta = state.bootstrap?.clips.find((c) => c.clipId === clipId)
    if (clipMeta && clipMeta.healthGate.status !== 'healthy') {
      notify(`样本 ${clipId} 已被 L1 传感器健康门禁熔断隔离，禁止进入 4D 标注台`, 'error')
      return
    }
    state.activeClipId = clipId
    state.frameIdx = frameIdx
    taskSessionStartMs = Date.now()
    const ws = await client.fetchWorkspace(clipId, branch, frameIdx)
    state.workspace = ws
    state.activeBranch = ws.commit?.branch ?? ''
    history.reset(ws.snapshot)
    syncHistoryFlags()
    state.rejectPickerTrackId = null
    state.pointCloud = await client.loadFramePointCloud(ws)
    client.prefetchFramePointCloud(ws, frameIdx + 1)
    const commitHistory = await client.fetchClipCommits(clipId)
    state.clipCommits = commitHistory.commits
  }

  /**
   * 0-HTTP pure in-memory 4D frame scrub: reuses the loaded WorldState4D snapshot,
   * updates frameRef + sceneFlow locally in <0.05ms, fetches/synthesizes point cloud
   * via Web Worker LRU, and prefetches the next frame.
   */
  async function setFrame(nextFrameIdx: number, includeOccupancy = false): Promise<void> {
    const ws = state.workspace
    if (!ws) return
    const total = ws.clip.timeline.length
    if (total === 0) return
    const clamped = ((nextFrameIdx % total) + total) % total
    const frameRef = ws.clip.timeline[clamped]
    if (!frameRef) return

    state.frameIdx = clamped
    const sceneFlow = deriveSceneFlowForFrame(ws.snapshot.world, frameRef.timestampMs)
    const occupancy = includeOccupancy
      ? deriveOccupancyForFrame({
          world: ws.snapshot.world,
          timestampMs: frameRef.timestampMs,
          frameIdx: clamped,
          voxelSizeM: 0.55,
          overrides: ws.snapshot.occOverrides,
        })
      : { voxels: [], payloadCasHash: 'lazy' }

    const nextWs: WorkspaceBundle = {
      ...ws,
      frameIdx: clamped,
      frameRef,
      derived: {
        occupancy,
        sceneFlow,
      },
    }
    state.workspace = nextWs
    state.pointCloud = await client.loadFramePointCloud(nextWs)
    client.prefetchFramePointCloud(nextWs, clamped + 1)
  }

  function ensureFrameOccupancy(): void {
    const ws = state.workspace
    if (!ws || ws.derived.occupancy.voxels.length > 0) return
    const occupancy = deriveOccupancyForFrame({
      world: ws.snapshot.world,
      timestampMs: ws.frameRef.timestampMs,
      frameIdx: ws.frameIdx,
      voxelSizeM: 0.55,
      overrides: ws.snapshot.occOverrides,
    })
    state.workspace = {
      ...ws,
      derived: {
        ...ws.derived,
        occupancy,
      },
    }
  }

  function togglePlayback(): void {
    if (state.playing) {
      state.playing = false
      if (playTimer) clearInterval(playTimer)
      playTimer = null
      return
    }
    state.playing = true
    playTimer = setInterval(() => {
      void setFrame(state.frameIdx + 1)
    }, 650)
  }

  function setRole(role: UserRole): void {
    state.userRole = role
    state.actorId = role === 'annotator' ? 'annotator-chen' : 'qa-arbitrator-lin'
    state.rejectPickerTrackId = null
    notify(
      role === 'annotator'
        ? '标注模式：确认本帧预标注 → 提交后本帧锁定，自动跳到下一帧'
        : '质检模式：只读查看被驳回对象与返修 Diff，驳回必须填写原因',
      'info',
    )
  }

  function toggleTheme(): void {
    state.theme = state.theme === 'dark' ? 'light' : 'dark'
    if (typeof document !== 'undefined') {
      document.documentElement.dataset.theme = state.theme
    }
  }

  function applySnapshotLocally(nextSnapshot: AnnotationSnapshot): void {
    const ws = state.workspace
    if (!ws) return
    const nextGate = evaluateQualityGate({
      clip: ws.clip,
      snapshot: nextSnapshot,
      commitHash: ws.activeCommitHash || 'local-optimistic',
      ontology: ws.ontology,
    })
    const sceneFlow = deriveSceneFlowForFrame(nextSnapshot.world, ws.frameRef.timestampMs)
    state.workspace = {
      ...ws,
      snapshot: nextSnapshot,
      gateReport: nextGate,
      derived: {
        ...ws.derived,
        sceneFlow,
      },
    }
  }

  function scheduleBatchFlush(): void {
    if (batchFlushTimer) clearTimeout(batchFlushTimer)
    batchFlushTimer = setTimeout(() => {
      batchFlushTimer = null
      if (history.pendingCount > 0) {
        void flushPendingOps()
      }
    }, 1200)
  }

  function applyLocalOps(ops: CommandOp[], message: string): boolean {
    const ws = state.workspace
    if (!ws) return false
    if (state.userRole === 'qa_reviewer') {
      notify('质检模式下画布只读，请切回「标注」模式修改或使用「驳回返修」', 'info')
      return false
    }
    if (!history.snapshot) {
      history.reset(ws.snapshot)
    }
    const { nextSnapshot } = history.applyLocal(ops, message)
    applySnapshotLocally(nextSnapshot)
    syncHistoryFlags()
    if (ws.task) {
      scheduleBatchFlush()
    }
    return true
  }

  async function flushPendingOps(
    options: { submitForReview?: boolean; message?: string } = {},
  ): Promise<boolean> {
    if (batchFlushTimer) {
      clearTimeout(batchFlushTimer)
      batchFlushTimer = null
    }
    const ws = state.workspace
    if (!ws?.task) {
      history.takePendingBatch()
      syncHistoryFlags()
      return false
    }
    const { ops, summaryMessage } = history.takePendingBatch()
    syncHistoryFlags()
    if (ops.length === 0 && !options.submitForReview) return true

    try {
      if (ws.task.status === 'queued' || ws.task.status === 'rejected_rework') {
        await client.claimTask(ws.task.taskId, state.actorId)
      }
      const activeDurationMsDelta = consumeActiveDurationDeltaMs()
      const res = await client.submitTaskOps({
        taskId: ws.task.taskId,
        actorId: state.actorId,
        baseCommitHash: ws.task.headCommitHash,
        ops,
        submitForReview: options.submitForReview,
        activeDurationMsDelta,
        message: options.message ?? summaryMessage,
      })
      // Patch workspace head & task in place without reloading point cloud!
      if (state.workspace && state.workspace.clip.clipId === ws.clip.clipId) {
        state.workspace = {
          ...state.workspace,
          activeCommitHash: res.commit.commitHash,
          commit: res.commit,
          gateReport: res.gateReport,
          task: res.task,
        }
        state.activeBranch = res.commit.branch
      }
      void refreshBootstrap()
      if (options.submitForReview) {
        notify(`二次门禁校验通过，已提交 QA 复核 (${res.commit.commitHash.slice(0, 8)})`, 'success')
      }
      return true
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), 'error')
      return false
    }
  }

  function undoLocal(): void {
    const res = history.undo()
    if (!res) {
      notify('没有可撤销的操作', 'info')
      return
    }
    applySnapshotLocally(res.snapshot)
    syncHistoryFlags()
    notify(`已撤销: ${res.undoneMessage}`, 'info')
  }

  function redoLocal(): void {
    const res = history.redo()
    if (!res) {
      notify('没有可重做的操作', 'info')
      return
    }
    applySnapshotLocally(res.snapshot)
    syncHistoryFlags()
    notify(`已重做: ${res.redoneMessage}`, 'info')
  }

  function acceptAndNextPrelabel(): void {
    const boxes = frameBoxes.value
    const pending = boxes.filter((b) => !b.reviewState || b.reviewState === 'pending')
    const currentSel = state.selectedTrackIds[0]
    const target =
      (currentSel ? pending.find((b) => b.trackId === currentSel) : undefined) ?? pending[0]
    if (!target) {
      notify('当前帧所有预标注已确认完毕，按 Ctrl+Enter 提交并跳至下一帧', 'success')
      return
    }
    const ok = applyLocalOps(
      [
        {
          op: 'REVIEW_PRELABEL_TRACK',
          trackId: target.trackId,
          decision: 'accepted',
          actorId: state.actorId,
        },
      ],
      `接受预标注 (${target.trackId})`,
    )
    if (!ok) return
    // Automatically advance selection to next remaining pending track
    const remaining = frameBoxes.value.filter((b) => !b.reviewState || b.reviewState === 'pending')
    state.selectedTrackIds = remaining.length > 0 ? [remaining[0].trackId] : []
  }

  function openRejectPicker(trackId?: string): void {
    if (state.userRole === 'qa_reviewer') {
      notify('质检模式下请使用右侧「驳回返修」面板', 'info')
      return
    }
    const tid = trackId ?? state.selectedTrackIds[0]
    if (!tid) {
      notify('请先选中一个目标框再执行拒绝 (X)', 'info')
      return
    }
    state.rejectPickerTrackId = tid
  }

  function rejectPrelabelWithReason(trackId: string, reasonCode: string): boolean {
    const trimmed = reasonCode.trim()
    if (!trimmed) {
      notify('拒绝预标注必须选择原因码', 'error')
      return false
    }
    const ok = applyLocalOps(
      [
        {
          op: 'REVIEW_PRELABEL_TRACK',
          trackId,
          decision: 'rejected',
          actorId: state.actorId,
          reasonCode: trimmed,
        },
      ],
      `拒绝预标注 (${trackId} · ${trimmed})`,
    )
    state.rejectPickerTrackId = null
    if (ok) {
      const remaining = frameBoxes.value.filter(
        (b) => !b.reviewState || b.reviewState === 'pending',
      )
      state.selectedTrackIds = remaining.length > 0 ? [remaining[0].trackId] : []
    }
    return ok
  }

  function setSelectedCategoryByIndex(index: number): void {
    const ws = state.workspace
    const box = selectedPrimaryBox.value
    if (!ws || !box) return
    const cats = Object.values(ws.ontology.categories)
    const rule = cats[index]
    if (!rule) return
    applyLocalOps(
      [
        {
          op: 'UPDATE_TRACK_META',
          trackId: box.trackId,
          category: rule.category,
          canonicalSize: [...rule.defaultSize],
        },
      ],
      `快捷修改类别 ${box.trackId} → ${rule.displayName}`,
    )
  }

  async function submitFrameAndNext(): Promise<void> {
    const ws = state.workspace
    if (!ws) return
    await flushPendingOps({ message: `锁定并提交第 ${ws.frameIdx + 1} 帧` })
    state.lockedFrames[`${ws.clip.clipId}:${ws.frameIdx}`] = true
    const total = ws.clip.timeline.length
    if (total > 1) {
      const nextIdx = (ws.frameIdx + 1) % total
      await setFrame(nextIdx)
      notify(`已锁定 F${ws.frameIdx} 并切换至 F${nextIdx + 1} / ${total}`, 'success')
    } else {
      notify(`当前帧已锁定并同步至服务端`, 'success')
    }
  }

  function setSelectedTracks(ids: readonly string[]): void {
    state.selectedTrackIds = [...ids]
  }

  async function claimCurrentTask(): Promise<void> {
    const task = state.workspace?.task
    if (!task) {
      notify('当前样本已自动放行或无待办任务', 'info')
      return
    }
    try {
      await client.claimTask(task.taskId, state.actorId)
      await refreshBootstrap()
      await loadClipWorkspace(state.activeClipId, `work/${task.taskId}`, state.frameIdx)
      notify(`已成功领取任务租约 (${task.taskId})`, 'success')
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), 'error')
    }
  }

  async function commitOps(
    ops: CommandOp[],
    options: { submitForReview?: boolean; message?: string } = {},
  ): Promise<boolean> {
    const ws = state.workspace
    if (!ws?.task) {
      notify('当前样本没有关联可编辑任务（可能已归档或属于自监督流）', 'error')
      return false
    }
    try {
      // Auto-claim lease if still queued or rejected_rework
      if (ws.task.status === 'queued' || ws.task.status === 'rejected_rework') {
        await client.claimTask(ws.task.taskId, state.actorId)
      }
      const activeDurationMsDelta = consumeActiveDurationDeltaMs()
      const res = await client.submitTaskOps({
        taskId: ws.task.taskId,
        actorId: state.actorId,
        baseCommitHash: ws.task.headCommitHash,
        ops,
        submitForReview: options.submitForReview,
        activeDurationMsDelta,
        message: options.message,
      })
      await refreshBootstrap()
      await loadClipWorkspace(state.activeClipId, `work/${ws.task.taskId}`, state.frameIdx)
      notify(
        options.submitForReview
          ? `二次门禁校验通过，已提交 QA 复核 (${res.commit.commitHash.slice(0, 8)})`
          : `增量 Commit 已保存并通过二次门禁扫描 (剩余 Blocker=${res.gateReport.metrics.unresolvedBlockerCount})`,
        'success',
      )
      return true
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), 'error')
      return false
    }
  }

  async function applyIssueSuggestedFix(issue: ResidualIssue): Promise<void> {
    const ops: CommandOp[] = [...(issue.suggestedOps ?? [])]
    const alreadyResolves = ops.some(
      (o) => o.op === 'RESOLVE_RESIDUAL_ISSUE' && o.issueId === issue.issueId,
    )
    if (!alreadyResolves) {
      ops.push({
        op: 'RESOLVE_RESIDUAL_ISSUE',
        issueId: issue.issueId,
        resolution: {
          status: issue.suggestedOps?.length ? 'fixed' : 'accepted_ai',
          actorId: state.actorId,
          reasonCode: 'HITL_ONE_CLICK_RESOLVE',
          resolvedAtMs: Date.now(),
        },
      })
    }
    await commitOps(ops, { message: `采纳残差修复 [${issue.ruleCode}] -> ${issue.targetRef.id}` })
  }

  async function autoFitSelectedBox(): Promise<void> {
    const box = selectedPrimaryBox.value
    const cloud = state.pointCloud
    const ws = state.workspace
    if (!box || !cloud || !ws) {
      notify('请先在 3D 视口选中一个目标框', 'info')
      return
    }
    const fitted = autoFitBoxToPoints(cloud, {
      id: box.trackId,
      category: box.category,
      center: box.center,
      size: box.size,
      yaw: box.yaw,
    })
    await commitOps(
      [
        {
          op: 'UPSERT_TRACK_KEYFRAME',
          trackId: box.trackId,
          category: box.category,
          keyframe: {
            timestampMs: ws.frameRef.timestampMs,
            poseWorld: { position: fitted.center, yaw: fitted.yaw },
            size: fitted.size,
            attributes: box.attributes,
            source: 'human_edit',
            confidence: 1.0,
          },
        },
      ],
      { message: `PCA 点云自动贴合拟合 (${box.trackId})` },
    )
  }

  async function addNewTrackInFrontOfEgo(category = 'vehicle.car'): Promise<void> {
    const ws = state.workspace
    if (!ws) return
    const rule = ws.ontology.categories[category] ?? ws.ontology.categories['vehicle.car']
    const egoX = ws.frameRef.egoPoseWorld.position[0]
    const trackId = `trk-human-${Date.now().toString(36).slice(-4)}`
    await commitOps(
      [
        {
          op: 'UPSERT_TRACK_KEYFRAME',
          trackId,
          category: rule.category,
          keyframe: {
            timestampMs: ws.frameRef.timestampMs,
            poseWorld: {
              position: [Number((egoX + 12).toFixed(2)), 0, Number((rule.defaultSize[2] * 0.5).toFixed(2))],
              yaw: 0,
            },
            size: [...rule.defaultSize],
            attributes: {},
            source: 'human_edit',
            confidence: 1.0,
          },
        },
      ],
      { message: `新增 4D 目标轨迹 ${trackId} (${rule.displayName})` },
    )
    state.selectedTrackIds = [trackId]
  }

  async function clusterCreateBoxAt(seedPoint?: Vec3): Promise<void> {
    const ws = state.workspace
    const cloud = state.pointCloud
    if (!ws || !cloud) {
      notify('当前帧尚未加载点云', 'info')
      return
    }
    const ego = ws.frameRef.egoPoseWorld.position
    const targetSeed: Vec3 = seedPoint ?? [ego[0] + 12, ego[1], ego[2] + 0.8]
    const fitted = clusterAndFitBoxAtPoint(cloud, targetSeed, {
      groundPlane: ws.snapshot.world.staticEnv.groundPlane,
    })
    if (!fitted) {
      notify('点击区域附近未检测到足够非地面聚类点（需 ≥ 5 点）', 'info')
      return
    }
    const trackId = `trk-cluster-${Date.now().toString(36).slice(-4)}`
    await commitOps(
      [
        {
          op: 'UPSERT_TRACK_KEYFRAME',
          trackId,
          category: fitted.box.category,
          keyframe: {
            timestampMs: ws.frameRef.timestampMs,
            poseWorld: { position: fitted.box.center, yaw: fitted.box.yaw },
            size: fitted.box.size,
            attributes: {},
            source: 'human_edit',
            confidence: 0.95,
            observedPoints: fitted.clusterPointCount,
          },
        },
      ],
      {
        message: `1-Click 点云聚类生框 ${trackId} (${fitted.clusterPointCount} pts, ${fitted.elapsedMs}ms)`,
      },
    )
    state.selectedTrackIds = [trackId]
  }

  async function propagateSelectedTrackForward(): Promise<void> {
    const ws = state.workspace
    const box = selectedPrimaryBox.value
    if (!ws || !box) {
      notify('请先选中一条 4D 目标轨迹再执行跨帧传播', 'info')
      return
    }
    const plan = planTrackPropagationOps(ws.clip, ws.snapshot, {
      trackId: box.trackId,
      sourceTimestampMs: ws.frameRef.timestampMs,
    })
    if (plan.ops.length === 0) {
      notify('当前已是该 Clip 最后一帧，无需向后传播', 'info')
      return
    }
    await commitOps(plan.ops, {
      message: `4D 跨帧预测传播 (${box.trackId} → 后续 ${plan.propagatedFrames} 帧)`,
    })
  }

  function exportActiveClipOpenLabel(): OpenLabelDocument | null {
    const ws = state.workspace
    if (!ws) return null
    const doc = exportClipToOpenLabel(ws.clip, ws.snapshot, ws.commit)
    if (typeof window !== 'undefined' && typeof Blob !== 'undefined') {
      const blob = new Blob([JSON.stringify(doc, null, 2)], { type: 'application/json' })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `${ws.clip.clipId}.openlabel.json`
      a.click()
      URL.revokeObjectURL(url)
      notify(
        `已导出 ASAM OpenLABEL 1.0 (${Object.keys(doc.openlabel.objects).length} 目标 / ${Object.keys(doc.openlabel.frames).length} 帧)`,
        'success',
      )
    }
    return doc
  }

  async function saveVlaSegment(segment: InstructionSegment): Promise<void> {
    await commitOps(
      [
        {
          op: 'UPSERT_VLA_SEGMENT',
          segment: {
            ...segment,
            source: 'human_verified',
            confidence: 1.0,
          },
        },
      ],
      { message: `更新 VLA 指令—动作对齐 (${segment.segmentId})` },
    )
  }

  async function arbitrateCurrentTask(
    verdict: 'approve' | 'reject',
    comment: string,
    reasonCode?: string,
  ): Promise<void> {
    const task = state.workspace?.task
    if (!task) return
    try {
      const activeDurationMsDelta = consumeActiveDurationDeltaMs()
      await client.reviewTask({
        taskId: task.taskId,
        reviewerId: state.actorId,
        verdict,
        reasonCode,
        comment,
        activeDurationMsDelta,
      })
      await refreshBootstrap()
      const targetBranch = verdict === 'approve' ? 'verified/main' : `work/${task.taskId}`
      await loadClipWorkspace(state.activeClipId, targetBranch, state.frameIdx)
      notify(
        verdict === 'approve'
          ? `QA 仲裁通过！已合入 verified/main 真值分支`
          : `QA 已驳回并开启第 ${task.attempt + 1} 轮返修 Attempt`,
        verdict === 'approve' ? 'success' : 'info',
      )
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), 'error')
    }
  }

  async function triagePrelabelTrack(
    trackId: string,
    decision: 'accepted' | 'rejected',
    reasonCode?: string,
  ): Promise<void> {
    await commitOps(
      [
        {
          op: 'REVIEW_PRELABEL_TRACK',
          trackId,
          decision,
          actorId: state.actorId,
          reasonCode:
            decision === 'rejected' ? (reasonCode ?? 'PRELABEL_FALSE_POSITIVE') : undefined,
        },
      ],
      {
        message:
          decision === 'accepted'
            ? `接受预标注轨迹 (${trackId})`
            : `拒绝预标注误检轨迹 (${trackId})`,
      },
    )
  }

  async function triggerPrelabel(clipId = state.activeClipId, modelId?: string): Promise<void> {
    try {
      const res = await client.runPrelabel(clipId, modelId)
      await refreshBootstrap()
      await loadClipWorkspace(clipId, res.commit.branch, state.frameIdx)
      notify(
        `已完成预标注 (${res.commit.provenance.actorId})，门禁结论: ${res.gateReport.decision}`,
        'success',
      )
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), 'error')
    }
  }

  async function runFeedbackRetrain(): Promise<void> {
    try {
      const { batch, newModel, bootstrap } = await client.runFeedbackRetrain()
      state.bootstrap = bootstrap
      notify(
        `回流再训完成：已注册 ${newModel.modelId} (mAP=${newModel.evalMetrics.mAP_3D})，差量: 接受 ${batch.summary.accepted} / 修改 ${batch.summary.modified} / 拒绝 ${batch.summary.rejected}`,
        'success',
      )
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), 'error')
    }
  }

  async function runLakeCurationQuery(queryText: string, tags: string[]): Promise<void> {
    try {
      await client.runCurationFunnel({
        boostQueryText: queryText,
        boostTags: tags,
      })
      await refreshBootstrap()
      notify('已完成 L1.5 主动学习与 VLM 语义检索重分流', 'success')
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), 'error')
    }
  }

  async function publishDatasetRelease(
    versionTag: string,
    includeSynthetic: boolean,
  ): Promise<void> {
    try {
      const rel = await client.createRelease({ versionTag, includeSynthetic })
      await refreshBootstrap()
      notify(
        `数据集 ${rel.versionTag} 发布成功！四元组锁定 ${rel.dataCard.totalLabeledClips} 段 + 自监督 ${rel.dataCard.totalSelfSupervisedClips} 段`,
        'success',
      )
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), 'error')
    }
  }

  async function triggerEvalFailureSlice(slice: EvalFailureSlice): Promise<void> {
    try {
      const { feedback, bootstrap } = await client.submitEvalFeedback(slice)
      state.bootstrap = bootstrap
      notify(
        `双闭环已触发：快闭环从存量湖自动提权补标 ${feedback.fastLoopPromotedClipIds.length} 段；慢闭环已生成 OTA 触发器 ${feedback.slowLoopFleetTrigger.version}`,
        'success',
      )
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), 'error')
    }
  }

  async function resetAllDemoData(): Promise<void> {
    state.bootstrap = await client.resetDemo()
    await loadClipWorkspace('clip-urban-000970', undefined, 0)
    notify('已重置五层平台演示种子数据', 'info')
  }

  return {
    state,
    frameBoxes,
    trajectories,
    openIssues,
    issueTrackIds,
    selectedPrimaryBox,
    notify,
    initialize,
    loadClipWorkspace,
    setFrame,
    ensureFrameOccupancy,
    togglePlayback,
    setRole,
    toggleTheme,
    setSelectedTracks,
    applyLocalOps,
    flushPendingOps,
    undoLocal,
    redoLocal,
    acceptAndNextPrelabel,
    openRejectPicker,
    rejectPrelabelWithReason,
    setSelectedCategoryByIndex,
    submitFrameAndNext,
    claimCurrentTask,
    commitOps,
    applyIssueSuggestedFix,
    autoFitSelectedBox,
    addNewTrackInFrontOfEgo,
    clusterCreateBoxAt,
    propagateSelectedTrackForward,
    exportActiveClipOpenLabel,
    saveVlaSegment,
    triagePrelabelTrack,
    triggerPrelabel,
    runFeedbackRetrain,
    arbitrateCurrentTask,
    runLakeCurationQuery,
    publishDatasetRelease,
    triggerEvalFailureSlice,
    resetAllDemoData,
  }
}
