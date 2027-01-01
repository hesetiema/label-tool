import { buildAntiLeakageDatasetRelease } from './datasetRelease.ts'
import { deriveOccupancyForFrame, deriveSceneFlowForFrame } from './derivation.ts'
import { evaluateQualityGate } from './gateEngine.ts'
import { hashPayload } from './hash.ts'
import { curateAndRouteClips, evaluateSensorHealthGate } from './ingestAndCuration.ts'
import { computeSnapshotConsistency, extractCorrectionDiff } from './metrics.ts'
import { DEFAULT_ONTOLOGY_V2_1 } from './ontology.ts'
import type {
  AnnotationCommit,
  AnnotationSnapshot,
  ClipCostLedger,
  ClipManifest,
  CommandOp,
  CoreLoopMetrics,
  DatasetRelease,
  EvalFailureSlice,
  FleetTriggerRule,
  FlywheelFeedbackResult,
  GateReport,
  ModelRegistryEntry,
  OntologySpec,
  PrelabelFeedbackBatch,
  TransformRunAudit,
  WorkSkill,
  WorkTask,
} from './schema.ts'
import { applyCommandOps, cloneSnapshot, createEmptySnapshot, threeWayMergeOps } from './world4d.ts'

export interface PlatformPersistentState {
  ontologies: Record<string, OntologySpec>
  activeOntologyVersion: string
  models: Record<string, ModelRegistryEntry>
  clips: Record<string, ClipManifest>
  commits: Record<string, AnnotationCommit>
  snapshotsByCommit: Record<string, AnnotationSnapshot>
  /** clipId -> branchName -> commitHash */
  branches: Record<string, Record<string, string>>
  gateReports: Record<string, GateReport>
  tasks: Record<string, WorkTask>
  releases: Record<string, DatasetRelease>
  fleetTriggers: Record<string, FleetTriggerRule>
  feedbackBatches: Record<string, PrelabelFeedbackBatch>
  costLedgers: Record<string, ClipCostLedger>
  audits: TransformRunAudit[]
}

export interface PlatformOverviewMetrics {
  totalClips: number
  healthyClips: number
  quarantinedClips: number
  labeledPoolClips: number
  selfSupervisedClips: number
  verifiedClips: number
  autoApprovedClips: number
  autoPassRate: number
  openTasks: number
  reworkRate: number
  totalGpuCostUsd: number
  totalHumanCostUsd: number
  avgCostPerVerifiedClipUsd: number
  releasesCount: number
  activeFleetTriggersCount: number
}

export class PlatformOrchestrator {
  private state: PlatformPersistentState

  constructor(initial?: Partial<PlatformPersistentState>) {
    this.state = {
      ontologies: initial?.ontologies ?? {
        [DEFAULT_ONTOLOGY_V2_1.version]: DEFAULT_ONTOLOGY_V2_1,
      },
      activeOntologyVersion: initial?.activeOntologyVersion ?? DEFAULT_ONTOLOGY_V2_1.version,
      models: initial?.models ?? {},
      clips: initial?.clips ?? {},
      commits: initial?.commits ?? {},
      snapshotsByCommit: initial?.snapshotsByCommit ?? {},
      branches: initial?.branches ?? {},
      gateReports: initial?.gateReports ?? {},
      tasks: initial?.tasks ?? {},
      releases: initial?.releases ?? {},
      fleetTriggers: initial?.fleetTriggers ?? {},
      feedbackBatches: initial?.feedbackBatches ?? {},
      costLedgers: initial?.costLedgers ?? {},
      audits: initial?.audits ?? [],
    }
  }

  exportState(): PlatformPersistentState {
    return JSON.parse(JSON.stringify(this.state)) as PlatformPersistentState
  }

  hydrateState(next: PlatformPersistentState): void {
    this.state = JSON.parse(JSON.stringify(next)) as PlatformPersistentState
  }

  getActiveOntology(): OntologySpec {
    return this.state.ontologies[this.state.activeOntologyVersion] ?? DEFAULT_ONTOLOGY_V2_1
  }

  registerOntology(spec: OntologySpec): OntologySpec {
    if (this.state.ontologies[spec.version]) {
      throw new Error(`Ontology version ${spec.version} is immutable and already published`)
    }
    this.state.ontologies[spec.version] = spec
    return spec
  }

  registerModel(entry: ModelRegistryEntry): void {
    if (this.state.models[entry.modelId]) {
      throw new Error(`Model ${entry.modelId} is immutable in ModelRegistry`)
    }
    this.state.models[entry.modelId] = entry
  }

  listModels(): ModelRegistryEntry[] {
    return Object.values(this.state.models)
  }

  listClips(): ClipManifest[] {
    return Object.values(this.state.clips)
  }

  getClip(clipId: string): ClipManifest | undefined {
    return this.state.clips[clipId]
  }

  listTasks(): WorkTask[] {
    return Object.values(this.state.tasks).sort((a, b) => a.taskId.localeCompare(b.taskId))
  }

  getTask(taskId: string): WorkTask | undefined {
    return this.state.tasks[taskId]
  }

  listReleases(): DatasetRelease[] {
    return Object.values(this.state.releases).sort((a, b) => b.createdAtMs - a.createdAtMs)
  }

  listFleetTriggers(): FleetTriggerRule[] {
    return Object.values(this.state.fleetTriggers).sort((a, b) => b.createdAtMs - a.createdAtMs)
  }

  listFeedbackBatches(): PrelabelFeedbackBatch[] {
    return Object.values(this.state.feedbackBatches).sort((a, b) => b.createdAtMs - a.createdAtMs)
  }

  listAudits(limit = 50): TransformRunAudit[] {
    return [...this.state.audits].slice(-limit).reverse()
  }

  getAuditCount(): number {
    return this.state.audits.length
  }

  listAuditsSince(startIndex: number): TransformRunAudit[] {
    return this.state.audits.slice(Math.max(0, startIndex))
  }

  getCommit(commitHash: string): AnnotationCommit | undefined {
    return this.state.commits[commitHash]
  }

  getSnapshot(commitHash: string): AnnotationSnapshot | undefined {
    return this.state.snapshotsByCommit[commitHash]
  }

  getGateReport(reportId: string): GateReport | undefined {
    return this.state.gateReports[reportId]
  }

