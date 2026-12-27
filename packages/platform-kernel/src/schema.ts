/**
 * ============================================================================
 * @label-platform/kernel — Canonical Five-Layer Data Schemas (v2.0.0)
 * ============================================================================
 * Covers:
 *   - Domain 1 (L1): ClipManifest, SensorHealthGate, CurationDecision
 *   - Domain 2 (L2 SSOT): WorldState4D (DynamicTrack4D, StaticEnvironment4D)
 *   - Domain 3 (L2 Derived): DerivedArtifact (Occupancy3D, SceneFlow, OverridePatch)
 *   - Domain 4 (L2 E2E/VLA): E2EAndVLAAnnotation (Actions, Alignment, CoT, Preference)
 *   - Domain 5 (L2 Gate): GateReport & ResidualIssue
 *   - Domain 6 (L3/L4/L5): AnnotationCommit, CommandOp, DatasetRelease, OntologySpec,
 *                          ModelRegistryEntry, WorkTask, TransformRunAudit, Flywheel
 */

export type Vec3 = [number, number, number]

export interface Pose3D {
  position: Vec3
  /** Heading yaw in radians (-PI, PI] around Z-up axis */
  yaw: number
  pitch?: number
  roll?: number
}

export type DataOrigin = 'road_collect' | 'synthetic' | 'golden_seed'

// ============================================================================
// Domain 1 (L1): ClipManifest, Sensor Health Gate & Curation Funnel
// ============================================================================

export interface SensorStreamSpec {
  sensorId: string
  modality: 'lidar' | 'camera' | 'radar' | 'imu' | 'can'
  calibId: string
  /** 4x4 row-major extrinsic to ego or world */
  extrinsic: number[]
  /** 3x3 row-major camera intrinsic */
  intrinsic?: number[]
  distortion?: number[]
  /** Native camera image resolution in pixels for 3D->2D projection scaling */
  imageWidth?: number
  imageHeight?: number
  streamUri: string
}

export interface TimelineFrameRef {
  frameIdx: number
  timestampMs: number
  egoPoseWorld: Pose3D
  egoVelocityMps: number
  egoYawRateRadS: number
  /** Optional zero-copy URI for real frame point cloud or camera image */
  lidarUri?: string
  cameraUri?: string
}

export interface SensorHealthGate {
  calibId: string
  /** Runtime estimated camera-LiDAR dynamic extrinsic drift in degrees */
  dynamicExtrinsicDriftDeg: number
  frameDropRate: number
  clockSyncOffsetUs: number
  piiRedacted: boolean
  geofenceCompliant: boolean
  status: 'healthy' | 'drift_isolated' | 'clock_fault' | 'pending_redaction'
  reasons: string[]
}

export type CurationRoute = 'labeled_pool' | 'self_supervised_stream' | 'quarantined'

export interface CurationDecision {
  clipId: string
  route: CurationRoute
  acquisitionScore: number
  dedupClusterId: string
  isNearDuplicate: boolean
  matchedQueryTags: string[]
  rationale: string
}

export interface ClipManifest {
  clipId: string
  schemaVersion: '2.0.0'
  title: string
  origin: DataOrigin
  tripId: string
  /** Spatial anti-leakage cell (H3-like hex/grid id, e.g. "shanghai-pudong-h3-8831") */
  geoCellId: string
  neighborGeoCells: string[]
  durationMs: number
  calibId: string
  vehicleId: string
  vehicleModelVersion: string
  triggerRuleVersion: string
  triggerTypes: Array<'takeover' | 'aeb' | 'hard_brake' | 'shadow_divergence' | 'fleet_query' | 'routine'>
  sceneTags: string[]
  sceneDescription: string
  /** Normalized 8-dim VLM semantic embedding for cosine search & deduplication */
  vlmEmbedding: number[]
  uncertaintyScore: number
  shadowDivergenceScore: number
  sensors: Record<string, SensorStreamSpec>
  timeline: TimelineFrameRef[]
  healthGate: SensorHealthGate
  curation?: CurationDecision
  /** Optional locked split for golden_test clips */
  lockedSplit?: 'golden_test'
  syntheticParentClipId?: string
}

