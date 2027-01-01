import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type {
  AnnotationCommit,
  AnnotationSnapshot,
  ClipCostLedger,
  ClipManifest,
  DatasetRelease,
  FleetTriggerRule,
  GateReport,
  ModelRegistryEntry,
  PlatformPersistentState,
  PrelabelFeedbackBatch,
  TransformRunAudit,
  WorkTask,
} from '@label-platform/kernel'

export interface SqliteCasOptions {
  /** Path to SQLite file, or ':memory:' for isolated tests */
  dbPath: string
  /** Directory for SHA-256 Content-Addressed Storage blobs; null keeps CAS in memory */
  casDir: string | null
  /** Maximum cached CAS blobs in memory LRU (default 256) */
  casLruCapacity?: number
}

export interface CommitDeltaPayload {
  commit: AnnotationCommit
  snapshot: AnnotationSnapshot
  gateReport?: GateReport
  branches: Record<string, string>
  task?: WorkTask
  costLedger?: ClipCostLedger
  audits?: TransformRunAudit[]
}

export interface TaskDeltaPayload {
  task: WorkTask
  branches?: Record<string, string>
  costLedger?: ClipCostLedger
  audits?: TransformRunAudit[]
}

/**
 * Relational SQLite (WAL) + native SHA-256 Content-Addressed Storage (CAS) persistence adapter.
 *
 * - Metadata, version DAG, branches, tasks, gate reports, releases, and bitemporal audits
 *   live in indexed SQLite tables with `journal_mode = WAL` and incremental delta upserts.
 * - Heavy `AnnotationSnapshot` payloads are stored immutable in CAS by native C++ SHA-256
 *   digest with a bounded in-memory LRU cache so identical snapshots deduplicate automatically.
 */
export class SqliteCasPersistence {
  private db: DatabaseSync
  private casDir: string | null
  private casLruCapacity: number
  private casLru = new Map<string, string>()

