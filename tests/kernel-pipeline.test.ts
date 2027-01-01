import { describe, expect, it } from 'vitest'
import {
  AV2_DEFAULT_9_CAMERAS,
  DEFAULT_ONTOLOGY_V2_1,
  REAL_000970_IMAGE_HEIGHT,
  REAL_000970_IMAGE_WIDTH,
  applyCommandOps,
  buildAntiLeakageDatasetRelease,
  buildAv2ClipManifestAndSnapshot,
  createEmptySnapshot,
  createSeededOrchestrator,
  curateAndRouteClips,
  deriveOccupancyForFrame,
  evaluateQualityGate,
  evaluateSensorHealthGate,
  exportClipToOpenLabel,
  extractTrackTrajectories,
  materializeFrameBoxes,
  orientedRectBevIoU,
  packVoxelKey,
  planOntologyBackfill,
  planTrackPropagationOps,
  threeWayMergeOps,
  type ClipManifest,
  type CommandOp,
  type OntologySpec,
} from '@label-platform/kernel'
import { projectBoxToCamera } from '@label-platform/pointcloud-io'

describe('Five-Layer Platform Kernel (@label-platform/kernel)', () => {
  it('L1 Sensor Health Gate fuses online extrinsic drift and unredacted PII before L2 GPU spend', () => {
    const drifted = evaluateSensorHealthGate({
      calibId: 'calib-01',
      dynamicExtrinsicDriftDeg: 0.62,
      frameDropRate: 0,
      clockSyncOffsetUs: 100,
      piiRedacted: true,
      geofenceCompliant: true,
    })
    expect(drifted.status).toBe('drift_isolated')

    const unredacted = evaluateSensorHealthGate({
      calibId: 'calib-01',
      dynamicExtrinsicDriftDeg: 0.05,
      frameDropRate: 0,
      clockSyncOffsetUs: 100,
      piiRedacted: false,
      geofenceCompliant: true,
    })
    expect(unredacted.status).toBe('pending_redaction')

    const healthy = evaluateSensorHealthGate({
      calibId: 'calib-01',
      dynamicExtrinsicDriftDeg: 0.12,
      frameDropRate: 0.01,
      clockSyncOffsetUs: 220,
      piiRedacted: true,
      geofenceCompliant: true,
    })
    expect(healthy.status).toBe('healthy')
  })

  it('L1.5 Curation Funnel deduplicates near-identical clips into self-supervised World Model stream', () => {
    const orch = createSeededOrchestrator()
    const baseClip = orch.getClip('clip-urban-000970')!
    const nearDup = {
      ...JSON.parse(JSON.stringify(baseClip)),
      clipId: 'clip-urban-000970-dup',
      uncertaintyScore: 0.65,
      shadowDivergenceScore: 0.6,
    }
    const decisions = curateAndRouteClips([baseClip, nearDup])
    const primaryDec = decisions.find((d) => d.clipId === 'clip-urban-000970')!
    const dupDec = decisions.find((d) => d.clipId === 'clip-urban-000970-dup')!

    expect(primaryDec.route).toBe('labeled_pool')
    expect(dupDec.isNearDuplicate).toBe(true)
    expect(dupDec.route).toBe('self_supervised_stream')
  })

  it('L2 4D World Engine interpolates shortest-arc yaw, derives Occupancy with sparse overrides, and detects 3-way conflicts', () => {
    let snap = createEmptySnapshot('clip-test')
    const opA: CommandOp = {
      op: 'UPSERT_TRACK_KEYFRAME',
      trackId: 'trk-1',
      category: 'vehicle.car',
      keyframe: {
        timestampMs: 0,
        poseWorld: { position: [10, 0, 0.78], yaw: 3.05 },
        size: [4.6, 1.9, 1.56],
        attributes: {},
        source: 'ai_auto',
        confidence: 0.95,
      },
    }
    const opB: CommandOp = {
      op: 'UPSERT_TRACK_KEYFRAME',
      trackId: 'trk-1',
      category: 'vehicle.car',
      keyframe: {
        timestampMs: 1000,
        poseWorld: { position: [20, 0, 0.78], yaw: -3.05 },
        size: [4.6, 1.9, 1.56],
        attributes: {},
        source: 'ai_auto',
        confidence: 0.95,
      },
    }
    snap = applyCommandOps(snap, [opA, opB])

    const midBoxes = materializeFrameBoxes(snap.world, 500)
    expect(midBoxes).toHaveLength(1)
    expect(midBoxes[0].center[0]).toBeCloseTo(15, 3)
    // Shortest arc across +-PI boundary should pass near PI, not 0!
    expect(Math.abs(midBoxes[0].yaw)).toBeGreaterThan(2.9)

    // Occupancy derivation + human override patch replay
    const baseOcc = deriveOccupancyForFrame({
      world: snap.world,
      timestampMs: 500,
      frameIdx: 1,
      voxelSizeM: 0.6,
    })
    expect(baseOcc.voxels.length).toBeGreaterThan(10)

    const removedTarget = baseOcc.voxels[0]
    const patchedOcc = deriveOccupancyForFrame({
      world: snap.world,
      timestampMs: 500,
      frameIdx: 1,
      voxelSizeM: 0.6,
      overrides: [
        {
          patchId: 'p1',
          frameIdx: 1,
          addedVoxels: [
            { gx: 99, gy: 99, gz: 1, center: [59.7, 59.7, 0.9], category: 'static.cone' },
          ],
          removedVoxelKeys: [`${removedTarget.gx},${removedTarget.gy},${removedTarget.gz}`],
          reasonCode: 'HUMAN_REFINE',
          authorId: 'u1',
        },
      ],
    })
    expect(patchedOcc.voxels.some((v) => v.gx === 99 && v.gy === 99)).toBe(true)

    // 3-way merge: disjoint ops merge cleanly, same track@timestamp conflicts
    const disjointMerge = threeWayMergeOps([opA], [opB])
    expect(disjointMerge.conflicts).toHaveLength(0)
    expect(disjointMerge.mergedOps).toHaveLength(2)

    const conflictingOpA: CommandOp = {
      ...opA,
      keyframe: { ...opA.keyframe, poseWorld: { position: [11.5, 0, 0.78], yaw: 3.05 } },
    }
    const conflictMerge = threeWayMergeOps([opA], [conflictingOpA])
    expect(conflictMerge.conflicts).toHaveLength(1)
  })

  it('L2 Gate, Mandatory Re-Gate & QA Arbitration enforce zero-blocker invariant before verified/main merge', () => {
    const orch = createSeededOrchestrator()

    // Highway clip was high-confidence -> should have auto-bypassed HITL straight into verified/main
    const hwBranches = orch.getClipBranches('clip-highway-autopass')
    expect(hwBranches['verified/main']).toBeDefined()
    expect(orch.getTask('task-clip-highway-autopass')).toBeUndefined()

    // Urban clip has VLA action sign blocker + low-confidence pedestrian warning
    const ws = orch.getClipWorkspaceBundle('clip-urban-000970')
    expect(ws.gateReport.decision).toBe('ROUTE_TO_HUMAN')
    expect(ws.gateReport.metrics.unresolvedBlockerCount).toBeGreaterThan(0)
    expect(ws.task?.skillRequired).toBe('driving_expert_vla')

    // Attempting to submitForReview while blocker remains MUST throw GATE_BLOCKED
    orch.claimTask('task-clip-urban-000970', 'annotator-1')
    expect(() =>
      orch.submitTaskOps({
        taskId: 'task-clip-urban-000970',
        actorId: 'annotator-1',
        baseCommitHash: ws.task!.headCommitHash,
        ops: [],
        submitForReview: true,
      }),
    ).toThrow(/GATE_BLOCKED/)

    // Apply all suggestedOps from open issues -> blockers drop to 0 -> submitForReview succeeds!
    const fixOps: CommandOp[] = []
    for (const iss of ws.gateReport.residualIssues) {
      if (iss.suggestedOps) fixOps.push(...iss.suggestedOps)
    }
    const submitted = orch.submitTaskOps({
      taskId: 'task-clip-urban-000970',
      actorId: 'annotator-1',
      baseCommitHash: ws.task!.headCommitHash,
      ops: fixOps,
      submitForReview: true,
    })
    expect(submitted.gateReport.metrics.unresolvedBlockerCount).toBe(0)
    expect(submitted.task.status).toBe('submitted_for_review')

    // QA rejects first -> attempt increments to 2
    const rejected = orch.reviewTask({
      taskId: 'task-clip-urban-000970',
      reviewerId: 'qa-lead',
      verdict: 'reject',
      reasonCode: 'MINOR_CHECK',
      comment: 'Recheck pedestrian occlusion boundary',
    })
    expect(rejected.attempt).toBe(2)
    expect(rejected.status).toBe('rejected_rework')

    // QA approves -> fast-forwards verified/main!
    const approved = orch.reviewTask({
      taskId: 'task-clip-urban-000970',
      reviewerId: 'qa-lead',
      verdict: 'approve',
      comment: 'Verified clean',
    })
    expect(approved.status).toBe('approved')
    expect(orch.getClipBranches('clip-urban-000970')['verified/main']).toBe(
      submitted.commit.commitHash,
    )
  })

  it('L3 Spatio-Temporal Anti-Leakage Firewall blocks clips overlapping golden_test GeoCell buffer or TripId', () => {
    const orch = createSeededOrchestrator()
    const goldenClip = orch.getClip('clip-golden-benchmark-01')!
    const goldenCommit = orch.listClipCommits('clip-golden-benchmark-01')[0]!

    // Construct a leaky candidate sitting inside goldenClip's neighborGeoCells ('sh-lujiazui-h3-9901b')
    const leakyClip = {
      ...JSON.parse(JSON.stringify(orch.getClip('clip-highway-autopass')!)),
      clipId: 'clip-leaky-neighbor',
      lockedSplit: undefined,
      origin: 'road_collect' as const,
      geoCellId: 'sh-lujiazui-h3-9901b',
      neighborGeoCells: [],
    }
    const hwCommit = orch.listClipCommits('clip-highway-autopass')[0]!

    const release = buildAntiLeakageDatasetRelease({
      versionTag: 'test-leakage-v1',
      ontologyVersion: DEFAULT_ONTOLOGY_V2_1.version,
      includeSynthetic: false,
      verifiedCommits: [
        { clip: goldenClip, commit: goldenCommit, wasAutoApproved: false },
        { clip: leakyClip, commit: hwCommit, wasAutoApproved: true },
      ],
      selfSupervisedClips: [],
    })

    expect(release.dataCard.spatioTemporalLeakagePassed).toBe(true)
    expect(release.pins.map((p) => p.clipId)).toContain('clip-golden-benchmark-01')
    expect(release.pins.map((p) => p.clipId)).not.toContain('clip-leaky-neighbor')
  })

  it('L4 Dual-Speed Flywheel & L5 Targeted Ontology Backfill work end-to-end', () => {
    const orch = createSeededOrchestrator()
    expect(orch.getClip('clip-lake-rain-ebike')?.curation?.route).toBe('self_supervised_stream')

    const feedback = orch.submitEvalFailureSlice({
      sliceId: 'slice-rain-night-01',
      studentModelId: 'student-e2e-vla-v1.8',
      queryPrompt: '雨夜 逆光 两轮车 横穿',
      requiredTags: ['rain_night', 'two_wheeler', 'crossing'],
      metricName: 'Night_VRU_Recall',
      baselineScore: 0.85,
      regressedScore: 0.52,
      severity: 'critical',
    })

    expect(feedback.fastLoopPromotedClipIds).toContain('clip-lake-rain-ebike')
    expect(feedback.fastLoopSpawnedTaskIds).toContain('task-clip-lake-rain-ebike')
    expect(orch.getClip('clip-lake-rain-ebike')?.curation?.route).toBe('labeled_pool')
    expect(feedback.slowLoopFleetTrigger.active).toBe(true)

    // L5 Ontology SemVer upgrade ROI backfill planning
    const v22: OntologySpec = {
      ...JSON.parse(JSON.stringify(DEFAULT_ONTOLOGY_V2_1)),
      version: '2.2.0',
    }
    v22.categories['vru.tricycle'] = {
      ...DEFAULT_ONTOLOGY_V2_1.categories['vru.cyclist'],
      category: 'vru.tricycle',
      displayName: '三轮车 Tricycle',
    }
    const ws = orch.getClipWorkspaceBundle('clip-urban-000970')
    const backfillCandidates = planOntologyBackfill(DEFAULT_ONTOLOGY_V2_1, v22, [ws.snapshot])
    expect(backfillCandidates.length).toBeGreaterThanOrEqual(2)
    expect(backfillCandidates[0].targetCategoriesAdded).toEqual(['vru.tricycle'])

    // Also verify Synthetic clip mandatory gate warning
    const synthWs = orch.getClipWorkspaceBundle('clip-synth-3dgs-cutin')
    expect(
      evaluateQualityGate({
        clip: synthWs.clip,
        snapshot: synthWs.snapshot,
        commitHash: synthWs.activeCommitHash,
        ontology: DEFAULT_ONTOLOGY_V2_1,
      }).residualIssues.some((i) => i.category === 'SYNTHETIC_VERIFICATION_REQUIRED'),
    ).toBe(true)
  })

  it('computes exact rotated BEV IoU for 0°, 45°, 90°, and disjoint rectangles', () => {
    const base = { cx: 10, cy: 5, length: 4, width: 2, yaw: 0 }
    expect(orientedRectBevIoU(base, base)).toBeCloseTo(1, 5)
    expect(orientedRectBevIoU(base, { ...base, cx: 20 })).toBe(0)
    // Square rotated by 45 degrees: intersection = 4 / (2*4 - inter)
    const sq0 = { cx: 0, cy: 0, length: 2, width: 2, yaw: 0 }
    const sq45 = { cx: 0, cy: 0, length: 2, width: 2, yaw: Math.PI / 4 }
    const inter45 = 8 * (Math.SQRT2 - 1)
    const expected45 = inter45 / (8 - inter45)
    expect(orientedRectBevIoU(sq0, sq45)).toBeCloseTo(expected45, 4)
    // 4x2 rotated 90 degrees overlaps in 2x2=4; union = 8+8-4 = 12 -> IoU = 1/3
    const rot90 = { cx: 10, cy: 5, length: 4, width: 2, yaw: Math.PI / 2 }
    expect(orientedRectBevIoU(base, rot90)).toBeCloseTo(1 / 3, 4)
  })

  it('runs full closed loop: Prelabel -> Accept/Modify/Reject -> QA Rework -> Retrain Feedback -> Re-Prelabel & 3 Core Metrics', () => {
    const orch = createSeededOrchestrator()
    const ws = orch.getClipWorkspaceBundle('clip-urban-000970')
    expect(ws.task).toBeDefined()
    orch.claimTask(ws.task!.taskId, 'annotator-loop')

    // Prelabel starts with pending tracks
    expect(orch.getCoreLoopMetrics().pendingPrelabelTracks).toBeGreaterThan(0)

    // 1. Accept trk-lead-car, Modify trk-parked-truck slightly, Reject trk-occluded-ped (false positive triage)
    const fixOps: CommandOp[] = []
    for (const iss of ws.gateReport.residualIssues) {
      if (iss.suggestedOps) fixOps.push(...iss.suggestedOps)
    }
    const triageOps: CommandOp[] = [
      ...fixOps,
      {
        op: 'REVIEW_PRELABEL_TRACK',
        trackId: 'trk-lead-car',
        decision: 'accepted',
        actorId: 'annotator-loop',
      },
      {
        op: 'UPSERT_TRACK_KEYFRAME',
        trackId: 'trk-parked-truck',
        category: 'vehicle.truck',
        keyframe: {
          timestampMs: 0,
          poseWorld: { position: [12.3, -3.55, 1.52], yaw: 0.04 },
          size: [7.6, 2.48, 3.05],
          attributes: { brakeLight: false, turnSignal: 'hazard' },
          source: 'human_edit',
          confidence: 1.0,
          observedPoints: 860,
        },
      },
      {
        op: 'REVIEW_PRELABEL_TRACK',
        trackId: 'trk-occluded-ped',
        decision: 'rejected',
        actorId: 'annotator-loop',
        reasonCode: 'PRELABEL_FALSE_POSITIVE',
      },
    ]

    // Submit with exact measured activeDurationMsDelta = 12000ms (6 frames -> 2.0 s/frame)
    const submitted = orch.submitTaskOps({
      taskId: ws.task!.taskId,
      actorId: 'annotator-loop',
      baseCommitHash: ws.task!.headCommitHash,
      ops: triageOps,
      submitForReview: true,
      activeDurationMsDelta: 12000,
    })
    expect(submitted.task.status).toBe('submitted_for_review')

    // Rejected track must NOT materialize in GT boxes
    const wsAfter = orch.getClipWorkspaceBundle('clip-urban-000970')
    expect(
      materializeFrameBoxes(wsAfter.snapshot.world, 0).some((b) => b.trackId === 'trk-occluded-ped'),
    ).toBe(false)

    // 2. QA Reject (Rework) -> attempt increments to 2
    const rej = orch.reviewTask({
      taskId: ws.task!.taskId,
      reviewerId: 'qa-loop',
      verdict: 'reject',
      reasonCode: 'CHECK_TRUCK_YAW',
      comment: 'Double check truck heading',
      activeDurationMsDelta: 3000,
    })
    expect(rej.attempt).toBe(2)

    // 3. Re-submit and QA Approve
    orch.claimTask(ws.task!.taskId, 'annotator-loop')
    orch.submitTaskOps({
      taskId: ws.task!.taskId,
      actorId: 'annotator-loop',
      baseCommitHash: rej.headCommitHash,
      ops: [],
      submitForReview: true,
      activeDurationMsDelta: 3000,
    })
    const app = orch.reviewTask({
      taskId: ws.task!.taskId,
      reviewerId: 'qa-loop',
      verdict: 'approve',
      comment: 'Verified clean after rework',
    })
    expect(app.status).toBe('approved')
    expect(app.lastConsistency).toBeDefined()

    // 4. Verify ONLY the 3 core metrics accurately reflect exact duration, rework, and consistency
    const core = orch.getCoreLoopMetrics()
    // 12000 + 3000 + 3000 = 18000ms / 6 frames = 3.0 s/frame
    expect(core.effectiveSecPerFrame).toBeCloseTo(3.0, 2)
    expect(core.reworkedTasks).toBe(1)
    // Rework rate denominator is submitted tasks only (1 submitted, 1 reworked),
    // so untouched queued backlog in other clips cannot dilute it.
    expect(core.totalSubmittedTasks).toBe(1)
    expect(core.reworkRate).toBeCloseTo(1.0, 2)
    expect(core.consistencyScore).toBeGreaterThan(0)
    expect(core.consistencyScore).toBeLessThan(1) // modified + rejected means < 1.0 vs prelabel

    // 5. Close feedback loop: extract correction diffs -> register v3.5 teacher -> re-run prelabel
    const { batch, newModel } = orch.runFeedbackRetrainFromDiffs()
    expect(newModel.modelId).toBe('teacher-4d-occ-v3.5')
    expect(batch.summary.accepted).toBeGreaterThanOrEqual(1)
    expect(batch.summary.modified).toBeGreaterThanOrEqual(1)
    expect(batch.summary.rejected).toBe(1)

    const rePrelabel = orch.runPrelabelForClip('clip-urban-000970')
    expect(rePrelabel.commit.provenance.actorId).toBe('teacher-4d-occ-v3.5')

    // 6. Re-prelabel reopens the same task without resetting accumulated effort / rework history
    const afterRePrelabel = orch.getCoreLoopMetrics()
    expect(afterRePrelabel.effectiveSecPerFrame).toBeCloseTo(3.0, 2)
    expect(afterRePrelabel.reworkedTasks).toBe(1)
    expect(afterRePrelabel.reworkRate).toBeCloseTo(1.0, 2)
    expect(afterRePrelabel.feedbackBatchesCount).toBe(1)
    expect(afterRePrelabel.pendingPrelabelTracks).toBeGreaterThan(0)
  })

  it('M1 Real SUSTechPOINTS 000970 clip uses tilted ground plane (0 false ground blockers) and real 2048x1536 camera projection', () => {
    const orch = createSeededOrchestrator()
    const ws = orch.getClipWorkspaceBundle('clip-sustech-000970')

    // All 24 real SUSTechPOINTS boxes are present and materialized
    const boxes = materializeFrameBoxes(ws.snapshot.world, 0)
    expect(boxes).toHaveLength(24)

    // Fitted tilted ground plane prevents false-positive GEOMETRY_GROUND_CONTACT blockers on sloped road
    const groundIssues = ws.gateReport.residualIssues.filter(
      (i) => i.ruleCode === 'GEOMETRY_GROUND_CONTACT',
    )
    expect(groundIssues).toHaveLength(0)

    // Real front camera calibration projects >= 8 objects cleanly into 2048x1536 image bounds
    const cam = ws.clip.sensors.cam_front
    expect(cam.imageWidth).toBe(REAL_000970_IMAGE_WIDTH)
    expect(cam.imageHeight).toBe(REAL_000970_IMAGE_HEIGHT)
    let inViewCount = 0
    for (const box of boxes) {
      const proj = projectBoxToCamera(
        {
          id: box.trackId,
          category: box.category,
          center: box.center,
          size: box.size,
          yaw: box.yaw,
        },
        {
          calibId: cam.calibId,
          extrinsic: cam.extrinsic,
          intrinsic: cam.intrinsic!,
        },
      )
      if (!proj) continue
      const inBounds = proj.corners.some(
        (c) =>
          c.u >= 0 &&
          c.u <= REAL_000970_IMAGE_WIDTH &&
          c.v >= 0 &&
          c.v <= REAL_000970_IMAGE_HEIGHT,
      )
      if (inBounds) inViewCount++
    }
    expect(inViewCount).toBeGreaterThanOrEqual(8)
  })

  it('M3 linearized kernels: structural-sharing applyCommandOps, two-pointer trajectories, bit-packed Occ, and SimHash LSH dedup', () => {
    // 1. Structural Sharing on 60-track snapshot
    let snap = createEmptySnapshot('clip-m3-bench')
    const initOps: CommandOp[] = []
    for (let t = 0; t < 60; t++) {
      for (let k = 0; k < 5; k++) {
        initOps.push({
          op: 'UPSERT_TRACK_KEYFRAME',
          trackId: `trk-${t}`,
          category: 'vehicle.car',
          keyframe: {
            timestampMs: k * 2000,
            poseWorld: { position: [10 + t * 0.5 + k * 4, (t % 5) * 3.5, 0.78], yaw: 0.05 },
            size: [4.6, 1.9, 1.56],
            attributes: {},
            source: 'ai_auto',
            confidence: 0.94,
          },
        })
      }
    }
    snap = applyCommandOps(snap, initOps)

    const updated = applyCommandOps(snap, [
      {
        op: 'UPSERT_TRACK_KEYFRAME',
        trackId: 'trk-0',
        category: 'vehicle.car',
        keyframe: {
          timestampMs: 0,
          poseWorld: { position: [11.2, 0.1, 0.78], yaw: 0.08 },
          size: [4.6, 1.9, 1.56],
          attributes: {},
          source: 'human_edit',
          confidence: 1.0,
        },
      },
    ])
    // Immutability + structural sharing: untouched track keeps exact reference
    expect(snap.world.dynamicTracks['trk-0'].keyframes[0].poseWorld.position[0]).toBe(10)
    expect(updated.world.dynamicTracks['trk-0'].keyframes[0].poseWorld.position[0]).toBe(11.2)
    expect(updated.world.dynamicTracks['trk-1']).toBe(snap.world.dynamicTracks['trk-1'])
    expect(updated.world.staticEnv).toBe(snap.world.staticEnv)
    expect(updated.vla).toBe(snap.vla)

    // 2. Two-pointer trajectory extraction matches materializeFrameBoxes across 100 timestamps
    const timestamps = Array.from({ length: 100 }, (_, i) => i * 80)
    const trajs = extractTrackTrajectories(updated.world, timestamps)
    expect(trajs).toHaveLength(60)
    expect(trajs[0].points).toHaveLength(100)
    const checkTs = timestamps[37]
    const matBox = materializeFrameBoxes(updated.world, checkTs).find((b) => b.trackId === 'trk-5')!
    const trajPt = trajs.find((tr) => tr.trackId === 'trk-5')!.points[37]
    expect(trajPt.position[0]).toBeCloseTo(matBox.center[0], 5)
    expect(trajPt.position[1]).toBeCloseTo(matBox.center[1], 5)

    // 3. Bit-packed voxel keys are collision-free across negative & positive coordinates
    const keys = new Set<number>()
    for (const gx of [-1200, -1, 0, 1, 1200]) {
      for (const gy of [-1200, -1, 0, 1, 1200]) {
        for (const gz of [-50, -1, 0, 1, 50]) {
          keys.add(packVoxelKey(gx, gy, gz))
        }
      }
    }
    expect(keys.size).toBe(125)

    // 4. Multi-table SimHash LSH deduplication at 2,000-clip scale (200 clusters x 10 near-dups)
    const templateClip = createSeededOrchestrator().getClip('clip-urban-000970')!
    const clips2k: ClipManifest[] = []
    let rngState = 1337
    const nextRand = () => {
      rngState = (rngState + 0x6d2b79f5) >>> 0
      let r = Math.imul(rngState ^ (rngState >>> 15), 1 | rngState)
      r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r
      return ((r ^ (r >>> 14)) >>> 0) / 4294967296
    }
    for (let c = 0; c < 200; c++) {
      const baseVec = Array.from({ length: 8 }, () => nextRand() * 2 - 1)
      for (let d = 0; d < 10; d++) {
        const emb = baseVec.map((v) => v + (nextRand() - 0.5) * 0.04)
        clips2k.push({
          ...templateClip,
          clipId: `lsh-clip-${c}-${d}`,
          vlmEmbedding: emb,
          uncertaintyScore: 0.9 - d * 0.02,
          shadowDivergenceScore: 0.8,
        })
      }
    }
    const decisions = curateAndRouteClips(clips2k)
    expect(decisions).toHaveLength(2000)
    const dupCount = decisions.filter((d) => d.isNearDuplicate).length
    // 1,800 planted near-duplicates (+ occasional natural 8D cluster overlap verified by exact cosine):
    // 6-table SimHash LSH catches > 97% of true near-duplicates with zero false positives.
    expect(dupCount).toBeGreaterThan(1750)
    expect(dupCount).toBeLessThan(1830)
  })

  it('M4 4D propagation, ASAM OpenLABEL 1.0 export, and Argoverse 2 9-camera adapter work end-to-end', () => {
    const orch = createSeededOrchestrator()

    // 1. 4D Track Propagation forward from frame 0 -> frames 1..5
    const urbanWs = orch.getClipWorkspaceBundle('clip-urban-000970')
    const plan = planTrackPropagationOps(urbanWs.clip, urbanWs.snapshot, {
      trackId: 'trk-lead-car',
      sourceTimestampMs: 0,
    })
    expect(plan.propagatedFrames).toBe(5)
    expect(plan.ops).toHaveLength(5)
    const propagatedSnap = applyCommandOps(urbanWs.snapshot, plan.ops)
    expect(propagatedSnap.world.dynamicTracks['trk-lead-car'].keyframes.length).toBeGreaterThanOrEqual(6)

    // 2. ASAM OpenLABEL 1.0 Export on real 000970 & urban VLA clip
    const realWs = orch.getClipWorkspaceBundle('clip-sustech-000970')
    const realOl = exportClipToOpenLabel(realWs.clip, realWs.snapshot, realWs.commit)
    expect(realOl.openlabel.metadata.schema_version).toBe('1.0.0')
    expect(Object.keys(realOl.openlabel.objects)).toHaveLength(24)
    expect(
      realOl.openlabel.streams.cam_front.stream_properties?.intrinsics_pinhole?.width_px,
    ).toBe(2048)
    const firstCuboid = Object.values(realOl.openlabel.frames['0'].objects)[0].object_data.cuboid[0].val
    const qNorm = Math.hypot(firstCuboid[3], firstCuboid[4], firstCuboid[5], firstCuboid[6])
    expect(qNorm).toBeCloseTo(1.0, 4)

    const urbanOl = exportClipToOpenLabel(urbanWs.clip, urbanWs.snapshot, urbanWs.commit)
    expect(urbanOl.openlabel.actions?.['vla-seg-nudge-01']).toBeDefined()

    // 3. Argoverse 2 9-camera + 5-frame LiDAR Clip adapter
    const t0Ns = 315969904359876000
    const av2 = buildAv2ClipManifestAndSnapshot({
      logId: '02678d04-cc9f-3148-9f95-1ba66347dff9',
      cityName: 'PIT',
      lidarTimestampsNs: [0, 1, 2, 3, 4].map((i) => t0Ns + i * 100_000_000),
      lidarUris: [0, 1, 2, 3, 4].map((i) => `/av2/lidar_${i}.feather`),
      cameras: AV2_DEFAULT_9_CAMERAS.map((c) => ({
        cameraName: c.cameraName,
        widthPx: c.widthPx,
        heightPx: c.heightPx,
        intrinsic: [1200, 0, c.widthPx / 2, 0, 1200, c.heightPx / 2, 0, 0, 1],
        extrinsic: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
        firstFrameUri: `/av2/${c.cameraName}/0.jpg`,
      })),
      annotations: [
        {
          trackUuid: 'av2-car-0001',
          category: 'REGULAR_VEHICLE',
          timestampNs: t0Ns,
          center: [18.2, -1.5, 0.8],
          size: [4.5, 1.9, 1.55],
          yaw: 0.02,
          numInteriorPts: 210,
        },
      ],
    })
    orch.ingestClip(av2.rawClip)
    const av2Pre = orch.runPrelabelAndGate({
      clipId: av2.rawClip.clipId,
      initialSnapshot: av2.snapshot,
    })
    expect(av2.rawClip.sensors.ring_front_center.imageWidth).toBe(1550)
    expect(av2.rawClip.sensors.ring_front_center.imageHeight).toBe(2048)
    expect(av2.rawClip.sensors.ring_front_left.imageWidth).toBe(2048)
    expect(av2.rawClip.sensors.ring_front_left.imageHeight).toBe(1550)
    expect(av2Pre.gateReport.metrics.totalTracks).toBe(1)
  })
})