// ============================================================================
// Domain 2 (L2): WorldState4D — Canonical Single Source of Truth (SSOT)
// ============================================================================

export type VisibilityState = 'visible' | 'partially_occluded' | 'fully_occluded' | 'out_of_range'

export type PrelabelReviewState = 'pending' | 'accepted' | 'modified' | 'rejected'

export interface TrackAttributes {
  brakeLight?: boolean
  turnSignal?: 'none' | 'left' | 'right' | 'hazard'
  doorOpen?: boolean
  emergencySiren?: boolean
}

export interface TrackKeyframe {
  timestampMs: number
  poseWorld: Pose3D
  /** Size [length, width, height] in meters */
  size: Vec3
  velocityWorld?: Vec3
  attributes: TrackAttributes
  source: 'ai_auto' | 'human_edit' | 'golden_truth'
  confidence: number
  /** Observed LiDAR point count at this frame (optional metadata from prelabel/sensor) */
  observedPoints?: number
  reviewState?: PrelabelReviewState
}

export interface VisibilitySpan {
  startMs: number
  endMs: number
  state: VisibilityState
}

export interface DynamicTrack4D {
  trackId: string
  category: string
  isRigid: boolean
  canonicalSize: Vec3
  keyframes: TrackKeyframe[]
  visibilitySpans: VisibilitySpan[]
  reviewState?: PrelabelReviewState
  rejectReasonCode?: string
}

export interface MaterializedBox4D {
  trackId: string
  category: string
  center: Vec3
  size: Vec3
  yaw: number
  isKeyframe: boolean
  visibility: VisibilityState
  confidence: number
  source: 'ai_auto' | 'human_edit' | 'golden_truth' | 'interpolated'
  reviewState?: PrelabelReviewState
  velocityMps: number
  velocityVec: Vec3
  attributes: TrackAttributes
  observedPoints?: number
}

export interface LanePolyline3D {
  laneId: string
  laneType: 'driving' | 'bus' | 'bike' | 'crosswalk' | 'shoulder'
  centerline3d: Vec3[]
  widthM: number
  predecessors: string[]
  successors: string[]
  controlledBySignals: string[]
}

export interface TrafficSignal4D {
  signalId: string
  position3d: Vec3
  stateTimeline: Array<{
    startMs: number
    endMs: number
    color: 'red' | 'yellow' | 'green' | 'unknown'
  }>
}

export interface StaticEnvironment4D {
  lanes: Record<string, LanePolyline3D>
  trafficSignals: Record<string, TrafficSignal4D>
  reconstructionLevel: 'rigid_point_agg' | '3dgs_scene'
  reconstructedAssetCasHash?: string
  /** Optional fitted road ground plane z = a*x + b*y + d (defaults to flat z = 0 when omitted) */
  groundPlane?: { a: number; b: number; d: number }
}

export interface WorldState4D {
  clipId: string
  dynamicTracks: Record<string, DynamicTrack4D>
  staticEnv: StaticEnvironment4D
}

// ============================================================================
// Domain 3 (L2): DerivedArtifact & Sparse Human Override Patches
// ============================================================================

export interface OccupancyVoxel {
  gx: number
  gy: number
  gz: number
  center: Vec3
  category: string
  trackId?: string
}

export interface SceneFlowVector {
  trackId: string
  origin: Vec3
  velocityMps: Vec3
}

export interface HumanOverridePatch {
  patchId: string
  frameIdx: number
  addedVoxels: OccupancyVoxel[]
  removedVoxelKeys: string[]
  reasonCode: string
  authorId: string
}

export interface DerivedArtifact {
  artifactId: string
  clipId: string
  sourceCommitHash: string
  taskType: 'occupancy_3d' | 'scene_flow'
  generatorVersion: string
  voxelSizeM: number
  payloadCasHash: string
  humanOverridePatches: HumanOverridePatch[]
}

// ============================================================================
// Domain 4 (L2): E2E Actions, VLA Alignment, CoT & Preference
// ============================================================================