  listClipCommits(clipId: string): AnnotationCommit[] {
    return Object.values(this.state.commits)
      .filter((c) => c.clipId === clipId)
      .sort((a, b) => b.createdAtMs - a.createdAtMs)
  }

  getClipBranches(clipId: string): Record<string, string> {
    return { ...(this.state.branches[clipId] ?? {}) }
  }

  getCostLedger(clipId: string): ClipCostLedger | undefined {
    return this.state.costLedgers[clipId]
  }

  // ==========================================================================
  // L1 & L1.5: Ingest Health Fuse & Curation Funnel
  // ==========================================================================

  ingestClip(
    rawClip: Omit<ClipManifest, 'healthGate'> & {
      healthInput: Omit<ClipManifest['healthGate'], 'status' | 'reasons'>
    },
    nowMs = Date.now(),
    options: { deferCuration?: boolean } = {},
  ): ClipManifest {
    const healthGate = evaluateSensorHealthGate(rawClip.healthInput)
    const { healthInput: _unused, ...rest } = rawClip
    const manifest: ClipManifest = {
      ...rest,
      healthGate,
    }
    this.state.clips[manifest.clipId] = manifest
    this.state.costLedgers[manifest.clipId] = {
      clipId: manifest.clipId,
      ingestStorageCostUsd: 0.08,
      gpuReconstructCostUsd: 0,
      gpuPrelabelCostUsd: 0,
      humanResidualReviewCostUsd: 0,
      totalCostUsd: 0.08,
      humanMinutesSpent: 0,
      attributedMetricGainPct: 0,
    }

    this.recordAudit({
      stage: 'ingest_health',
      clipId: manifest.clipId,
      actorId: 'l1-ingest-gateway',
      inputRefs: [manifest.calibId],
      outputRefs: [manifest.healthGate.status],
      eventTimeMs: nowMs,
      summary: `Clip 接入健康门禁: ${manifest.healthGate.status} (${manifest.healthGate.reasons[0] ?? ''})`,
    })

    if (!options.deferCuration) {
      this.runCurationFunnel({}, nowMs)
    }
    return this.state.clips[manifest.clipId]
  }

  /** Batch O(N) ingestion: runs L1 health gate per clip and L1.5 LSH curation funnel once at the end. */
  ingestClipsBatch(
    rawClips: Array<
      Omit<ClipManifest, 'healthGate'> & {
        healthInput: Omit<ClipManifest['healthGate'], 'status' | 'reasons'>
      }
    >,
    nowMs = Date.now(),
  ): ClipManifest[] {
    for (const raw of rawClips) {
      this.ingestClip(raw, nowMs, { deferCuration: true })
    }
    this.runCurationFunnel({}, nowMs)
    return rawClips.map((r) => this.state.clips[r.clipId])
  }

  runCurationFunnel(
    options: { boostQueryText?: string; boostTags?: string[]; threshold?: number } = {},
    nowMs = Date.now(),
  ): ClipManifest[] {
    const allClips = Object.values(this.state.clips)
    const decisions = curateAndRouteClips(allClips, {
      labeledPoolScoreThreshold: options.threshold ?? 0.52,
      boostQueryText: options.boostQueryText,
      boostTags: options.boostTags,
    })

    for (const dec of decisions) {
      const clip = this.state.clips[dec.clipId]
      if (clip) {
        // Never downgrade a clip that already has verified annotations
        if (this.state.branches[clip.clipId]?.['verified/main'] && dec.route !== 'quarantined') {
          clip.curation = { ...dec, route: 'labeled_pool' }
        } else {
          clip.curation = dec
        }
      }
    }

    if (options.boostQueryText || (options.boostTags && options.boostTags.length > 0)) {
      this.recordAudit({
        stage: 'curation_funnel',
        actorId: 'l1.5-curation-engine',
        inputRefs: [options.boostQueryText ?? '', ...(options.boostTags ?? [])],
        outputRefs: decisions.filter((d) => d.route === 'labeled_pool').map((d) => d.clipId),
        eventTimeMs: nowMs,
        summary: `场景挖掘漏斗重排: 待精标池 ${decisions.filter((d) => d.route === 'labeled_pool').length} 段 / 自监督流 ${decisions.filter((d) => d.route === 'self_supervised_stream').length} 段`,
      })
    }

    return Object.values(this.state.clips)
  }

  // ==========================================================================
  // L2: On-Demand 4D Prelabel + Quality Gate + Confidence Routing
  // ==========================================================================

