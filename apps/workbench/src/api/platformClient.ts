import {
  PlatformOrchestrator,
  createSeededOrchestrator,
  materializeFrameBoxes,
  type AnnotationCommit,
  type ClipCostLedger,
  type ClipManifest,
  type CommandOp,
  type CoreLoopMetrics,
  type DatasetRelease,
  type EvalFailureSlice,
  type FleetTriggerRule,
  type FlywheelFeedbackResult,
  type GateReport,
  type ModelRegistryEntry,
  type OccupancyVoxel,
  type OntologySpec,
  type PlatformOverviewMetrics,
  type PrelabelFeedbackBatch,
  type SceneFlowVector,
  type TimelineFrameRef,
  type TransformRunAudit,
  type WorkTask,
  type AnnotationSnapshot,
} from '@label-platform/kernel'
import type { OrientedBox3D, PointCloudData } from '@label-platform/pointcloud-io'
import { sharedPointCloudWorker } from '../workers/pointCloudWorkerClient'

export interface BootstrapPayload {
  metrics: PlatformOverviewMetrics
  coreMetrics: CoreLoopMetrics
  ontology: OntologySpec
  models: ModelRegistryEntry[]
  clips: ClipManifest[]
  tasks: WorkTask[]
  releases: DatasetRelease[]
  fleetTriggers: FleetTriggerRule[]
  feedbackBatches: PrelabelFeedbackBatch[]
  audits: TransformRunAudit[]
}

export interface WorkspaceBundle {
  clip: ClipManifest
  ontology: OntologySpec
  branches: Record<string, string>
  activeCommitHash: string
  commit?: AnnotationCommit
  snapshot: AnnotationSnapshot
  gateReport: GateReport
  task?: WorkTask
  frameIdx: number
  frameRef: TimelineFrameRef
  derived: {
    occupancy: { voxels: OccupancyVoxel[]; payloadCasHash: string }
    sceneFlow: SceneFlowVector[]
  }
  costLedger?: ClipCostLedger
}

/**
 * Isomorphic Dual-Mode Platform Client:
 *  - Attempts to connect to `apps/server` (`/api/*` backed by `node:sqlite` + SHA-256 CAS).
 *  - Automatically falls back to in-browser `PlatformOrchestrator` when running standalone
 *    (e.g., `pnpm dev` or static preview without starting the Node server).
 */
export class PlatformApiClient {
  backendMode: 'remote_sqlite_cas' | 'local_isomorphic' = 'local_isomorphic'
  private localOrch: PlatformOrchestrator = createSeededOrchestrator()

  async init(): Promise<BootstrapPayload> {
    try {
      const health = await fetch('/api/health')
      if (health.ok) {
        const boot = await fetch('/api/bootstrap')
        if (boot.ok) {
          this.backendMode = 'remote_sqlite_cas'
          return (await boot.json()) as BootstrapPayload
        }
      }
    } catch {
      // Server not running; fall back cleanly to local isomorphic kernel
    }
    this.backendMode = 'local_isomorphic'
    return this.buildLocalBootstrap()
  }

  async fetchBootstrap(): Promise<BootstrapPayload> {
    if (this.backendMode === 'remote_sqlite_cas') {
      const res = await fetch('/api/bootstrap')
      if (res.ok) return (await res.json()) as BootstrapPayload
    }
    return this.buildLocalBootstrap()
  }

  async resetDemo(): Promise<BootstrapPayload> {
    if (this.backendMode === 'remote_sqlite_cas') {
      const res = await fetch('/api/reset-demo', { method: 'POST' })
      if (res.ok) return (await res.json()) as BootstrapPayload
    }
    this.localOrch = createSeededOrchestrator()
    return this.buildLocalBootstrap()
  }