  constructor(options: SqliteCasOptions) {
    this.db = new DatabaseSync(options.dbPath)
    this.casDir = options.casDir
    this.casLruCapacity = Math.max(16, options.casLruCapacity ?? 256)
    if (this.casDir && !existsSync(this.casDir)) {
      mkdirSync(this.casDir, { recursive: true })
    }
    this.initSchema()
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA cache_size = -64000;
      PRAGMA temp_store = MEMORY;

      CREATE TABLE IF NOT EXISTS kv_meta (
        key TEXT PRIMARY KEY,
        value_text TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS ontologies (
        version TEXT PRIMARY KEY,
        payload_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS models (
        model_id TEXT PRIMARY KEY,
        role TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS clips (
        clip_id TEXT PRIMARY KEY,
        route TEXT NOT NULL,
        health_status TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS commits (
        commit_hash TEXT PRIMARY KEY,
        clip_id TEXT NOT NULL,
        branch TEXT NOT NULL,
        snapshot_cas_hash TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        payload_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS branches (
        clip_id TEXT NOT NULL,
        branch_name TEXT NOT NULL,
        commit_hash TEXT NOT NULL,
        PRIMARY KEY (clip_id, branch_name)
      );
      CREATE TABLE IF NOT EXISTS gate_reports (
        report_id TEXT PRIMARY KEY,
        clip_id TEXT NOT NULL,
        decision TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS tasks (
        task_id TEXT PRIMARY KEY,
        clip_id TEXT NOT NULL,
        status TEXT NOT NULL,
        skill TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS releases (
        release_id TEXT PRIMARY KEY,
        version_tag TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        payload_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS fleet_triggers (
        rule_id TEXT PRIMARY KEY,
        created_at_ms INTEGER NOT NULL,
        payload_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS feedback_batches (
        batch_id TEXT PRIMARY KEY,
        created_at_ms INTEGER NOT NULL,
        payload_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS cost_ledgers (
        clip_id TEXT PRIMARY KEY,
        payload_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS audits (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT UNIQUE NOT NULL,
        stage TEXT NOT NULL,
        event_time_ms INTEGER NOT NULL,
        payload_json TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_commits_clip ON commits(clip_id, created_at_ms DESC);
      CREATE INDEX IF NOT EXISTS idx_tasks_clip ON tasks(clip_id, status);
      CREATE INDEX IF NOT EXISTS idx_audits_event_time ON audits(event_time_ms DESC);
    `)
  }

  hasSeededData(): boolean {
    const row = this.db.prepare('SELECT COUNT(*) as cnt FROM clips').get() as { cnt: number }
    return (row?.cnt ?? 0) > 0
  }

  getJournalMode(): string {
    const row = this.db.prepare('PRAGMA journal_mode').get() as { journal_mode: string } | undefined
    return row?.journal_mode ?? 'unknown'
  }

  private setLru(digest: string, json: string): void {
    if (this.casLru.has(digest)) {
      this.casLru.delete(digest)
    } else if (this.casDir && this.casLru.size >= this.casLruCapacity) {
      // Only evict when backed by disk CAS; in-memory mode must keep all blobs addressable
      const oldestKey = this.casLru.keys().next().value
      if (oldestKey !== undefined) {
        this.casLru.delete(oldestKey)
      }
    }
    this.casLru.set(digest, json)
  }

  putCasSnapshot(snapshot: AnnotationSnapshot): string {
    const json = JSON.stringify(snapshot)
    const digest = createHash('sha256').update(json).digest('hex')
    if (this.casDir) {
      const subDir = join(this.casDir, digest.slice(0, 2))
      if (!existsSync(subDir)) mkdirSync(subDir, { recursive: true })
      const target = join(subDir, `${digest}.json`)
      if (!existsSync(target)) {
        writeFileSync(target, json, 'utf8')
      }
    }
    this.setLru(digest, json)
    return digest
  }

  getCasSnapshot(casHash: string): AnnotationSnapshot {
    const cached = this.casLru.get(casHash)
    if (cached !== undefined) {
      this.casLru.delete(casHash)
      this.casLru.set(casHash, cached)
      return JSON.parse(cached) as AnnotationSnapshot
    }
    if (this.casDir) {
      const target = join(this.casDir, casHash.slice(0, 2), `${casHash}.json`)
      const raw = readFileSync(target, 'utf8')
      this.setLru(casHash, raw)
      return JSON.parse(raw) as AnnotationSnapshot
    }
    throw new Error(`CAS blob missing for hash ${casHash}`)
  }

  private runInTransaction(fn: () => void): void {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      fn()
      this.db.exec('COMMIT')
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }
  }

  private upsertAudits(audits?: TransformRunAudit[]): void {
    if (!audits || audits.length === 0) return
    const stmt = this.db.prepare(
      'INSERT OR IGNORE INTO audits (run_id, stage, event_time_ms, payload_json) VALUES (?, ?, ?, ?)',
    )
    for (const a of audits) {
      stmt.run(a.runId, a.stage, a.eventTimeMs, JSON.stringify(a))
    }
  }

  private upsertBranches(clipId: string, branches?: Record<string, string>): void {
    if (!branches) return
    const stmt = this.db.prepare(
      'INSERT OR REPLACE INTO branches (clip_id, branch_name, commit_hash) VALUES (?, ?, ?)',
    )
    for (const [branchName, hash] of Object.entries(branches)) {
      stmt.run(clipId, branchName, hash)
    }
  }

  private upsertCostLedger(ledger?: ClipCostLedger): void {
    if (!ledger) return
    this.db
      .prepare('INSERT OR REPLACE INTO cost_ledgers (clip_id, payload_json) VALUES (?, ?)')
      .run(ledger.clipId, JSON.stringify(ledger))
  }

  private upsertTask(task?: WorkTask): void {
    if (!task) return
    this.db
      .prepare(
        'INSERT OR REPLACE INTO tasks (task_id, clip_id, status, skill, payload_json) VALUES (?, ?, ?, ?, ?)',
      )
      .run(task.taskId, task.clipId, task.status, task.skillRequired, JSON.stringify(task))
  }

  private upsertCommitRecord(payload: CommitDeltaPayload): void {
    const casHash = this.putCasSnapshot(payload.snapshot)
    this.db
      .prepare(
        'INSERT OR REPLACE INTO commits (commit_hash, clip_id, branch, snapshot_cas_hash, created_at_ms, payload_json) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(
        payload.commit.commitHash,
        payload.commit.clipId,
        payload.commit.branch,
        casHash,
        payload.commit.createdAtMs,
        JSON.stringify(payload.commit),
      )

    if (payload.gateReport) {
      this.db
        .prepare(
          'INSERT OR REPLACE INTO gate_reports (report_id, clip_id, decision, payload_json) VALUES (?, ?, ?, ?)',
        )
        .run(
          payload.gateReport.reportId,
          payload.gateReport.clipId,
          payload.gateReport.decision,
          JSON.stringify(payload.gateReport),
        )
    }

    this.upsertBranches(payload.commit.clipId, payload.branches)
    this.upsertTask(payload.task)
    this.upsertCostLedger(payload.costLedger)
    this.upsertAudits(payload.audits)
  }

  /** O(1) incremental persistence for prelabel commits and HITL `/ops` commits. */
  saveCommitDelta(payload: CommitDeltaPayload): void {
    this.runInTransaction(() => {
      this.upsertCommitRecord(payload)
    })
  }

  /** O(1) incremental persistence for task claim and QA review/arbitration. */
  saveTaskDelta(payload: TaskDeltaPayload): void {
    this.runInTransaction(() => {
      this.upsertTask(payload.task)
      this.upsertBranches(payload.task.clipId, payload.branches)
      this.upsertCostLedger(payload.costLedger)
      this.upsertAudits(payload.audits)
    })
  }

  /** Incremental persistence for L1.5 curation funnel reranking. */
  saveClipsAndCurationDelta(clips: ClipManifest[], audits?: TransformRunAudit[]): void {
    this.runInTransaction(() => {
      const stmt = this.db.prepare(
        'INSERT OR REPLACE INTO clips (clip_id, route, health_status, payload_json) VALUES (?, ?, ?, ?)',
      )
      for (const c of clips) {
        stmt.run(
          c.clipId,
          c.curation?.route ?? 'self_supervised_stream',
          c.healthGate.status,
          JSON.stringify(c),
        )
      }
      this.upsertAudits(audits)
    })
  }

  /** O(1) incremental persistence for L3 DatasetRelease creation. */
  saveReleaseDelta(release: DatasetRelease, audits?: TransformRunAudit[]): void {
    this.runInTransaction(() => {
      this.db
        .prepare(
          'INSERT OR REPLACE INTO releases (release_id, version_tag, created_at_ms, payload_json) VALUES (?, ?, ?, ?)',
        )
        .run(release.releaseId, release.versionTag, release.createdAtMs, JSON.stringify(release))
      this.upsertAudits(audits)
    })
  }

  /** O(1) incremental persistence for L4 Teacher model feedback retrain. */
  saveFeedbackRetrainDelta(params: {
    model: ModelRegistryEntry
    batch: PrelabelFeedbackBatch
    audits?: TransformRunAudit[]
  }): void {
    this.runInTransaction(() => {
      this.db
        .prepare('INSERT OR REPLACE INTO models (model_id, role, payload_json) VALUES (?, ?, ?)')
        .run(params.model.modelId, params.model.role, JSON.stringify(params.model))
      this.db
        .prepare(
          'INSERT OR REPLACE INTO feedback_batches (batch_id, created_at_ms, payload_json) VALUES (?, ?, ?)',
        )
        .run(params.batch.batchId, params.batch.createdAtMs, JSON.stringify(params.batch))
      this.upsertAudits(params.audits)
    })
  }

  /** Incremental persistence for L4 Dual-Speed Eval Failure Flywheel. */
  saveFlywheelDelta(params: {
    clips: ClipManifest[]
    fleetTrigger: FleetTriggerRule
    promotedCommits: CommitDeltaPayload[]
    audits?: TransformRunAudit[]
  }): void {
    this.runInTransaction(() => {
      const insClip = this.db.prepare(
        'INSERT OR REPLACE INTO clips (clip_id, route, health_status, payload_json) VALUES (?, ?, ?, ?)',
      )
      for (const c of params.clips) {
        insClip.run(
          c.clipId,
          c.curation?.route ?? 'self_supervised_stream',
          c.healthGate.status,
          JSON.stringify(c),
        )
      }
      for (const promoted of params.promotedCommits) {
        this.upsertCommitRecord(promoted)
      }
      this.db
        .prepare(
          'INSERT OR REPLACE INTO fleet_triggers (rule_id, created_at_ms, payload_json) VALUES (?, ?, ?)',
        )
        .run(
          params.fleetTrigger.ruleId,
          params.fleetTrigger.createdAtMs,
          JSON.stringify(params.fleetTrigger),
        )
      this.upsertAudits(params.audits)
    })
  }

  /** Full replace — reserved for initial database seeding and explicit `/api/reset-demo`. */
  saveState(state: PlatformPersistentState): void {
    this.runInTransaction(() => {
      this.db.exec(`
        DELETE FROM kv_meta;
        DELETE FROM ontologies;
        DELETE FROM models;
        DELETE FROM clips;
        DELETE FROM commits;
        DELETE FROM branches;
        DELETE FROM gate_reports;
        DELETE FROM tasks;
        DELETE FROM releases;
        DELETE FROM fleet_triggers;
        DELETE FROM feedback_batches;
        DELETE FROM cost_ledgers;
        DELETE FROM audits;
      `)

      this.db
        .prepare('INSERT INTO kv_meta (key, value_text) VALUES (?, ?)')
        .run('activeOntologyVersion', state.activeOntologyVersion)

      const insOnt = this.db.prepare(
        'INSERT INTO ontologies (version, payload_json) VALUES (?, ?)',
      )
      for (const ont of Object.values(state.ontologies)) {
        insOnt.run(ont.version, JSON.stringify(ont))
      }

      const insModel = this.db.prepare(
        'INSERT INTO models (model_id, role, payload_json) VALUES (?, ?, ?)',
      )
      for (const m of Object.values(state.models)) {
        insModel.run(m.modelId, m.role, JSON.stringify(m))
      }

      const insClip = this.db.prepare(
        'INSERT INTO clips (clip_id, route, health_status, payload_json) VALUES (?, ?, ?, ?)',
      )
      for (const c of Object.values(state.clips)) {
        insClip.run(
          c.clipId,
          c.curation?.route ?? 'self_supervised_stream',
          c.healthGate.status,
          JSON.stringify(c),
        )
      }

      const insCommit = this.db.prepare(
        'INSERT INTO commits (commit_hash, clip_id, branch, snapshot_cas_hash, created_at_ms, payload_json) VALUES (?, ?, ?, ?, ?, ?)',
      )
      for (const commit of Object.values(state.commits)) {
        const snap = state.snapshotsByCommit[commit.commitHash]
        const casHash = this.putCasSnapshot(snap)
        insCommit.run(
          commit.commitHash,
          commit.clipId,
          commit.branch,
          casHash,
          commit.createdAtMs,
          JSON.stringify(commit),
        )
      }

      const insBranch = this.db.prepare(
        'INSERT INTO branches (clip_id, branch_name, commit_hash) VALUES (?, ?, ?)',
      )
      for (const [clipId, branchMap] of Object.entries(state.branches)) {
        for (const [branchName, hash] of Object.entries(branchMap)) {
          insBranch.run(clipId, branchName, hash)
        }
      }

      const insGate = this.db.prepare(
        'INSERT INTO gate_reports (report_id, clip_id, decision, payload_json) VALUES (?, ?, ?, ?)',
      )
      for (const g of Object.values(state.gateReports)) {
        insGate.run(g.reportId, g.clipId, g.decision, JSON.stringify(g))
      }

      const insTask = this.db.prepare(
        'INSERT INTO tasks (task_id, clip_id, status, skill, payload_json) VALUES (?, ?, ?, ?, ?)',
      )
      for (const t of Object.values(state.tasks)) {
        insTask.run(t.taskId, t.clipId, t.status, t.skillRequired, JSON.stringify(t))
      }

      const insRel = this.db.prepare(
        'INSERT INTO releases (release_id, version_tag, created_at_ms, payload_json) VALUES (?, ?, ?, ?)',
      )
      for (const r of Object.values(state.releases)) {
        insRel.run(r.releaseId, r.versionTag, r.createdAtMs, JSON.stringify(r))
      }

      const insTrig = this.db.prepare(
        'INSERT INTO fleet_triggers (rule_id, created_at_ms, payload_json) VALUES (?, ?, ?)',
      )
      for (const f of Object.values(state.fleetTriggers)) {
        insTrig.run(f.ruleId, f.createdAtMs, JSON.stringify(f))
      }

      const insFb = this.db.prepare(
        'INSERT INTO feedback_batches (batch_id, created_at_ms, payload_json) VALUES (?, ?, ?)',
      )
      for (const fb of Object.values(state.feedbackBatches ?? {})) {
        insFb.run(fb.batchId, fb.createdAtMs, JSON.stringify(fb))
      }

      const insLedger = this.db.prepare(
        'INSERT INTO cost_ledgers (clip_id, payload_json) VALUES (?, ?)',
      )
      for (const l of Object.values(state.costLedgers)) {
        insLedger.run(l.clipId, JSON.stringify(l))
      }

      const insAudit = this.db.prepare(
        'INSERT INTO audits (run_id, stage, event_time_ms, payload_json) VALUES (?, ?, ?, ?)',
      )
      for (const a of state.audits) {
        insAudit.run(a.runId, a.stage, a.eventTimeMs, JSON.stringify(a))
      }
    })
  }

  loadState(): PlatformPersistentState {
    const metaRow = this.db
      .prepare('SELECT value_text FROM kv_meta WHERE key = ?')
      .get('activeOntologyVersion') as { value_text: string } | undefined

    const state: PlatformPersistentState = {
      ontologies: {},
      activeOntologyVersion: metaRow?.value_text ?? '2.1.0',
      models: {},
      clips: {},
      commits: {},
      snapshotsByCommit: {},
      branches: {},
      gateReports: {},
      tasks: {},
      releases: {},
      fleetTriggers: {},
      feedbackBatches: {},
      costLedgers: {},
      audits: [],
    }

    for (const r of this.db.prepare('SELECT payload_json FROM ontologies').all() as Array<{
      payload_json: string
    }>) {
      const item = JSON.parse(r.payload_json)
      state.ontologies[item.version] = item
    }

    for (const r of this.db.prepare('SELECT payload_json FROM models').all() as Array<{
      payload_json: string
    }>) {
      const item = JSON.parse(r.payload_json)
      state.models[item.modelId] = item
    }

    for (const r of this.db.prepare('SELECT payload_json FROM clips').all() as Array<{
      payload_json: string
    }>) {
      const item = JSON.parse(r.payload_json)
      state.clips[item.clipId] = item
    }

    for (const r of this.db
      .prepare('SELECT commit_hash, snapshot_cas_hash, payload_json FROM commits')
      .all() as Array<{ commit_hash: string; snapshot_cas_hash: string; payload_json: string }>) {
      state.commits[r.commit_hash] = JSON.parse(r.payload_json)
      state.snapshotsByCommit[r.commit_hash] = this.getCasSnapshot(r.snapshot_cas_hash)
    }

    for (const r of this.db
      .prepare('SELECT clip_id, branch_name, commit_hash FROM branches')
      .all() as Array<{ clip_id: string; branch_name: string; commit_hash: string }>) {
      state.branches[r.clip_id] = state.branches[r.clip_id] ?? {}
      state.branches[r.clip_id][r.branch_name] = r.commit_hash
    }

    for (const r of this.db.prepare('SELECT payload_json FROM gate_reports').all() as Array<{
      payload_json: string
    }>) {
      const item = JSON.parse(r.payload_json)
      state.gateReports[item.reportId] = item
    }

    for (const r of this.db.prepare('SELECT payload_json FROM tasks').all() as Array<{
      payload_json: string
    }>) {
      const item = JSON.parse(r.payload_json)
      state.tasks[item.taskId] = item
    }

    for (const r of this.db.prepare('SELECT payload_json FROM releases').all() as Array<{
      payload_json: string
    }>) {
      const item = JSON.parse(r.payload_json)
      state.releases[item.releaseId] = item
    }

    for (const r of this.db.prepare('SELECT payload_json FROM fleet_triggers').all() as Array<{
      payload_json: string
    }>) {
      const item = JSON.parse(r.payload_json)
      state.fleetTriggers[item.ruleId] = item
    }

    for (const r of this.db.prepare('SELECT payload_json FROM feedback_batches').all() as Array<{
      payload_json: string
    }>) {
      const item = JSON.parse(r.payload_json)
      state.feedbackBatches[item.batchId] = item
    }

    for (const r of this.db.prepare('SELECT payload_json FROM cost_ledgers').all() as Array<{
      payload_json: string
    }>) {
      const item = JSON.parse(r.payload_json)
      state.costLedgers[item.clipId] = item
    }

    for (const r of this.db
      .prepare('SELECT payload_json FROM audits ORDER BY seq ASC')
      .all() as Array<{ payload_json: string }>) {
      state.audits.push(JSON.parse(r.payload_json))
    }

    return state
  }

  close(): void {
    this.db.close()
  }
}