  runPrelabelAndGate(params: {
    clipId: string
    initialSnapshot: AnnotationSnapshot
    initialOps?: CommandOp[]
    teacherModelId?: string
    isGoldenSeed?: boolean
    nowMs?: number
  }): {
    commit: AnnotationCommit
    gateReport: GateReport
    spawnedTask?: WorkTask
  } {
    const now = params.nowMs ?? Date.now()
    const clip = this.state.clips[params.clipId]
    if (!clip) throw new Error(`Clip ${params.clipId} not found`)
    if (clip.healthGate.status !== 'healthy') {
      throw new Error(
        `Clip ${params.clipId} blocked by L1 Sensor Health Gate (${clip.healthGate.status})`,
      )
    }

    const ontology = this.getActiveOntology()
    const snap = cloneSnapshot({
      ...params.initialSnapshot,
      clipId: clip.clipId,
      ontologyVersion: ontology.version,
    })

    const ops = params.initialOps ?? []
    const finalSnap = ops.length > 0 ? applyCommandOps(snap, ops) : snap

    const reconstructCost =
      finalSnap.world.staticEnv.reconstructionLevel === '3dgs_scene' ? 1.45 : 0.28
    const prelabelCost = 0.42
    this.updateCost(clip.clipId, {
      gpuReconstructCostUsd: reconstructCost,
      gpuPrelabelCostUsd: prelabelCost,
    })

    const commitHash = hashPayload({
      clipId: clip.clipId,
      parentHashes: [],
      ontologyVersion: ontology.version,
      calibId: clip.calibId,
      snapshotDigest: hashPayload(finalSnap),
    })

    const gateReport = evaluateQualityGate({
      clip,
      snapshot: finalSnap,
      commitHash,
      ontology,
      evaluatedAtMs: now,
    })

    const commit: AnnotationCommit = {
      commitHash,
      parentHashes: [],
      branch: 'auto/prelabel',
      clipId: clip.clipId,
      ontologyVersion: ontology.version,
      calibId: clip.calibId,
      createdAtMs: now,
      ops,
      provenance: {
        actorType: params.isGoldenSeed ? 'human_reviewer' : 'teacher_model',
        actorId: params.teacherModelId ?? 'teacher-4d-occ-v3.4',
        prelabelRunId: `prelabel-run-${commitHash.slice(0, 8)}`,
      },
      gateReportId: gateReport.reportId,
      message: params.isGoldenSeed
        ? '黄金评测基准真值冻结入库'
        : `离线教师大模型 4D+VLA 联合预标 (${gateReport.decision})`,
    }

    this.state.commits[commitHash] = commit
    this.state.snapshotsByCommit[commitHash] = finalSnap
    this.state.gateReports[gateReport.reportId] = gateReport
    this.state.branches[clip.clipId] = {
      ...(this.state.branches[clip.clipId] ?? {}),
      'auto/prelabel': commitHash,
    }

    this.recordAudit({
      stage: 'prelabel_4d',
      clipId: clip.clipId,
      actorId: commit.provenance.actorId,
      inputRefs: [clip.calibId, ontology.version],
      outputRefs: [commitHash, gateReport.reportId],
      eventTimeMs: now,
      summary: `完成按需 4D 重建(${finalSnap.world.staticEnv.reconstructionLevel})与预标，门禁结论: ${gateReport.decision}`,
    })

    // Auto-Pass Bypass: High confidence & zero unresolved issues -> fast-forward to verified/main!
    if (gateReport.decision === 'AUTO_APPROVE' || params.isGoldenSeed) {
      this.state.branches[clip.clipId]['verified/main'] = commitHash
      return { commit, gateReport }
    }

    // Otherwise route residuals to HITL Task Queue with skill-based routing
    const openIssues = gateReport.residualIssues.filter(
      (i) => !i.resolution || i.resolution.status === 'open',
    )
    const needsVlaExpert = openIssues.some(
      (i) =>
        i.targetRef.domain === 'vla' ||
        i.targetRef.domain === 'cot' ||
        i.category === 'VLA_ACTION_SIGN_MISMATCH',
    )
    const skillRequired: WorkSkill = needsVlaExpert ? 'driving_expert_vla' : 'geometry_3d'
    const hasBlocker = openIssues.some((i) => i.severity === 'blocker')

    const taskId = `task-${clip.clipId}`
    // Re-running prelabel on a clip that already went through human review (e.g. after a
    // feedback-retrained teacher) reopens the SAME task record: carry over accumulated active
    // duration, reviewed frames and attempt/review history so the three core loop metrics
    // (effectiveSecPerFrame / reworkRate) never regress when the flywheel starts a new cycle.
    const priorTask = this.state.tasks[taskId]
    const task: WorkTask = {
      taskId,
      batchId: `batch-${new Date(now).toISOString().slice(0, 10)}`,
      clipId: clip.clipId,
      baseCommitHash: commitHash,
      headCommitHash: commitHash,
      skillRequired,
      status: 'queued',
      priority: hasBlocker ? 'p0_blocker' : 'p1_high',
      attempt: priorTask?.attempt ?? 1,
      isGoldenSeed: false,
      activeDurationMs: priorTask?.activeDurationMs ?? 0,
      framesReviewedCount: priorTask?.framesReviewedCount ?? clip.timeline.length,
      residualIssueCount: openIssues.length,
      slaDeadlineMs: now + 4 * 3600 * 1000,
      budgetUnits: Math.max(1, openIssues.length),
      reviewHistory: priorTask ? [...priorTask.reviewHistory] : [],
    }
    this.state.tasks[taskId] = task
    this.state.branches[clip.clipId][`work/${taskId}`] = commitHash

    return { commit, gateReport, spawnedTask: task }
  }

  // ==========================================================================
  // L2 & L5: Task Lease, Incremental Ops + Mandatory Re-Gate, QA Arbitration
  // ==========================================================================

  claimTask(taskId: string, assigneeId: string, ttlMs = 15 * 60 * 1000, nowMs = Date.now()): WorkTask {
    const task = this.state.tasks[taskId]
    if (!task) throw new Error(`Task ${taskId} not found`)
    if (task.status === 'approved') {
      throw new Error(`Task ${taskId} is already approved and closed`)
    }
    if (
      task.lease &&
      task.lease.assigneeId !== assigneeId &&
      task.lease.expiresAtMs > nowMs
    ) {
      throw new Error(
        `Task ${taskId} is currently leased by ${task.lease.assigneeId} until ${new Date(task.lease.expiresAtMs).toISOString()}`,
      )
    }

    task.lease = {
      assigneeId,
      leasedAtMs: nowMs,
      expiresAtMs: nowMs + ttlMs,
    }
    if (task.status === 'queued' || task.status === 'rejected_rework') {
      task.status = 'leased'
    }
    return task
  }

