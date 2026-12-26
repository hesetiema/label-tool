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
})