export type VlaIntentTag =
  | 'lane_change_left'
  | 'lane_change_right'
  | 'nudge_left'
  | 'nudge_right'
  | 'yield_stop'
  | 'accelerate_pass'
  | 'cruise_follow'

export interface GroundingRef {
  refType: 'dynamic_track' | 'lane' | 'traffic_signal'
  refId: string
  role: 'blocking_obstacle' | 'yield_target' | 'target_lane' | 'controlling_signal'
}

export interface InstructionSegment {
  segmentId: string
  instructionText: string
  intentTag: VlaIntentTag
  instructionSpanMs: [number, number]
  executionSpanMs: [number, number]
  groundingRefs: GroundingRef[]
  source: 'vlm_auto' | 'human_verified'
  confidence: number
}

export interface ReasoningChainCoT {
  chainId: string
  anchorTimestampMs: number
  salientEntityIds: string[]
  riskLevel: 'safe' | 'caution' | 'critical'
  rationaleText: string
}

export interface PreferenceComparison {
  comparisonId: string
  anchorTimestampMs: number
  candidates: Array<{
    candidateId: string
    label: string
    waypointsWorld: Vec3[]
    generator: 'human_driver' | 'e2e_planner_v1' | 'e2e_planner_v2'
    safetyViolations: Array<'collision' | 'off_road' | 'red_light' | 'discomfort'>
  }>
  preferredOrder: string[]
  annotatorId: string
}

export interface ActionChannels {
  timestampsMs: number[]
  /** Positive = left steer (CCW in Z-up), Negative = right steer */
  steerRad: number[]
  accelMps2: number[]
  speedMps: number[]
}

export interface E2EAndVLAAnnotation {
  clipId: string
  actionChannels: ActionChannels
  instructionSegments: InstructionSegment[]
  reasoningChains: ReasoningChainCoT[]
  preferenceComparisons: PreferenceComparison[]
}

// ============================================================================
// Domain 5 (L2): Quality Gate Report & Residual Issues
// ============================================================================

export type GateDecision = 'AUTO_APPROVE' | 'ROUTE_TO_HUMAN' | 'REJECT_TO_RECONSTRUCT'

export type IssueCategory =
  | 'LOW_CONFIDENCE'
  | 'ONTOLOGY_SPEC'
  | 'TEMPORAL_KINEMATIC'
  | 'CROSS_TASK_CONFLICT'
  | 'VLA_ACTION_SIGN_MISMATCH'
  | 'GROUNDING_BROKEN'
  | 'SYNTHETIC_VERIFICATION_REQUIRED'
  | 'SENSOR_HEALTH_FAULT'

export interface IssueResolution {
  status: 'open' | 'fixed' | 'accepted_ai' | 'waived'
  actorId: string
  reasonCode?: string
  resolvedAtMs: number
}

export interface ResidualIssue {
  issueId: string
  severity: 'blocker' | 'warning'
  category: IssueCategory
  ruleCode: string
  timestampMs: number
  targetRef: {
    domain: 'track' | 'lane' | 'occ' | 'vla' | 'cot' | 'clip'
    id: string
  }
  /** 3D World coordinate anchor so @scenio/scene-editor AnnotationPlugin can pin it in 3D space */
  worldAnchor?: Vec3
  message: string
  suggestedOps?: CommandOp[]
  resolution?: IssueResolution
}

export interface GateReport {
  reportId: string
  clipId: string
  evaluatedCommitHash: string
  ontologyVersion: string
  decision: GateDecision
  evaluatedAtMs: number
  metrics: {
    meanTrackConfidence: number
    totalTracks: number
    blockerCount: number
    warningCount: number
    unresolvedBlockerCount: number
    autoApprovableTrackRatio: number
  }
  residualIssues: ResidualIssue[]
}

// ============================================================================
// Domain 6 (L3 / L4 / L5): Git-for-Data Commits, Ontology, Tasks & Flywheel
// ============================================================================