  submitTaskOps(params: {
    taskId: string
    actorId: string
    baseCommitHash: string
    ops: CommandOp[]
    submitForReview?: boolean
    activeDurationMsDelta?: number
    message?: string
    nowMs?: number
  }): {
    commit: AnnotationCommit
    gateReport: GateReport
    task: WorkTask
  } {
    const now = params.nowMs ?? Date.now()
    const task = this.state.tasks[params.taskId]
    if (!task) throw new Error(`Task ${params.taskId} not found`)
    if (
      task.lease &&
      task.lease.assigneeId !== params.actorId &&
      task.lease.expiresAtMs > now
    ) {
      throw new Error(`Lease mismatch: owned by ${task.lease.assigneeId}`)
    }

    const clip = this.state.clips[task.clipId]
    if (!clip) throw new Error(`Clip ${task.clipId} missing`)

    let effectiveOps = params.ops
    let parentHash = params.baseCommitHash

    // Optimistic concurrency: if head moved since client's baseCommitHash, attempt 3-way merge
    if (task.headCommitHash !== params.baseCommitHash) {
      const headCommit = this.state.commits[task.headCommitHash]
      if (!headCommit) throw new Error(`Head commit ${task.headCommitHash} not found`)
      const { conflicts } = threeWayMergeOps(headCommit.ops, params.ops)
      if (conflicts.length > 0) {
        throw new Error(
          `CONFLICT: Concurrent edit conflict on [${conflicts.map((c) => c.targetKey).join(', ')}]`,
        )
      }
      parentHash = task.headCommitHash
      effectiveOps = params.ops
    }

    const parentSnap = this.state.snapshotsByCommit[parentHash]
    if (!parentSnap) throw new Error(`Base snapshot ${parentHash} not found`)

    const nextSnap = applyCommandOps(parentSnap, effectiveOps)
    const ontology = this.getActiveOntology()
    const branchName = `work/${task.taskId}`

    const commitHash = hashPayload({
      clipId: clip.clipId,
      parentHashes: [parentHash],
      ops: effectiveOps,
      createdAtMs: now,
      actorId: params.actorId,
    })

    // Mandatory Re-Gate after human refinement!
    const gateReport = evaluateQualityGate({
      clip,
      snapshot: nextSnap,
      commitHash,
      ontology,
      evaluatedAtMs: now,
    })

    const openIssues = gateReport.residualIssues.filter(
      (i) => !i.resolution || i.resolution.status === 'open',
    )

    if (params.submitForReview && gateReport.metrics.unresolvedBlockerCount > 0) {
      throw new Error(
        `GATE_BLOCKED: 仍存在 ${gateReport.metrics.unresolvedBlockerCount} 项未解决的 Blocker 门禁违规，请先修复后再提审`,
      )
    }

    const commit: AnnotationCommit = {
      commitHash,
      parentHashes: [parentHash],
      branch: branchName,
      clipId: clip.clipId,
      ontologyVersion: ontology.version,
      calibId: clip.calibId,
      createdAtMs: now,
      ops: effectiveOps,
      provenance: {
        actorType: 'human_annotator',
        actorId: params.actorId,
        taskId: task.taskId,
        attempt: task.attempt,
      },
      gateReportId: gateReport.reportId,
      message: params.message ?? `HITL 残差精修提交 (${effectiveOps.length} ops)`,
    }

    this.state.commits[commitHash] = commit
    this.state.snapshotsByCommit[commitHash] = nextSnap
    this.state.gateReports[gateReport.reportId] = gateReport
    this.state.branches[clip.clipId][branchName] = commitHash

    task.headCommitHash = commitHash
    task.residualIssueCount = openIssues.length
    task.framesReviewedCount = Math.max(task.framesReviewedCount ?? 0, clip.timeline.length)
    const durationDelta =
      params.activeDurationMsDelta !== undefined && params.activeDurationMsDelta >= 0
        ? params.activeDurationMsDelta
        : Math.max(1500, effectiveOps.length * 2500)
    task.activeDurationMs = (task.activeDurationMs ?? 0) + durationDelta
    if (params.submitForReview) {
      task.status = 'submitted_for_review'
    } else if (task.status === 'queued' || task.status === 'rejected_rework') {
      task.status = 'leased'
    }

    this.updateCost(clip.clipId, {
      humanResidualReviewCostUsd: 0.35 * Math.max(1, effectiveOps.length),
      humanMinutesSpent: 1.5,
    })

    this.recordAudit({
      stage: 'hitl_commit',
      clipId: clip.clipId,
      actorId: params.actorId,
      inputRefs: [parentHash],
      outputRefs: [commitHash, gateReport.reportId],
      eventTimeMs: now,
      summary: `${commit.message}；二次门禁剩余未决问题 ${openIssues.length} 项 (Blocker=${gateReport.metrics.unresolvedBlockerCount})`,
    })

    return { commit, gateReport, task }
  }

  reviewTask(params: {
    taskId: string
    reviewerId: string
    verdict: 'approve' | 'reject'
    reasonCode?: string
    comment: string
    activeDurationMsDelta?: number
    nowMs?: number
  }): WorkTask {
    const now = params.nowMs ?? Date.now()
    const task = this.state.tasks[params.taskId]
    if (!task) throw new Error(`Task ${params.taskId} not found`)

    const clip = this.state.clips[task.clipId]!
    const headSnap = this.state.snapshotsByCommit[task.headCommitHash]
    const headCommit = this.state.commits[task.headCommitHash]
    if (!headSnap || !headCommit) throw new Error(`Task head commit missing`)

    task.framesReviewedCount = Math.max(task.framesReviewedCount ?? 0, clip.timeline.length)
    if (params.activeDurationMsDelta !== undefined && params.activeDurationMsDelta >= 0) {
      task.activeDurationMs = (task.activeDurationMs ?? 0) + params.activeDurationMsDelta
    }

    // Compute real consistency metrics against auto/prelabel snapshot
    const prelabelHash = this.state.branches[task.clipId]?.['auto/prelabel']
    const prelabelSnap = prelabelHash ? this.state.snapshotsByCommit[prelabelHash] : undefined
    const consistency = prelabelSnap
      ? computeSnapshotConsistency(
          prelabelSnap,
          headSnap,
          clip.timeline.map((f) => f.timestampMs),
        )
      : undefined
    if (consistency) {
      task.lastConsistency = consistency
    }

    let blindMatchScore: number | undefined
    if (task.isGoldenSeed && task.goldenExpectedTrackCount) {
      const actualCount = Object.keys(headSnap.world.dynamicTracks).length
      const diff = Math.abs(actualCount - task.goldenExpectedTrackCount)
      blindMatchScore = Number(
        Math.max(0, 1 - diff / Math.max(1, task.goldenExpectedTrackCount)).toFixed(3),
      )
    }

    if (params.verdict === 'reject') {
      task.reviewHistory.push({
        attempt: task.attempt,
        reviewerId: params.reviewerId,
        verdict: 'reject',
        reasonCode: params.reasonCode ?? 'QA_GEOMETRY_OR_ALIGNMENT_DEFECT',
        comment: params.comment,
        reviewedAtMs: now,
        blindMatchScore,
        consistencyScore: consistency?.consistencyScore,
      })
      task.attempt += 1
      task.status = 'rejected_rework'
      task.lease = undefined

      this.recordAudit({
        stage: 'qa_arbitration',
        clipId: task.clipId,
        actorId: params.reviewerId,
        inputRefs: [task.headCommitHash],
        outputRefs: [`attempt-${task.attempt}`],
        eventTimeMs: now,
        summary: `复核驳回 (${params.reasonCode ?? 'DEFECT'}): ${params.comment} -> 开启第 ${task.attempt} 轮返修`,
      })
      return task
    }

    // Before approving, enforce zero unresolved blockers in GateReport
    const finalGate = evaluateQualityGate({
      clip,
      snapshot: headSnap,
      commitHash: task.headCommitHash,
      ontology: this.getActiveOntology(),
      evaluatedAtMs: now,
    })
    if (finalGate.metrics.unresolvedBlockerCount > 0) {
      throw new Error(
        `QA_APPROVE_DENIED: 当前版本仍有 ${finalGate.metrics.unresolvedBlockerCount} 项 Blocker 未清零，禁止合入 verified/main`,
      )
    }

    task.reviewHistory.push({
      attempt: task.attempt,
      reviewerId: params.reviewerId,
      verdict: 'approve',
      comment: params.comment,
      reviewedAtMs: now,
      blindMatchScore,
      consistencyScore: consistency?.consistencyScore,
    })
    task.status = 'approved'
    task.lease = undefined

    // Fast-forward / merge into verified/main
    this.state.branches[task.clipId]['verified/main'] = task.headCommitHash
    this.updateCost(task.clipId, {
      humanResidualReviewCostUsd: 0.25,
      humanMinutesSpent: 0.8,
      attributedMetricGainPct: 0.42,
    })

    this.recordAudit({
      stage: 'qa_arbitration',
      clipId: task.clipId,
      actorId: params.reviewerId,
      inputRefs: [task.headCommitHash],
      outputRefs: ['verified/main'],
      eventTimeMs: now,
      summary: `仲裁通过并合入 verified/main (${params.comment})`,
    })

    return task
  }

