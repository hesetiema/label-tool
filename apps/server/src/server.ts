import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import {
  PlatformOrchestrator,
  createSeededOrchestrator,
  exportClipToOpenLabel,
  type CommandOp,
  type EvalFailureSlice,
} from '@label-platform/kernel'
import {
  SqliteCasPersistence,
  type CommitDeltaPayload,
  type SqliteCasOptions,
} from './storage.ts'

export interface PlatformServerHandle {
  server: Server
  orchestrator: PlatformOrchestrator
  persistence: SqliteCasPersistence
  close: () => Promise<void>
}

async function readJsonBody<T>(req: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (!raw) return {} as T
  return JSON.parse(raw) as T
}

function sendJson(res: ServerResponse, statusCode: number, data: unknown): void {
  const body = JSON.stringify(data)
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  })
  res.end(body)
}

export function createPlatformServer(
  storageOptions: SqliteCasOptions = { dbPath: ':memory:', casDir: null },
): PlatformServerHandle {
  const persistence = new SqliteCasPersistence(storageOptions)
  let orchestrator: PlatformOrchestrator

  if (persistence.hasSeededData()) {
    orchestrator = new PlatformOrchestrator(persistence.loadState())
  } else {
    orchestrator = createSeededOrchestrator()
    persistence.saveState(orchestrator.exportState())
  }

  const persistFullState = () => {
    persistence.saveState(orchestrator.exportState())
  }

  const buildBootstrapPayload = () => ({
    metrics: orchestrator.getOverviewMetrics(),
    coreMetrics: orchestrator.getCoreLoopMetrics(),
    ontology: orchestrator.getActiveOntology(),
    models: orchestrator.listModels(),
    clips: orchestrator.listClips(),
    tasks: orchestrator.listTasks(),
    releases: orchestrator.listReleases(),
    fleetTriggers: orchestrator.listFleetTriggers(),
    feedbackBatches: orchestrator.listFeedbackBatches(),
    audits: orchestrator.listAudits(40),
  })

  const server = createServer(async (req, res) => {
    if (req.method === 'OPTIONS') {
      sendJson(res, 204, {})
      return
    }

    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const pathname = url.pathname
    const method = req.method ?? 'GET'

    try {
      if (method === 'GET' && pathname === '/api/health') {
        sendJson(res, 200, {
          ok: true,
          storage: `node:sqlite (${persistence.getJournalMode()}) + native-sha256-cas`,
          ontologyVersion: orchestrator.getActiveOntology().version,
        })
        return
      }

      if (method === 'GET' && pathname === '/api/bootstrap') {
        sendJson(res, 200, buildBootstrapPayload())
        return
      }

      if (method === 'POST' && pathname === '/api/reset-demo') {
        orchestrator = createSeededOrchestrator()
        persistFullState()
        sendJson(res, 200, buildBootstrapPayload())
        return
      }

      if (method === 'POST' && pathname === '/api/curation/funnel') {
        const body = await readJsonBody<{
          boostQueryText?: string
          boostTags?: string[]
          threshold?: number
        }>(req)
        const auditStart = orchestrator.getAuditCount()
        const clips = orchestrator.runCurationFunnel(body)
        persistence.saveClipsAndCurationDelta(clips, orchestrator.listAuditsSince(auditStart))
        sendJson(res, 200, { clips, metrics: orchestrator.getOverviewMetrics() })
        return
      }

      // GET /api/clips/:clipId/workspace
      const wsMatch = pathname.match(/^\/api\/clips\/([^/]+)\/workspace$/)
      if (method === 'GET' && wsMatch) {
        const clipId = decodeURIComponent(wsMatch[1])
        const branch = url.searchParams.get('branch') ?? undefined
        const frameIdx = Number(url.searchParams.get('frameIdx') ?? '0')
        const bundle = orchestrator.getClipWorkspaceBundle(clipId, branch, frameIdx)
        sendJson(res, 200, bundle)
        return
      }

      // GET /api/clips/:clipId/export/openlabel
      const openlabelMatch = pathname.match(/^\/api\/clips\/([^/]+)\/export\/openlabel$/)
      if (method === 'GET' && openlabelMatch) {
        const clipId = decodeURIComponent(openlabelMatch[1])
        const branch = url.searchParams.get('branch') ?? undefined
        const bundle = orchestrator.getClipWorkspaceBundle(clipId, branch, 0)
        const doc = exportClipToOpenLabel(bundle.clip, bundle.snapshot, bundle.commit)
        sendJson(res, 200, doc)
        return
      }

      // GET /api/clips/:clipId/commits
      const commitsMatch = pathname.match(/^\/api\/clips\/([^/]+)\/commits$/)
      if (method === 'GET' && commitsMatch) {
        const clipId = decodeURIComponent(commitsMatch[1])
        sendJson(res, 200, {
          clipId,
          branches: orchestrator.getClipBranches(clipId),
          commits: orchestrator.listClipCommits(clipId),
        })
        return
      }

      // POST /api/clips/:clipId/prelabel
      const prelabelMatch = pathname.match(/^\/api\/clips\/([^/]+)\/prelabel$/)
      if (method === 'POST' && prelabelMatch) {
        const clipId = decodeURIComponent(prelabelMatch[1])
        const body = await readJsonBody<{ modelId?: string }>(req)
        const auditStart = orchestrator.getAuditCount()
        const result = orchestrator.runPrelabelForClip(clipId, body.modelId)
        const snap = orchestrator.getSnapshot(result.commit.commitHash)
        if (snap) {
          persistence.saveCommitDelta({
            commit: result.commit,
            snapshot: snap,
            gateReport: result.gateReport,
            branches: orchestrator.getClipBranches(clipId),
            task: result.spawnedTask,
            costLedger: orchestrator.getCostLedger(clipId),
            audits: orchestrator.listAuditsSince(auditStart),
          })
        }
        sendJson(res, 200, {
          ...result,
          coreMetrics: orchestrator.getCoreLoopMetrics(),
        })
        return
      }

      // POST /api/tasks/:taskId/claim
      const claimMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/claim$/)
      if (method === 'POST' && claimMatch) {
        const taskId = decodeURIComponent(claimMatch[1])
        const body = await readJsonBody<{ assigneeId: string }>(req)
        const task = orchestrator.claimTask(taskId, body.assigneeId || 'annotator-01')
        persistence.saveTaskDelta({ task })
        sendJson(res, 200, { task })
        return
      }

      // POST /api/tasks/:taskId/ops
      const opsMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/ops$/)
      if (method === 'POST' && opsMatch) {
        const taskId = decodeURIComponent(opsMatch[1])
        const body = await readJsonBody<{
          actorId: string
          baseCommitHash: string
          ops: CommandOp[]
          submitForReview?: boolean
          activeDurationMsDelta?: number
          message?: string
        }>(req)
        const auditStart = orchestrator.getAuditCount()
        const result = orchestrator.submitTaskOps({
          taskId,
          actorId: body.actorId || 'annotator-01',
          baseCommitHash: body.baseCommitHash,
          ops: body.ops ?? [],
          submitForReview: body.submitForReview,
          activeDurationMsDelta: body.activeDurationMsDelta,
          message: body.message,
        })
        const snap = orchestrator.getSnapshot(result.commit.commitHash)
        if (snap) {
          persistence.saveCommitDelta({
            commit: result.commit,
            snapshot: snap,
            gateReport: result.gateReport,
            branches: orchestrator.getClipBranches(result.commit.clipId),
            task: result.task,
            costLedger: orchestrator.getCostLedger(result.commit.clipId),
            audits: orchestrator.listAuditsSince(auditStart),
          })
        }
        sendJson(res, 200, { ...result, coreMetrics: orchestrator.getCoreLoopMetrics() })
        return
      }

      // POST /api/tasks/:taskId/review
      const reviewMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/review$/)
      if (method === 'POST' && reviewMatch) {
        const taskId = decodeURIComponent(reviewMatch[1])
        const body = await readJsonBody<{
          reviewerId: string
          verdict: 'approve' | 'reject'
          reasonCode?: string
          comment: string
          activeDurationMsDelta?: number
        }>(req)
        const auditStart = orchestrator.getAuditCount()
        const task = orchestrator.reviewTask({
          taskId,
          reviewerId: body.reviewerId || 'qa-lead-01',
          verdict: body.verdict,
          reasonCode: body.reasonCode,
          comment: body.comment || 'QA Review Completed',
          activeDurationMsDelta: body.activeDurationMsDelta,
        })
        persistence.saveTaskDelta({
          task,
          branches: orchestrator.getClipBranches(task.clipId),
          costLedger: orchestrator.getCostLedger(task.clipId),
          audits: orchestrator.listAuditsSince(auditStart),
        })
        sendJson(res, 200, {
          task,
          metrics: orchestrator.getOverviewMetrics(),
          coreMetrics: orchestrator.getCoreLoopMetrics(),
        })
        return
      }

      // POST /api/releases
      if (method === 'POST' && pathname === '/api/releases') {
        const body = await readJsonBody<{ versionTag: string; includeSynthetic?: boolean }>(req)
        const auditStart = orchestrator.getAuditCount()
        const release = orchestrator.createDatasetRelease({
          versionTag: body.versionTag || `ad-4d-vla-${Date.now()}`,
          includeSynthetic: Boolean(body.includeSynthetic),
        })
        persistence.saveReleaseDelta(release, orchestrator.listAuditsSince(auditStart))
        sendJson(res, 201, { release })
        return
      }

      // POST /api/flywheel/retrain-prelabel
      if (method === 'POST' && pathname === '/api/flywheel/retrain-prelabel') {
        const auditStart = orchestrator.getAuditCount()
        const result = orchestrator.runFeedbackRetrainFromDiffs()
        persistence.saveFeedbackRetrainDelta({
          model: result.newModel,
          batch: result.batch,
          audits: orchestrator.listAuditsSince(auditStart),
        })
        sendJson(res, 200, {
          ...result,
          bootstrap: buildBootstrapPayload(),
        })
        return
      }

      // POST /api/flywheel/eval-feedback
      if (method === 'POST' && pathname === '/api/flywheel/eval-feedback') {
        const slice = await readJsonBody<EvalFailureSlice>(req)
        const auditStart = orchestrator.getAuditCount()
        const feedback = orchestrator.submitEvalFailureSlice(slice)
        const promotedCommits: CommitDeltaPayload[] = []
        for (const clipId of feedback.fastLoopPromotedClipIds) {
          const branches = orchestrator.getClipBranches(clipId)
          const preHash = branches['auto/prelabel']
          const commit = preHash ? orchestrator.getCommit(preHash) : undefined
          const snapshot = preHash ? orchestrator.getSnapshot(preHash) : undefined
          if (commit && snapshot) {
            promotedCommits.push({
              commit,
              snapshot,
              gateReport: commit.gateReportId
                ? orchestrator.getGateReport(commit.gateReportId)
                : undefined,
              branches,
              task: orchestrator.getTask(`task-${clipId}`),
              costLedger: orchestrator.getCostLedger(clipId),
            })
          }
        }
        persistence.saveFlywheelDelta({
          clips: orchestrator.listClips(),
          fleetTrigger: feedback.slowLoopFleetTrigger,
          promotedCommits,
          audits: orchestrator.listAuditsSince(auditStart),
        })
        sendJson(res, 200, {
          feedback,
          bootstrap: buildBootstrapPayload(),
        })
        return
      }

      sendJson(res, 404, { error: 'NOT_FOUND', message: `Route ${method} ${pathname} not found` })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      const status =
        msg.startsWith('CONFLICT:') || msg.startsWith('GATE_BLOCKED:') || msg.startsWith('QA_APPROVE_DENIED:')
          ? 409
          : msg.includes('not found')
            ? 404
            : 400
      sendJson(res, status, { error: 'DOMAIN_ERROR', message: msg })
    }
  })

  return {
    server,
    get orchestrator() {
      return orchestrator
    },
    persistence,
    close: () =>
      new Promise<void>((resolve, reject) => {
        if (!server.listening) {
          persistence.close()
          resolve()
          return
        }
        server.close((err) => {
          persistence.close()
          if (err) reject(err)
          else resolve()
        })
      }),
  }
}