  async runCurationFunnel(params: {
    boostQueryText?: string
    boostTags?: string[]
    threshold?: number
  }): Promise<{ clips: ClipManifest[]; metrics: PlatformOverviewMetrics }> {
    if (this.backendMode === 'remote_sqlite_cas') {
      const res = await fetch('/api/curation/funnel', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(params),
      })
      if (!res.ok) throw new Error((await res.json()).message ?? 'Curation failed')
      return await res.json()
    }
    const clips = this.localOrch.runCurationFunnel(params)
    return { clips, metrics: this.localOrch.getOverviewMetrics() }
  }

  async fetchWorkspace(
    clipId: string,
    branch?: string,
    frameIdx = 0,
  ): Promise<WorkspaceBundle> {
    if (this.backendMode === 'remote_sqlite_cas') {
      const qs = new URLSearchParams({ frameIdx: String(frameIdx) })
      if (branch) qs.set('branch', branch)
      const res = await fetch(`/api/clips/${encodeURIComponent(clipId)}/workspace?${qs}`)
      if (!res.ok) throw new Error((await res.json()).message ?? 'Workspace load failed')
      return (await res.json()) as WorkspaceBundle
    }
    return this.localOrch.getClipWorkspaceBundle(clipId, branch, frameIdx)
  }

  async fetchClipCommits(
    clipId: string,
  ): Promise<{ clipId: string; branches: Record<string, string>; commits: AnnotationCommit[] }> {
    if (this.backendMode === 'remote_sqlite_cas') {
      const res = await fetch(`/api/clips/${encodeURIComponent(clipId)}/commits`)
      if (!res.ok) throw new Error((await res.json()).message ?? 'Commits load failed')
      return await res.json()
    }
    return {
      clipId,
      branches: this.localOrch.getClipBranches(clipId),
      commits: this.localOrch.listClipCommits(clipId),
    }
  }

  async claimTask(taskId: string, assigneeId: string): Promise<WorkTask> {
    if (this.backendMode === 'remote_sqlite_cas') {
      const res = await fetch(`/api/tasks/${encodeURIComponent(taskId)}/claim`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ assigneeId }),
      })
      const payload = await res.json()
      if (!res.ok) throw new Error(payload.message ?? 'Claim failed')
      return payload.task as WorkTask
    }
    return this.localOrch.claimTask(taskId, assigneeId)
  }

  async submitTaskOps(params: {
    taskId: string
    actorId: string
    baseCommitHash: string
    ops: CommandOp[]
    submitForReview?: boolean
    activeDurationMsDelta?: number
    message?: string
  }): Promise<{ commit: AnnotationCommit; gateReport: GateReport; task: WorkTask }> {
    if (this.backendMode === 'remote_sqlite_cas') {
      const res = await fetch(`/api/tasks/${encodeURIComponent(params.taskId)}/ops`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(params),
      })
      const payload = await res.json()
      if (!res.ok) throw new Error(payload.message ?? 'Submit ops failed')
      return payload
    }
    return this.localOrch.submitTaskOps(params)
  }

  async reviewTask(params: {
    taskId: string
    reviewerId: string
    verdict: 'approve' | 'reject'
    reasonCode?: string
    comment: string
    activeDurationMsDelta?: number
  }): Promise<{ task: WorkTask; metrics: PlatformOverviewMetrics }> {
    if (this.backendMode === 'remote_sqlite_cas') {
      const res = await fetch(`/api/tasks/${encodeURIComponent(params.taskId)}/review`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(params),
      })
      const payload = await res.json()
      if (!res.ok) throw new Error(payload.message ?? 'Review failed')
      return payload
    }
    const task = this.localOrch.reviewTask(params)
    return { task, metrics: this.localOrch.getOverviewMetrics() }
  }

  async runPrelabel(
    clipId: string,
    modelId?: string,
  ): Promise<{ commit: AnnotationCommit; gateReport: GateReport; spawnedTask?: WorkTask }> {
    if (this.backendMode === 'remote_sqlite_cas') {
      const res = await fetch(`/api/clips/${encodeURIComponent(clipId)}/prelabel`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ modelId }),
      })
      const payload = await res.json()
      if (!res.ok) throw new Error(payload.message ?? 'Prelabel run failed')
      return payload
    }
    return this.localOrch.runPrelabelForClip(clipId, modelId)
  }

  async runFeedbackRetrain(): Promise<{
    batch: PrelabelFeedbackBatch
    newModel: ModelRegistryEntry
    bootstrap: BootstrapPayload
  }> {
    if (this.backendMode === 'remote_sqlite_cas') {
      const res = await fetch('/api/flywheel/retrain-prelabel', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      })
      const payload = await res.json()
      if (!res.ok) throw new Error(payload.message ?? 'Feedback retrain failed')
      return payload
    }
    const { batch, newModel } = this.localOrch.runFeedbackRetrainFromDiffs()
    return { batch, newModel, bootstrap: this.buildLocalBootstrap() }
  }

  async createRelease(params: {
    versionTag: string
    includeSynthetic: boolean
  }): Promise<DatasetRelease> {
    if (this.backendMode === 'remote_sqlite_cas') {
      const res = await fetch('/api/releases', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(params),
      })
      const payload = await res.json()
      if (!res.ok) throw new Error(payload.message ?? 'Create release failed')
      return payload.release as DatasetRelease
    }
    return this.localOrch.createDatasetRelease(params)
  }

  async submitEvalFeedback(
    slice: EvalFailureSlice,
  ): Promise<{ feedback: FlywheelFeedbackResult; bootstrap: BootstrapPayload }> {
    if (this.backendMode === 'remote_sqlite_cas') {
      const res = await fetch('/api/flywheel/eval-feedback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(slice),
      })
      const payload = await res.json()
      if (!res.ok) throw new Error(payload.message ?? 'Flywheel feedback failed')
      return payload
    }
    const feedback = this.localOrch.submitEvalFailureSlice(slice)
    return { feedback, bootstrap: this.buildLocalBootstrap() }
  }

  /**
   * Load real `.pcd` / `.bin` frame off the main thread via Web Worker (zero-copy Transferable
   * ArrayBuffer + 2D CSR spatial grid), or synthesize a deterministic Z-up LiDAR scan off-thread.
   */
  async loadFramePointCloud(bundle: WorkspaceBundle): Promise<PointCloudData> {
    const uri = bundle.frameRef.lidarUri
    if (uri && (uri.endsWith('.pcd') || uri.endsWith('.bin'))) {
      try {
        const parsed = await sharedPointCloudWorker.fetchAndParse(uri)
        if (parsed.count > 100) {
          return parsed
        }
      } catch {
        // Fall through to deterministic procedural LiDAR synthesis
      }
    }

    const boxes = materializeFrameBoxes(bundle.snapshot.world, bundle.frameRef.timestampMs)
    const oriented: OrientedBox3D[] = boxes.map((b) => ({
      id: b.trackId,
      category: b.category,
      center: b.center,
      size: b.size,
      yaw: b.yaw,
    }))
    const seedKey = `${bundle.clip.clipId}@${bundle.frameIdx}`
    let hash = 2166136261
    for (let i = 0; i < seedKey.length; i++) {
      hash ^= seedKey.charCodeAt(i)
      hash = Math.imul(hash, 16777619)
    }
    const cacheKey = `synth:${bundle.clip.clipId}:${bundle.activeCommitHash}:${bundle.frameIdx}`
    return sharedPointCloudWorker.synthesize({
      cacheKey,
      seed: hash >>> 0,
      egoOffset: bundle.frameRef.egoPoseWorld.position,
      boxes: oriented,
    })
  }

  /** Warm adjacent frame in Worker LRU cache without blocking the current frame. */
  prefetchFramePointCloud(bundle: WorkspaceBundle, targetFrameIdx: number): void {
    const total = bundle.clip.timeline.length
    if (total <= 1) return
    const clamped = ((targetFrameIdx % total) + total) % total
    const frameRef = bundle.clip.timeline[clamped]
    if (!frameRef) return
    const nextBundle: WorkspaceBundle = {
      ...bundle,
      frameIdx: clamped,
      frameRef,
    }
    void this.loadFramePointCloud(nextBundle).catch(() => {
      // Best-effort prefetch
    })
  }

  private buildLocalBootstrap(): BootstrapPayload {
    return {
      metrics: this.localOrch.getOverviewMetrics(),
      coreMetrics: this.localOrch.getCoreLoopMetrics(),
      ontology: this.localOrch.getActiveOntology(),
      models: this.localOrch.listModels(),
      clips: this.localOrch.listClips(),
      tasks: this.localOrch.listTasks(),
      releases: this.localOrch.listReleases(),
      fleetTriggers: this.localOrch.listFleetTriggers(),
      feedbackBatches: this.localOrch.listFeedbackBatches(),
      audits: this.localOrch.listAudits(40),
    }
  }
}