  // ==========================================================================
  // Read Materialized World + Derived Views + Gate Report for Workbench
  // ==========================================================================

  getClipWorkspaceBundle(clipId: string, branchOrCommit?: string, frameIdx = 0) {
    const clip = this.state.clips[clipId]
    if (!clip) throw new Error(`Clip ${clipId} not found`)

    const branches = this.state.branches[clipId] ?? {}
    const targetCommitHash =
      (branchOrCommit && this.state.commits[branchOrCommit]
        ? branchOrCommit
        : branchOrCommit && branches[branchOrCommit]
          ? branches[branchOrCommit]
          : branches[`work/task-${clipId}`] ??
            branches['verified/main'] ??
            branches['auto/prelabel']) ?? ''

    const snapshot = targetCommitHash
      ? this.state.snapshotsByCommit[targetCommitHash]
      : createEmptySnapshot(clipId, this.state.activeOntologyVersion)
    const commit = targetCommitHash ? this.state.commits[targetCommitHash] : undefined
    const gateReport = commit?.gateReportId
      ? this.state.gateReports[commit.gateReportId]
      : evaluateQualityGate({
          clip,
          snapshot,
          commitHash: targetCommitHash || 'uncommitted',
          ontology: this.getActiveOntology(),
        })

    const safeFrameIdx = Math.max(0, Math.min(frameIdx, Math.max(0, clip.timeline.length - 1)))
    const frameRef = clip.timeline[safeFrameIdx] ?? {
      frameIdx: 0,
      timestampMs: 0,
      egoPoseWorld: { position: [0, 0, 0], yaw: 0 },
      egoVelocityMps: 0,
      egoYawRateRadS: 0,
    }

    const occupancy = deriveOccupancyForFrame({
      world: snapshot.world,
      timestampMs: frameRef.timestampMs,
      frameIdx: safeFrameIdx,
      voxelSizeM: 0.55,
      overrides: snapshot.occOverrides,
    })
    const sceneFlow = deriveSceneFlowForFrame(snapshot.world, frameRef.timestampMs)
    const task = this.state.tasks[`task-${clipId}`]

    return {
      clip,
      ontology: this.getActiveOntology(),
      branches,
      activeCommitHash: targetCommitHash,
      commit,
      snapshot,
      gateReport,
      task,
      frameIdx: safeFrameIdx,
      frameRef,
      derived: {
        occupancy,
        sceneFlow,
      },
      costLedger: this.state.costLedgers[clipId],
    }
  }

  // ==========================================================================
  // L3: Anti-Leakage Dataset Release
  // ==========================================================================

  createDatasetRelease(params: {
    versionTag: string
    includeSynthetic: boolean
    nowMs?: number
  }): DatasetRelease {
    const now = params.nowMs ?? Date.now()
    const verifiedCommits: Array<{
      clip: ClipManifest
      commit: AnnotationCommit
      wasAutoApproved: boolean
    }> = []
    const selfSupervisedClips: ClipManifest[] = []

    for (const clip of Object.values(this.state.clips)) {
      const verifiedHash = this.state.branches[clip.clipId]?.['verified/main']
      if (verifiedHash && this.state.commits[verifiedHash]) {
        const c = this.state.commits[verifiedHash]
        const wasAuto = c.provenance.actorType === 'teacher_model'
        verifiedCommits.push({ clip, commit: c, wasAutoApproved: wasAuto })
      } else if (clip.curation?.route === 'self_supervised_stream') {
        selfSupervisedClips.push(clip)
      }
    }

    const release = buildAntiLeakageDatasetRelease({
      versionTag: params.versionTag,
      ontologyVersion: this.state.activeOntologyVersion,
      includeSynthetic: params.includeSynthetic,
      verifiedCommits,
      selfSupervisedClips,
      createdAtMs: now,
    })

    this.state.releases[release.releaseId] = release
    this.recordAudit({
      stage: 'dataset_release',
      actorId: 'l3-release-manager',
      inputRefs: verifiedCommits.map((v) => v.commit.commitHash.slice(0, 8)),
      outputRefs: [release.releaseId],
      eventTimeMs: now,
      summary: `发布数据集 ${release.versionTag}: 精标 ${release.dataCard.totalLabeledClips} 段 + 自监督 ${release.dataCard.totalSelfSupervisedClips} 段 (${release.dataCard.leakageAuditNote})`,
    })
    return release
  }

  // ==========================================================================
  // L4: Dual-Speed Flywheel (Cloud Fast-Loop + Edge Slow-Loop Fleet Trigger)
  // ==========================================================================