export type CommandOp =
  | {
      op: 'UPSERT_TRACK_KEYFRAME'
      trackId: string
      category?: string
      keyframe: TrackKeyframe
    }
  | {
      op: 'DELETE_TRACK'
      trackId: string
    }
  | {
      op: 'UPDATE_TRACK_META'
      trackId: string
      category?: string
      canonicalSize?: Vec3
      visibilitySpans?: VisibilitySpan[]
    }
  | {
      op: 'SPLIT_TRACK'
      sourceTrackId: string
      newTrackId: string
      splitAtMs: number
    }
  | {
      op: 'MERGE_TRACKS'
      primaryTrackId: string
      secondaryTrackId: string
    }
  | {
      op: 'UPSERT_LANE'
      lane: LanePolyline3D
    }
  | {
      op: 'UPSERT_VLA_SEGMENT'
      segment: InstructionSegment
    }
  | {
      op: 'UPSERT_COT_CHAIN'
      chain: ReasoningChainCoT
    }
  | {
      op: 'SET_PREFERENCE_ORDER'
      comparisonId: string
      preferredOrder: string[]
      annotatorId: string
    }
  | {
      op: 'APPLY_OCC_OVERRIDE_PATCH'
      patch: HumanOverridePatch
    }
  | {
      op: 'RESOLVE_RESIDUAL_ISSUE'
      issueId: string
      resolution: IssueResolution
    }
  | {
      op: 'REVIEW_PRELABEL_TRACK'
      trackId: string
      decision: 'accepted' | 'rejected'
      actorId: string
      reasonCode?: string
    }

export interface AnnotationSnapshot {
  clipId: string
  ontologyVersion: string
  world: WorldState4D
  vla: E2EAndVLAAnnotation
  occOverrides: HumanOverridePatch[]
  issueResolutions: Record<string, IssueResolution>
}

export interface AnnotationCommit {
  commitHash: string
  parentHashes: string[]
  branch: string
  clipId: string
  ontologyVersion: string
  calibId: string
  createdAtMs: number
  ops: CommandOp[]
  provenance: {
    actorType: 'teacher_model' | 'human_annotator' | 'human_reviewer' | 'system_merge'
    actorId: string
    prelabelRunId?: string
    taskId?: string
    attempt?: number
  }
  gateReportId?: string
  message: string
}

export interface CategorySpecRule {
  category: string
  displayName: string
  colorHex: string
  isRigid: boolean
  defaultSize: Vec3
  minSize: Vec3
  maxSize: Vec3
  maxSpeedMps: number
  minVisiblePoints: number
}

export interface VlaIntentSpecRule {
  intentTag: VlaIntentTag
  expectedSteerSign: 'positive' | 'negative' | 'neutral' | 'any'
  minAbsSteerRad?: number
  expectedAccelSign: 'positive' | 'negative' | 'any'
  minAbsAccelMps2?: number
}

export interface OntologySpec {
  ontologyId: string
  version: string // SemVer immutable
  publishedAtMs: number
  immutable: true
  categories: Record<string, CategorySpecRule>
  vlaIntentRules: Record<VlaIntentTag, VlaIntentSpecRule>
}

export interface ModelRegistryEntry {
  modelId: string
  role: 'teacher_4d' | 'teacher_vlm' | 'student_e2e' | 'qa_anomaly_detector'
  version: string
  immutableDigest: string
  registeredAtMs: number
  evalMetrics: Record<string, number>
}

export type WorkSkill = 'geometry_3d' | 'driving_expert_vla'

export type TaskStatus =
  | 'queued'
  | 'leased'
  | 'submitted_for_review'
  | 'rejected_rework'
  | 'approved'

export interface ConsistencyMetrics {
  meanBevIoU: number
  detectionF1: number
  cohenKappa: number
  consistencyScore: number
  matchedPairs: number
  falsePositives: number
  falseNegatives: number
}

export interface CorrectionDiffRecord {
  clipId: string
  trackId: string
  outcome: 'accepted' | 'modified' | 'rejected' | 'human_added'
  prelabelCategory?: string
  verifiedCategory?: string
  bevIoU?: number
  deltaCenterM?: number
  deltaYawDeg?: number
  reasonCode?: string
}

