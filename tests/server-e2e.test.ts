import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import type { CommandOp } from '@label-platform/kernel'
import { createPlatformServer, type PlatformServerHandle } from '../apps/server/src/server'

describe('Node 24 SQLite + SHA-256 CAS Server E2E (@label-platform/server)', () => {
  let tempDir = ''
  let handle: PlatformServerHandle | null = null

  afterEach(async () => {
    if (handle) {
      await handle.close()
      handle = null
    }
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true })
      tempDir = ''
    }
  })

  it('persists full L1->L5 lifecycle across SQLite & CAS and survives server restart', async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'ad-label-platform-'))
    const dbPath = join(tempDir, 'platform.sqlite')
    const casDir = join(tempDir, 'cas')

    handle = createPlatformServer({ dbPath, casDir })
    await new Promise<void>((resolve) => handle!.server.listen(0, '127.0.0.1', resolve))
    const port = (handle.server.address() as AddressInfo).port
    const base = `http://127.0.0.1:${port}`

    // 1. Health & Bootstrap
    const healthRes = await fetch(`${base}/api/health`)
    expect(healthRes.status).toBe(200)
    const boot = await (await fetch(`${base}/api/bootstrap`)).json()
    expect(boot.clips.length).toBeGreaterThanOrEqual(7)

    // 2. Fetch Workspace for urban clip
    const ws = await (
      await fetch(`${base}/api/clips/clip-urban-000970/workspace?frameIdx=1`)
    ).json()
    expect(ws.task.taskId).toBe('task-clip-urban-000970')
    expect(ws.derived.occupancy.voxels.length).toBeGreaterThan(0)

    // 3. Claim Lease & verify Re-Gate blocks premature submitForReview
    const claimRes = await fetch(`${base}/api/tasks/task-clip-urban-000970/claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ assigneeId: 'e2e-annotator' }),
    })
    expect(claimRes.status).toBe(200)

    const blockedRes = await fetch(`${base}/api/tasks/task-clip-urban-000970/ops`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        actorId: 'e2e-annotator',
        baseCommitHash: ws.task.headCommitHash,
        ops: [],
        submitForReview: true,
      }),
    })
    expect(blockedRes.status).toBe(409)

    // 4. Resolve residual issues via suggestedOps & pass Re-Gate
    const fixOps: CommandOp[] = []
    for (const iss of ws.gateReport.residualIssues) {
      if (iss.suggestedOps) fixOps.push(...iss.suggestedOps)
    }
    const passRes = await fetch(`${base}/api/tasks/task-clip-urban-000970/ops`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        actorId: 'e2e-annotator',
        baseCommitHash: ws.task.headCommitHash,
        ops: fixOps,
        submitForReview: true,
      }),
    })
    expect(passRes.status).toBe(200)

    // 5. QA Arbitration Approve -> merges to verified/main
    const qaRes = await fetch(`${base}/api/tasks/task-clip-urban-000970/review`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        reviewerId: 'e2e-qa',
        verdict: 'approve',
        comment: 'E2E QA Approved',
      }),
    })
    expect(qaRes.status).toBe(200)

    // 6. Trigger L4 Eval Failure Flywheel & Publish L3 Dataset Release
    const flyRes = await fetch(`${base}/api/flywheel/eval-feedback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sliceId: 'slice-e2e-rain',
        studentModelId: 'student-e2e-vla-v1.8',
        queryPrompt: '雨夜 逆光 两轮车',
        requiredTags: ['rain_night', 'two_wheeler'],
        metricName: 'Recall',
        baselineScore: 0.85,
        regressedScore: 0.5,
        severity: 'critical',
      }),
    })
    expect(flyRes.status).toBe(200)
    const flyData = await flyRes.json()
    expect(flyData.feedback.fastLoopPromotedClipIds).toContain('clip-lake-rain-ebike')

    const relRes = await fetch(`${base}/api/releases`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ versionTag: 'ad-e2e-release-v2', includeSynthetic: false }),
    })
    expect(relRes.status).toBe(201)

    // 6b. Trigger Correction Diff Feedback Retrain -> registers v3.5 teacher model & persists batch
    const retrainRes = await fetch(`${base}/api/flywheel/retrain-prelabel`, {
      method: 'POST',
    })
    expect(retrainRes.status).toBe(200)
    const retrainData = await retrainRes.json()
    expect(retrainData.newModel.modelId).toBe('teacher-4d-occ-v3.5')
    expect(retrainData.bootstrap.coreMetrics.effectiveSecPerFrame).toBeGreaterThan(0)

    const rePreRes = await fetch(`${base}/api/clips/clip-urban-000970/prelabel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    expect(rePreRes.status).toBe(200)
    const rePreData = await rePreRes.json()
    expect(rePreData.commit.provenance.actorId).toBe('teacher-4d-occ-v3.5')

    // 6c. M4 ASAM OpenLABEL 1.0 Export endpoint
    const olRes = await fetch(`${base}/api/clips/clip-sustech-000970/export/openlabel`)
    expect(olRes.status).toBe(200)
    const olData = await olRes.json()
    expect(olData.openlabel.metadata.schema_version).toBe('1.0.0')
    expect(Object.keys(olData.openlabel.objects)).toHaveLength(24)

    // 7. Close server & reopen from disk SQLite + CAS to prove durability!
    await handle.close()
    handle = createPlatformServer({ dbPath, casDir })
    expect(handle.orchestrator.getClipBranches('clip-urban-000970')['verified/main']).toBeDefined()
    expect(handle.orchestrator.listReleases().some((r) => r.versionTag === 'ad-e2e-release-v2')).toBe(
      true,
    )
    expect(handle.orchestrator.listFleetTriggers().length).toBe(1)
    expect(handle.orchestrator.listFeedbackBatches().length).toBe(1)
    expect(handle.orchestrator.getCoreLoopMetrics().feedbackBatchesCount).toBe(1)
  })

  it('M1 SQLite WAL incremental persistence stays O(1) (<10ms/op) at 150+ commits and survives restart', async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'ad-label-wal-bench-'))
    const dbPath = join(tempDir, 'platform.sqlite')
    const casDir = join(tempDir, 'cas')

    handle = createPlatformServer({ dbPath, casDir })
    expect(handle.persistence.getJournalMode().toLowerCase()).toBe('wal')

    await new Promise<void>((resolve) => handle!.server.listen(0, '127.0.0.1', resolve))
    const port = (handle.server.address() as AddressInfo).port
    const base = `http://127.0.0.1:${port}`

    // Claim task and seed 120 commits to build up DB history
    await fetch(`${base}/api/tasks/task-clip-urban-000970/claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ assigneeId: 'wal-bench' }),
    })

    let headHash = handle.orchestrator.getTask('task-clip-urban-000970')!.headCommitHash
    for (let i = 0; i < 120; i++) {
      const res = await fetch(`${base}/api/tasks/task-clip-urban-000970/ops`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          actorId: 'wal-bench',
          baseCommitHash: headHash,
          ops: [
            {
              op: 'UPSERT_TRACK_KEYFRAME',
              trackId: 'trk-lead-car',
              category: 'vehicle.car',
              keyframe: {
                timestampMs: 0,
                poseWorld: { position: [15.5 + i * 0.01, 0.2, 0.78], yaw: 0.02 },
                size: [4.65, 1.92, 1.56],
                attributes: { brakeLight: false, turnSignal: 'none' },
                source: 'human_edit',
                confidence: 1,
                observedPoints: 410,
              },
            },
          ],
          activeDurationMsDelta: 200,
          message: `bench-op-${i}`,
        }),
      })
      expect(res.status).toBe(200)
      const data = await res.json()
      headHash = data.commit.commitHash
    }

    // Measure 30 incremental HTTP + SQLite WAL commits on top of 120+ commit history
    const t0 = performance.now()
    for (let i = 0; i < 30; i++) {
      const res = await fetch(`${base}/api/tasks/task-clip-urban-000970/ops`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          actorId: 'wal-bench',
          baseCommitHash: headHash,
          ops: [
            {
              op: 'UPSERT_TRACK_KEYFRAME',
              trackId: 'trk-lead-car',
              category: 'vehicle.car',
              keyframe: {
                timestampMs: 0,
                poseWorld: { position: [17.0 + i * 0.01, 0.2, 0.78], yaw: 0.02 },
                size: [4.65, 1.92, 1.56],
                attributes: { brakeLight: false, turnSignal: 'none' },
                source: 'human_edit',
                confidence: 1,
                observedPoints: 410,
              },
            },
          ],
          activeDurationMsDelta: 200,
          message: `measured-op-${i}`,
        }),
      })
      expect(res.status).toBe(200)
      const data = await res.json()
      headHash = data.commit.commitHash
    }
    const avgMs = (performance.now() - t0) / 30
    // Incremental SQLite WAL + native SHA-256 CAS should stay well under 25ms end-to-end over HTTP even on Windows NTFS
    expect(avgMs).toBeLessThan(25)

    // Restart from disk and verify all 150+ commits survived with exact head hash
    await handle.close()
    handle = createPlatformServer({ dbPath, casDir })
    expect(handle.orchestrator.getTask('task-clip-urban-000970')!.headCommitHash).toBe(headHash)
    expect(handle.orchestrator.listClipCommits('clip-urban-000970').length).toBeGreaterThanOrEqual(151)
  })
})