  submitEvalFailureSlice(
    slice: EvalFailureSlice,
    autoPrelabelBuilder?: (clip: ClipManifest) => AnnotationSnapshot,
    nowMs = Date.now(),
  ): FlywheelFeedbackResult {
    // 1. Fast Cloud Loop: search existing L1 lake (`self_supervised_stream`) and promote matching clips!
    const beforeLabeled = new Set(
      Object.values(this.state.clips)
        .filter((c) => c.curation?.route === 'labeled_pool')
        .map((c) => c.clipId),
    )

    this.runCurationFunnel(
      {
        boostQueryText: slice.queryPrompt,
        boostTags: slice.requiredTags,
        threshold: 0.45,
      },
      nowMs,
    )

    const promotedClipIds: string[] = []
    const spawnedTaskIds: string[] = []

    for (const clip of Object.values(this.state.clips)) {
      if (clip.curation?.route === 'labeled_pool' && !beforeLabeled.has(clip.clipId)) {
        promotedClipIds.push(clip.clipId)
        if (!this.state.branches[clip.clipId]?.['auto/prelabel']) {
          const snap = autoPrelabelBuilder
            ? autoPrelabelBuilder(clip)
            : this.synthesizeDefaultPrelabelForPromotedClip(clip)
          const res = this.runPrelabelAndGate({
            clipId: clip.clipId,
            initialSnapshot: snap,
            nowMs,
          })
          if (res.spawnedTask) spawnedTaskIds.push(res.spawnedTask.taskId)
        }
      }
    }

    // 2. Slow Edge Loop: synthesize OTA Dynamic Fleet Trigger rule for vehicle fleet
    const ruleId = `trigger-${slice.sliceId}-${hashPayload(slice).slice(0, 6)}`
    const fleetTrigger: FleetTriggerRule = {
      ruleId,
      version: `ota-trigger-v${Object.keys(this.state.fleetTriggers).length + 1}.0`,
      createdFromSliceId: slice.sliceId,
      targetSceneTags: [...slice.requiredTags],
      edgeQueryExpression: `vlm_match("${slice.queryPrompt}") && shadow_divergence > 0.35`,
      dailyQuotaClips: slice.severity === 'critical' ? 1500 : 600,
      active: true,
      createdAtMs: nowMs,
    }
    this.state.fleetTriggers[ruleId] = fleetTrigger

    this.recordAudit({
      stage: 'flywheel_feedback',
      actorId: slice.studentModelId,
      inputRefs: [slice.sliceId, slice.queryPrompt],
      outputRefs: [...promotedClipIds, ruleId],
      eventTimeMs: nowMs,
      summary: `L4 双闭环触发: 快闭环从存量湖捞出 ${promotedClipIds.length} 段补标；慢闭环生成车端 OTA 触发规则 ${fleetTrigger.version}`,
    })

    return {
      sliceId: slice.sliceId,
      fastLoopPromotedClipIds: promotedClipIds,
      fastLoopSpawnedTaskIds: spawnedTaskIds,
      slowLoopFleetTrigger: fleetTrigger,
    }
  }

  // ==========================================================================
  // L4: Correction Diff Feedback -> Retrain Teacher Model & Re-run Prelabel
  // ==========================================================================

  getLatestTeacherModel(): ModelRegistryEntry {
    const teachers = Object.values(this.state.models)
      .filter((m) => m.role === 'teacher_4d')
      .sort((a, b) => b.registeredAtMs - a.registeredAtMs)
    if (teachers.length > 0) return teachers[0]
    return {
      modelId: 'teacher-4d-occ-v3.4',
      role: 'teacher_4d',
      version: '3.4.0',
      immutableDigest: 'sha256:default-v34',
      registeredAtMs: 0,
      evalMetrics: { mAP_3D: 0.784 },
    }
  }

  /**
   * Run (or re-run) Teacher 4D Prelabel on a clip using the latest (or specified) model version.
   * When re-running after a feedback-retrained teacher is registered, confidence & pending states update cleanly.
   */
  runPrelabelForClip(clipId: string, modelId?: string, nowMs = Date.now()) {
    const clip = this.state.clips[clipId]
    if (!clip) throw new Error(`Clip ${clipId} not found`)
    const model =
      (modelId ? this.state.models[modelId] : undefined) ?? this.getLatestTeacherModel()

    const existingPreHash = this.state.branches[clipId]?.['auto/prelabel']
    const existingVerifiedHash = this.state.branches[clipId]?.['verified/main']
    const baseHash = existingPreHash ?? existingVerifiedHash
    const snap = baseHash
      ? cloneSnapshot(this.state.snapshotsByCommit[baseHash])
      : this.synthesizeDefaultPrelabelForPromotedClip(clip)

    // Simulate incremental model improvement when a retrained teacher model (>= v3.5) runs
    const isRetrained = model.modelId !== 'teacher-4d-occ-v3.4'
    for (const track of Object.values(snap.world.dynamicTracks)) {
      if (track.reviewState === 'rejected') continue
      track.reviewState = 'pending'
      track.keyframes = track.keyframes.map((kf) => ({
        ...kf,
        source: 'ai_auto',
        reviewState: 'pending',
        confidence: isRetrained
          ? Number(Math.min(0.98, Math.max(kf.confidence, 0.86) + 0.05).toFixed(3))
          : kf.confidence,
      }))
    }
    snap.issueResolutions = {}

    return this.runPrelabelAndGate({
      clipId,
      initialSnapshot: snap,
      teacherModelId: model.modelId,
      nowMs,
    })
  }