export interface PrelabelFeedbackBatch {
  batchId: string
  sourceTeacherModelId: string
  nextTeacherModelId: string
  createdAtMs: number
  clipIds: string[]
  summary: {
    accepted: number
    modified: number
    rejected: number
    humanAdded: number
    avgConsistencyBefore: number
  }
  records: CorrectionDiffRecord[]
}

export interface CoreLoopMetrics {
  effectiveSecPerFrame: number
  reworkRate: number
  consistencyScore: number
  consistencyDetail: {
    meanBevIoU: number
    detectionF1: number
    cohenKappa: number
  }
  reviewedFrames: number
  totalSubmittedTasks: number
  reworkedTasks: number
  pendingPrelabelTracks: number
  feedbackBatchesCount: number
}

export interface WorkTask {
  taskId: string
  batchId: string
  clipId: string
  baseCommitHash: string
  headCommitHash: string
  skillRequired: WorkSkill
  status: TaskStatus
  priority: 'p0_blocker' | 'p1_high' | 'p2_normal'
  attempt: number
  isGoldenSeed: boolean
  goldenExpectedTrackCount?: number
  activeDurationMs?: number
  framesReviewedCount?: number
  lastConsistency?: ConsistencyMetrics
  lease?: {
    assigneeId: string
    leasedAtMs: number
    expiresAtMs: number
  }
  residualIssueCount: number
  slaDeadlineMs: number
  budgetUnits: number
  reviewHistory: Array<{
    attempt: number
    reviewerId: string
    verdict: 'approve' | 'reject'
    reasonCode?: string
    comment: string
    reviewedAtMs: number
    blindMatchScore?: number
    consistencyScore?: number
  }>
}

export interface TransformRunAudit {
  runId: string
  stage:
    | 'ingest_health'
    | 'curation_funnel'
    | 'prelabel_4d'
    | 'gate_eval'
    | 'hitl_commit'
    | 'qa_arbitration'
    | 'dataset_release'
    | 'flywheel_feedback'
  clipId?: string
  actorId: string
  inputRefs: string[]
  outputRefs: string[]
  eventTimeMs: number
  recordedTimeMs: number
  summary: string
}

export interface ClipCostLedger {
  clipId: string
  ingestStorageCostUsd: number
  gpuReconstructCostUsd: number
  gpuPrelabelCostUsd: number
  humanResidualReviewCostUsd: number
  totalCostUsd: number
  humanMinutesSpent: number
  attributedMetricGainPct: number
}

export interface FourTuplePin {
  clipId: string
  commitHash: string
  ontologyVersion: string
  calibId: string
  split: 'train' | 'val' | 'golden_test'
  origin: DataOrigin
  geoCellId: string
  tripId: string
}

export interface DataCard {
  totalLabeledClips: number
  totalSelfSupervisedClips: number
  splitCounts: { train: number; val: number; golden_test: number }
  originCounts: Record<DataOrigin, number>
  autoApprovedRatio: number
  sceneTagHistogram: Record<string, number>
  spatioTemporalLeakagePassed: boolean
  leakageAuditNote: string
}

export interface DatasetRelease {
  releaseId: string
  versionTag: string
  createdAtMs: number
  ontologyVersion: string
  includeSynthetic: boolean
  pins: FourTuplePin[]
  selfSupervisedClipIds: string[]
  dataCard: DataCard
}

export interface EvalFailureSlice {
  sliceId: string
  studentModelId: string
  queryPrompt: string
  requiredTags: string[]
  metricName: string
  baselineScore: number
  regressedScore: number
  severity: 'high' | 'critical'
}

export interface FleetTriggerRule {
  ruleId: string
  version: string
  createdFromSliceId: string
  targetSceneTags: string[]
  edgeQueryExpression: string
  dailyQuotaClips: number
  active: boolean
  createdAtMs: number
}

export interface FlywheelFeedbackResult {
  sliceId: string
  fastLoopPromotedClipIds: string[]
  fastLoopSpawnedTaskIds: string[]
  slowLoopFleetTrigger: FleetTriggerRule
}