  /**
   * Close the flywheel: extract Diff(auto/prelabel, verified/main) across all verified clips,
   * record a PrelabelFeedbackBatch, and register the next immutable Teacher model version.
   */
  runFeedbackRetrainFromDiffs(nowMs = Date.now()): {
    batch: PrelabelFeedbackBatch
    newModel: ModelRegistryEntry
  } {
    const sourceTeacher = this.getLatestTeacherModel()
    const clipIds: string[] = []
    const records: PrelabelFeedbackBatch['records'] = []
    let consistencySum = 0
    let consistencyCount = 0

    for (const clip of Object.values(this.state.clips)) {
      const branches = this.state.branches[clip.clipId]
      const preHash = branches?.['auto/prelabel']
      const verHash = branches?.['verified/main']
      if (!preHash || !verHash || preHash === verHash) continue
      const preSnap = this.state.snapshotsByCommit[preHash]
      const verSnap = this.state.snapshotsByCommit[verHash]
      if (!preSnap || !verSnap) continue

      const diffs = extractCorrectionDiff(
        clip.clipId,
        preSnap,
        verSnap,
        clip.timeline[0]?.timestampMs ?? 0,
      )
      if (diffs.length === 0) continue

      clipIds.push(clip.clipId)
      records.push(...diffs)
      const c = computeSnapshotConsistency(
        preSnap,
        verSnap,
        clip.timeline.map((f) => f.timestampMs),
      )
      consistencySum += c.consistencyScore
      consistencyCount++
    }

    if (records.length === 0) {
      throw new Error(
        'FEEDBACK_EMPTY: 尚未产生经人工精修并合入 verified/main 的预标返修差量样本，请先完成至少一条任务的接受/修改/拒绝并仲裁通过',
      )
    }

    const accepted = records.filter((r) => r.outcome === 'accepted').length
    const modified = records.filter((r) => r.outcome === 'modified').length
    const rejected = records.filter((r) => r.outcome === 'rejected').length
    const humanAdded = records.filter((r) => r.outcome === 'human_added').length
    const avgConsistencyBefore =
      consistencyCount > 0 ? Number((consistencySum / consistencyCount).toFixed(3)) : 0

    const batchSeq = Object.keys(this.state.feedbackBatches).length + 1
    const nextMinor = 4 + batchSeq
    const nextVersion = `3.${nextMinor}.0`
    const nextModelId = `teacher-4d-occ-v3.${nextMinor}`
    const prevMap = sourceTeacher.evalMetrics.mAP_3D ?? 0.784
    const nextMap = Number(Math.min(0.96, prevMap + 0.018).toFixed(3))

    const newModel: ModelRegistryEntry = {
      modelId: nextModelId,
      role: 'teacher_4d',
      version: nextVersion,
      immutableDigest: `sha256:${hashPayload({ nextModelId, records, nowMs }).slice(0, 16)}`,
      registeredAtMs: nowMs,
      evalMetrics: {
        mAP_3D: nextMap,
        NDS: Number(Math.min(0.97, (sourceTeacher.evalMetrics.NDS ?? 0.812) + 0.015).toFixed(3)),
        Occ_IoU: Number(
          Math.min(0.95, (sourceTeacher.evalMetrics.Occ_IoU ?? 0.743) + 0.012).toFixed(3),
        ),
      },
    }
    this.registerModel(newModel)

    const batchId = `fb-batch-${batchSeq}-${hashPayload({ clipIds, nowMs }).slice(0, 6)}`
    const batch: PrelabelFeedbackBatch = {
      batchId,
      sourceTeacherModelId: sourceTeacher.modelId,
      nextTeacherModelId: nextModelId,
      createdAtMs: nowMs,
      clipIds,
      summary: {
        accepted,
        modified,
        rejected,
        humanAdded,
        avgConsistencyBefore,
      },
      records,
    }
    this.state.feedbackBatches[batchId] = batch

    this.recordAudit({
      stage: 'flywheel_feedback',
      actorId: 'teacher-retrain-pipeline',
      inputRefs: [sourceTeacher.modelId, ...clipIds],
      outputRefs: [batchId, nextModelId],
      eventTimeMs: nowMs,
      summary: `差量回流再训完成 (${sourceTeacher.modelId} → ${nextModelId}): 接受 ${accepted} / 修改 ${modified} / 拒绝 ${rejected} / 补标 ${humanAdded}，预标 mAP 提升至 ${nextMap}`,
    })

    return { batch, newModel }
  }

  /**
   * Three Core Loop Metrics ONLY:
   *  1. effectiveSecPerFrame (s/frame)
   *  2. reworkRate (ratio 0..1)
   *  3. consistencyScore (0..1, breakdown: meanBevIoU / detectionF1 / cohenKappa)
   */
  getCoreLoopMetrics(): CoreLoopMetrics {
    const tasks = Object.values(this.state.tasks)
    const totalActiveMs = tasks.reduce((acc, t) => acc + (t.activeDurationMs ?? 0), 0)
    const reviewedFrames = tasks.reduce(
      (acc, t) =>
        acc +
        (t.activeDurationMs && t.activeDurationMs > 0
          ? (t.framesReviewedCount ?? this.state.clips[t.clipId]?.timeline.length ?? 0)
          : 0),
      0,
    )
    const effectiveSecPerFrame =
      reviewedFrames > 0 ? Number((totalActiveMs / 1000 / reviewedFrames).toFixed(2)) : 0

    // Denominator = tasks that actually reached QA review (submitted / approved / reworked).
    // Never-drafted queued backlog must not dilute the rate.
    const submittedTasks = tasks.filter(
      (t) =>
        t.status === 'submitted_for_review' ||
        t.status === 'approved' ||
        t.attempt > 1,
    )
    const reworkedTasks = submittedTasks.filter((t) => t.attempt > 1).length
    const reworkRate =
      submittedTasks.length > 0 ? Number((reworkedTasks / submittedTasks.length).toFixed(3)) : 0

    // Compute live consistency across all clips with prelabel commit (using latest work/verified head)
    let iouSum = 0
    let f1Sum = 0
    let kappaSum = 0
    let scoreSum = 0
    let count = 0
    let pendingPrelabelTracks = 0

    for (const clip of Object.values(this.state.clips)) {
      const branches = this.state.branches[clip.clipId]
      const preHash = branches?.['auto/prelabel']
      const headHash =
        branches?.[`work/task-${clip.clipId}`] ?? branches?.['verified/main'] ?? preHash
      if (!preHash || !headHash) continue
      const preSnap = this.state.snapshotsByCommit[preHash]
      const headSnap = this.state.snapshotsByCommit[headHash]
      if (!preSnap || !headSnap) continue

      for (const trk of Object.values(headSnap.world.dynamicTracks)) {
        if (trk.reviewState === 'pending') pendingPrelabelTracks++
      }

      if (preHash === headHash) continue
      const c = computeSnapshotConsistency(
        preSnap,
        headSnap,
        clip.timeline.map((f) => f.timestampMs),
      )
      iouSum += c.meanBevIoU
      f1Sum += c.detectionF1
      kappaSum += c.cohenKappa
      scoreSum += c.consistencyScore
      count++
    }

    const consistencyDetail =
      count > 0
        ? {
            meanBevIoU: Number((iouSum / count).toFixed(3)),
            detectionF1: Number((f1Sum / count).toFixed(3)),
            cohenKappa: Number((kappaSum / count).toFixed(3)),
          }
        : { meanBevIoU: 1, detectionF1: 1, cohenKappa: 1 }

    const consistencyScore = count > 0 ? Number((scoreSum / count).toFixed(3)) : 1

    return {
      effectiveSecPerFrame,
      reworkRate,
      consistencyScore,
      consistencyDetail,
      reviewedFrames,
      totalSubmittedTasks: submittedTasks.length,
      reworkedTasks,
      pendingPrelabelTracks,
      feedbackBatchesCount: Object.keys(this.state.feedbackBatches).length,
    }
  }

  // ==========================================================================
  // L5: Platform Overview & FinOps Metrics
  // ==========================================================================

  getOverviewMetrics(): PlatformOverviewMetrics {
    const clips = Object.values(this.state.clips)
    const tasks = Object.values(this.state.tasks)
    const ledgers = Object.values(this.state.costLedgers)

    const healthyClips = clips.filter((c) => c.healthGate.status === 'healthy').length
    const quarantinedClips = clips.filter((c) => c.curation?.route === 'quarantined').length
    const labeledPoolClips = clips.filter((c) => c.curation?.route === 'labeled_pool').length
    const selfSupervisedClips = clips.filter(
      (c) => c.curation?.route === 'self_supervised_stream',
    ).length

    let verifiedClips = 0
    let autoApprovedClips = 0
    for (const c of clips) {
      const vHash = this.state.branches[c.clipId]?.['verified/main']
      if (vHash) {
        verifiedClips++
        if (this.state.commits[vHash]?.provenance.actorType === 'teacher_model') {
          autoApprovedClips++
        }
      }
    }

    const reworkedTasks = tasks.filter((t) => t.attempt > 1).length
    const openTasks = tasks.filter((t) => t.status !== 'approved').length

    const totalGpu = ledgers.reduce(
      (acc, l) => acc + l.gpuReconstructCostUsd + l.gpuPrelabelCostUsd,
      0,
    )
    const totalHuman = ledgers.reduce((acc, l) => acc + l.humanResidualReviewCostUsd, 0)
    const totalAll = ledgers.reduce((acc, l) => acc + l.totalCostUsd, 0)

    return {
      totalClips: clips.length,
      healthyClips,
      quarantinedClips,
      labeledPoolClips,
      selfSupervisedClips,
      verifiedClips,
      autoApprovedClips,
      autoPassRate:
        labeledPoolClips > 0 ? Number((autoApprovedClips / labeledPoolClips).toFixed(3)) : 0,
      openTasks,
      reworkRate: tasks.length > 0 ? Number((reworkedTasks / tasks.length).toFixed(3)) : 0,
      totalGpuCostUsd: Number(totalGpu.toFixed(2)),
      totalHumanCostUsd: Number(totalHuman.toFixed(2)),
      avgCostPerVerifiedClipUsd:
        verifiedClips > 0 ? Number((totalAll / verifiedClips).toFixed(2)) : 0,
      releasesCount: Object.keys(this.state.releases).length,
      activeFleetTriggersCount: Object.values(this.state.fleetTriggers).filter((t) => t.active)
        .length,
    }
  }

  private synthesizeDefaultPrelabelForPromotedClip(clip: ClipManifest): AnnotationSnapshot {
    const snap = createEmptySnapshot(clip.clipId, this.state.activeOntologyVersion)
    const t0 = clip.timeline[0]?.timestampMs ?? 0
    const tLast = clip.timeline[clip.timeline.length - 1]?.timestampMs ?? 3000
    snap.world.dynamicTracks['trk-promoted-vru-1'] = {
      trackId: 'trk-promoted-vru-1',
      category: 'vru.cyclist',
      isRigid: false,
      canonicalSize: [1.85, 0.75, 1.65],
      keyframes: [
        {
          timestampMs: t0,
          poseWorld: { position: [14, -4.2, 0.83], yaw: 1.45 },
          size: [1.85, 0.75, 1.65],
          attributes: {},
          source: 'ai_auto',
          confidence: 0.66, // Intentionally < 0.78 so HITL reviewer checks the newly mined hardcase!
          observedPoints: 14,
        },
        {
          timestampMs: tLast,
          poseWorld: { position: [12.5, 2.4, 0.83], yaw: 1.52 },
          size: [1.85, 0.75, 1.65],
          attributes: {},
          source: 'ai_auto',
          confidence: 0.71,
          observedPoints: 18,
        },
      ],
      visibilitySpans: [{ startMs: t0, endMs: tLast, state: 'visible' }],
    }
    return snap
  }

  private updateCost(clipId: string, delta: Partial<ClipCostLedger>): void {
    const cur = this.state.costLedgers[clipId] ?? {
      clipId,
      ingestStorageCostUsd: 0.08,
      gpuReconstructCostUsd: 0,
      gpuPrelabelCostUsd: 0,
      humanResidualReviewCostUsd: 0,
      totalCostUsd: 0.08,
      humanMinutesSpent: 0,
      attributedMetricGainPct: 0,
    }
    cur.gpuReconstructCostUsd += delta.gpuReconstructCostUsd ?? 0
    cur.gpuPrelabelCostUsd += delta.gpuPrelabelCostUsd ?? 0
    cur.humanResidualReviewCostUsd += delta.humanResidualReviewCostUsd ?? 0
    cur.humanMinutesSpent += delta.humanMinutesSpent ?? 0
    if (delta.attributedMetricGainPct !== undefined) {
      cur.attributedMetricGainPct = delta.attributedMetricGainPct
    }
    cur.totalCostUsd = Number(
      (
        cur.ingestStorageCostUsd +
        cur.gpuReconstructCostUsd +
        cur.gpuPrelabelCostUsd +
        cur.humanResidualReviewCostUsd
      ).toFixed(2),
    )
    this.state.costLedgers[clipId] = cur
  }

  private recordAudit(
    entry: Omit<TransformRunAudit, 'runId' | 'recordedTimeMs'> & { recordedTimeMs?: number },
  ): void {
    const recordedTimeMs = entry.recordedTimeMs ?? entry.eventTimeMs
    const runId = `audit-${this.state.audits.length + 1}-${hashPayload({ s: entry.summary, t: recordedTimeMs }).slice(0, 6)}`
    this.state.audits.push({
      ...entry,
      runId,
      recordedTimeMs,
    })
  }
}
