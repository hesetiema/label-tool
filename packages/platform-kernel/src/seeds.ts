import { DEFAULT_ONTOLOGY_V2_1 } from './ontology.ts'
import { PlatformOrchestrator } from './orchestrator.ts'
import { buildReal000970ClipAndSnapshot } from './real000970.ts'
import type { AnnotationSnapshot, TimelineFrameRef } from './schema.ts'
import { createEmptySnapshot } from './world4d.ts'

function buildTimeline(
  frameCount: number,
  stepMs: number,
  egoSpeedMps: number,
  realFrameZero?: { lidarUri: string; cameraUri: string },
): TimelineFrameRef[] {
  const out: TimelineFrameRef[] = []
  for (let i = 0; i < frameCount; i++) {
    const ts = i * stepMs
    const x = (ts / 1000) * egoSpeedMps
    out.push({
      frameIdx: i,
      timestampMs: ts,
      egoPoseWorld: { position: [Number(x.toFixed(2)), 0, 0], yaw: 0 },
      egoVelocityMps: egoSpeedMps,
      egoYawRateRadS: 0,
      lidarUri: i === 0 && realFrameZero ? realFrameZero.lidarUri : undefined,
      cameraUri: i === 0 && realFrameZero ? realFrameZero.cameraUri : undefined,
    })
  }
  return out
}

const DEFAULT_FRONT_CALIB_EXTRINSIC = [
  0.0068, -0.9999, -0.008, 0.012,
  -0.014, 0.0079, -0.9998, -0.072,
  0.9998, 0.0069, -0.0139, -0.26,
  0, 0, 0, 1,
]

const DEFAULT_FRONT_CALIB_INTRINSIC = [1045.2, 0, 960, 0, 1045.2, 540, 0, 0, 1]

/**
 * Create a pre-populated Five-Layer PlatformOrchestrator demonstrating every key scenario:
 *  1. `clip-urban-000970`: Real LiDAR + Front Camera Urban Intersection (with Low-Confidence VRU + VLA Action-Sign Conflict)
 *  2. `clip-highway-autopass`: High-confidence 4D Highway Cruise -> Auto-Pass Bypass directly into `verified/main`
 *  3. `clip-rain-night-vru`: Rain-night unprotected turn -> Kinematic Heading Flip + Broken CoT Grounding
 *  4. `clip-synth-3dgs-cutin`: `origin=synthetic` 3DGS Counterfactual Close Cut-in -> Forced Gate Verification + Oversized Truck Spec Error
 *  5. `clip-routine-worldmodel` & `clip-lake-rain-ebike`: Healthy `self_supervised_stream` clips (the second gets promoted when L4 Fast-Loop runs!)
 *  6. `clip-drift-fault-09`: Online Camera Extrinsic Drift 0.68° -> Fused by L1 Sensor Health Gate (`drift_isolated`)
 *  7. `clip-golden-benchmark-01`: Frozen `golden_test` clip enforcing GeoCell×Trip Anti-Leakage Firewall
 */
export function createSeededOrchestrator(baseTimeMs = 1766780000000): PlatformOrchestrator {
  const orch = new PlatformOrchestrator()

  // Register Teacher / Student / QA Models in L3 ModelRegistry
  orch.registerModel({
    modelId: 'teacher-4d-occ-v3.4',
    role: 'teacher_4d',
    version: '3.4.0',
    immutableDigest: 'sha256:9f84c2e1b30a71d8',
    registeredAtMs: baseTimeMs - 86400000 * 5,
    evalMetrics: { mAP_3D: 0.784, NDS: 0.812, Occ_IoU: 0.743 },
  })
  orch.registerModel({
    modelId: 'teacher-vlm-cot-v2.1',
    role: 'teacher_vlm',
    version: '2.1.0',
    immutableDigest: 'sha256:4a17d9c20f51ee02',
    registeredAtMs: baseTimeMs - 86400000 * 4,
    evalMetrics: { grounding_acc: 0.912, action_align_f1: 0.865 },
  })
  orch.registerModel({
    modelId: 'student-e2e-vla-v1.8',
    role: 'student_e2e',
    version: '1.8.0',
    immutableDigest: 'sha256:7c22e081ab439011',
    registeredAtMs: baseTimeMs - 86400000 * 1,
    evalMetrics: { L2_plan_err_m: 0.31, collision_rate_pct: 0.04 },
  })

  // --------------------------------------------------------------------------
  // Clip 1: Real LiDAR Urban Intersection (000970.pcd) — HITL Residual + VLA
  // --------------------------------------------------------------------------
  orch.ingestClip(
    {
      clipId: 'clip-urban-000970',
      schemaVersion: '2.0.0',
      title: '城区复杂路口 · 厢货临停遮挡行人鬼探头 + 绕行变道',
      origin: 'road_collect',
      tripId: 'trip-sh-20261224-a',
      geoCellId: 'sh-pudong-h3-8831a',
      neighborGeoCells: ['sh-pudong-h3-8831b', 'sh-pudong-h3-8831c'],
      durationMs: 2500,
      calibId: 'calib-veh07-2026Q4-rev2',
      vehicleId: 'ego-veh-07',
      vehicleModelVersion: 'student-e2e-vla-v1.7',
      triggerRuleVersion: 'ota-trigger-v1.0',
      triggerTypes: ['shadow_divergence', 'hard_brake'],
      sceneTags: ['urban', 'intersection', 'occluded_vru', 'parked_truck', 'nudge_left'],
      sceneDescription: '右侧大型厢货违停遮挡横穿行人，自车先减速礼让并向左微绕行通过路口',
      vlmEmbedding: [0.82, 0.34, 0.19, 0.77, 0.45, 0.12, 0.63, 0.29],
      uncertaintyScore: 0.84,
      shadowDivergenceScore: 0.76,
      sensors: {
        lidar_top: {
          sensorId: 'lidar_top',
          modality: 'lidar',
          calibId: 'calib-veh07-2026Q4-rev2',
          extrinsic: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
          streamUri: 'cas://lidar/clip-urban-000970',
        },
        cam_front: {
          sensorId: 'cam_front',
          modality: 'camera',
          calibId: 'calib-veh07-2026Q4-rev2',
          extrinsic: DEFAULT_FRONT_CALIB_EXTRINSIC,
          intrinsic: DEFAULT_FRONT_CALIB_INTRINSIC,
          imageWidth: 1920,
          imageHeight: 1080,
          streamUri: 'cas://camera/clip-urban-000970',
        },
      },
      timeline: buildTimeline(6, 500, 5.2),
      healthInput: {
        calibId: 'calib-veh07-2026Q4-rev2',
        dynamicExtrinsicDriftDeg: 0.09,
        frameDropRate: 0.0,
        clockSyncOffsetUs: 180,
        piiRedacted: true,
        geofenceCompliant: true,
      },
    },
    baseTimeMs,
  )

  const snap1: AnnotationSnapshot = createEmptySnapshot(
    'clip-urban-000970',
    DEFAULT_ONTOLOGY_V2_1.version,
  )
  snap1.world.staticEnv = {
    reconstructionLevel: '3dgs_scene',
    reconstructedAssetCasHash: 'cas-3dgs-urban-000970-9c12f4',
    lanes: {
      'lane-ego-01': {
        laneId: 'lane-ego-01',
        laneType: 'driving',
        centerline3d: [
          [-10, 0, 0],
          [10, 0, 0],
          [30, 0.4, 0],
          [50, 0.8, 0],
        ],
        widthM: 3.5,
        predecessors: [],
        successors: [],
        controlledBySignals: ['sig-north-01'],
      },
      'lane-left-02': {
        laneId: 'lane-left-02',
        laneType: 'driving',
        centerline3d: [
          [-10, 3.6, 0],
          [10, 3.6, 0],
          [30, 4.0, 0],
          [50, 4.4, 0],
        ],
        widthM: 3.5,
        predecessors: [],
        successors: [],
        controlledBySignals: ['sig-north-01'],
      },
      'lane-right-curb': {
        laneId: 'lane-right-curb',
        laneType: 'shoulder',
        centerline3d: [
          [-10, -3.7, 0],
          [20, -3.7, 0],
          [45, -3.5, 0],
        ],
        widthM: 2.8,
        predecessors: [],
        successors: [],
        controlledBySignals: [],
      },
    },
    trafficSignals: {
      'sig-north-01': {
        signalId: 'sig-north-01',
        position3d: [36, -5.2, 5.4],
        stateTimeline: [{ startMs: 0, endMs: 2500, color: 'green' }],
      },
    },
  }
  snap1.world.dynamicTracks = {
    'trk-lead-car': {
      trackId: 'trk-lead-car',
      category: 'vehicle.car',
      isRigid: true,
      reviewState: 'pending',
      canonicalSize: [4.65, 1.92, 1.56],
      keyframes: [
        {
          timestampMs: 0,
          poseWorld: { position: [15.5, 0.2, 0.78], yaw: 0.02 },
          size: [4.65, 1.92, 1.56],
          attributes: { brakeLight: false, turnSignal: 'none' },
          source: 'ai_auto',
          confidence: 0.95,
          observedPoints: 410,
        },
        {
          timestampMs: 2500,
          poseWorld: { position: [31.0, 0.55, 0.78], yaw: 0.03 },
          size: [4.65, 1.92, 1.56],
          attributes: { brakeLight: false, turnSignal: 'none' },
          source: 'ai_auto',
          confidence: 0.94,
          observedPoints: 280,
        },
      ],
      visibilitySpans: [{ startMs: 0, endMs: 2500, state: 'visible' }],
    },
    'trk-parked-truck': {
      trackId: 'trk-parked-truck',
      category: 'vehicle.truck',
      isRigid: true,
      reviewState: 'pending',
      canonicalSize: [7.6, 2.48, 3.05],
      keyframes: [
        {
          timestampMs: 0,
          poseWorld: { position: [11.8, -3.55, 1.52], yaw: 0.01 },
          size: [7.6, 2.48, 3.05],
          attributes: { brakeLight: false, turnSignal: 'hazard' },
          source: 'ai_auto',
          confidence: 0.96,
          observedPoints: 860,
        },
        {
          timestampMs: 2500,
          poseWorld: { position: [11.8, -3.55, 1.52], yaw: 0.01 },
          size: [7.6, 2.48, 3.05],
          attributes: { brakeLight: false, turnSignal: 'hazard' },
          source: 'ai_auto',
          confidence: 0.96,
          observedPoints: 790,
        },
      ],
      visibilitySpans: [{ startMs: 0, endMs: 2500, state: 'visible' }],
    },
    'trk-occluded-ped': {
      trackId: 'trk-occluded-ped',
      category: 'vru.pedestrian',
      isRigid: false,
      reviewState: 'pending',
      canonicalSize: [0.72, 0.7, 1.72],
      keyframes: [
        {
          timestampMs: 0,
          poseWorld: { position: [16.4, -4.6, 0.86], yaw: 1.55 },
          size: [0.72, 0.7, 1.72],
          attributes: {},
          source: 'ai_auto',
          confidence: 0.62, // Residual 1: Low-confidence occluded pedestrian emerging from truck!
          observedPoints: 9,
        },
        {
          timestampMs: 1000,
          poseWorld: { position: [16.5, -3.1, 0.86], yaw: 1.56 },
          size: [0.72, 0.7, 1.72],
          attributes: {},
          source: 'ai_auto',
          confidence: 0.68,
          observedPoints: 14,
        },
        {
          timestampMs: 2500,
          poseWorld: { position: [16.7, -1.2, 0.86], yaw: 1.57 },
          size: [0.72, 0.7, 1.72],
          attributes: {},
          source: 'ai_auto',
          confidence: 0.89,
          observedPoints: 42,
        },
      ],
      visibilitySpans: [
        { startMs: 0, endMs: 1000, state: 'partially_occluded' },
        { startMs: 1001, endMs: 2500, state: 'visible' },
      ],
    },
    'trk-left-cyclist': {
      trackId: 'trk-left-cyclist',
      category: 'vru.cyclist',
      isRigid: false,
      reviewState: 'pending',
      canonicalSize: [1.85, 0.76, 1.66],
      keyframes: [
        {
          timestampMs: 0,
          poseWorld: { position: [8.5, 4.9, 0.83], yaw: 0.04 },
          size: [1.85, 0.76, 1.66],
          attributes: {},
          source: 'ai_auto',
          confidence: 0.91,
          observedPoints: 76,
        },
        {
          timestampMs: 2500,
          poseWorld: { position: [18.2, 5.1, 0.83], yaw: 0.04 },
          size: [1.85, 0.76, 1.66],
          attributes: {},
          source: 'ai_auto',
          confidence: 0.9,
          observedPoints: 64,
        },
      ],
      visibilitySpans: [{ startMs: 0, endMs: 2500, state: 'visible' }],
    },
  }
  snap1.vla = {
    clipId: 'clip-urban-000970',
    actionChannels: {
      timestampsMs: [0, 500, 1000, 1500, 2000, 2500],
      // Note: 0..500ms has slight right drift (-0.008), actual left nudge (+0.045..+0.062) happens at 1000..2500ms!
      steerRad: [-0.008, -0.005, 0.042, 0.064, 0.051, 0.024],
      accelMps2: [-0.6, -1.1, -0.4, 0.2, 0.45, 0.5],
      speedMps: [6.0, 5.6, 5.1, 5.2, 5.4, 5.7],
    },
    instructionSegments: [
      {
        segmentId: 'vla-seg-nudge-01',
        instructionText: '注意右侧临停厢货盲区横穿行人，减速并向左微绕行通过',
        intentTag: 'nudge_left',
        instructionSpanMs: [0, 1500],
        // Residual 2: VLM placed executionSpanMs at [0, 500] where steerRad < 0 -> triggers VLA_ACTION_SIGN_MISMATCH with 1-click alignment fix!
        executionSpanMs: [0, 500],
        groundingRefs: [
          { refType: 'dynamic_track', refId: 'trk-parked-truck', role: 'blocking_obstacle' },
          { refType: 'dynamic_track', refId: 'trk-occluded-ped', role: 'yield_target' },
          { refType: 'lane', refId: 'lane-ego-01', role: 'target_lane' },
        ],
        source: 'vlm_auto',
        confidence: 0.74,
      },
    ],
    reasoningChains: [
      {
        chainId: 'cot-urban-01',
        anchorTimestampMs: 1000,
        salientEntityIds: ['trk-parked-truck', 'trk-occluded-ped', 'sig-north-01'],
        riskLevel: 'critical',
        rationaleText: '右侧厢货开启双闪遮挡视线，车头前探出行人，绿灯状态下仍需备刹并向左借道保持 1.5m 横向安全距。',
      },
    ],
    preferenceComparisons: [
      {
        comparisonId: 'pref-urban-01',
        anchorTimestampMs: 1000,
        candidates: [
          {
            candidateId: 'cand-human-nudge',
            label: '减速备刹 + 向左柔和微绕 0.6m',
            waypointsWorld: [
              [5.2, 0, 0],
              [12.0, 0.55, 0],
              [20.0, 0.6, 0],
            ],
            generator: 'human_driver',
            safetyViolations: [],
          },
          {
            candidateId: 'cand-aggressive-straight',
            label: '原速贴厢货直行',
            waypointsWorld: [
              [5.2, 0, 0],
              [14.0, 0.0, 0],
              [23.0, 0.0, 0],
            ],
            generator: 'e2e_planner_v1',
            safetyViolations: ['collision'],
          },
        ],
        preferredOrder: ['cand-human-nudge', 'cand-aggressive-straight'],
        annotatorId: 'teacher-vlm-cot-v2.1',
      },
    ],
  }
  orch.runPrelabelAndGate({
    clipId: 'clip-urban-000970',
    initialSnapshot: snap1,
    nowMs: baseTimeMs + 1000,
  })

  // --------------------------------------------------------------------------
  // Clip 2: Highway High-Confidence Sequence -> AUTO_APPROVE Bypass!
  // --------------------------------------------------------------------------
  orch.ingestClip(
    {
      clipId: 'clip-highway-autopass',
      schemaVersion: '2.0.0',
      title: '高速干线 · 双车平稳跟驰与右侧大车超越（高置信免标短路）',
      origin: 'road_collect',
      tripId: 'trip-sh-20261224-b',
      geoCellId: 'sh-outerring-h3-7710a',
      neighborGeoCells: ['sh-outerring-h3-7710b'],
      durationMs: 2000,
      calibId: 'calib-veh12-2026Q4-rev1',
      vehicleId: 'ego-veh-12',
      vehicleModelVersion: 'student-e2e-vla-v1.7',
      triggerRuleVersion: 'ota-trigger-v1.0',
      triggerTypes: ['shadow_divergence'],
      sceneTags: ['highway', 'clear_day', 'cruise_follow'],
      sceneDescription: '晴天高速公路双车道清晰跟车，点云稠密无遮挡',
      vlmEmbedding: [0.11, 0.91, 0.84, 0.12, 0.08, 0.75, 0.15, 0.22],
      uncertaintyScore: 0.58,
      shadowDivergenceScore: 0.55,
      sensors: {
        lidar_top: {
          sensorId: 'lidar_top',
          modality: 'lidar',
          calibId: 'calib-veh12-2026Q4-rev1',
          extrinsic: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
          streamUri: 'cas://lidar/clip-highway-autopass',
        },
      },
      timeline: buildTimeline(5, 500, 22.0),
      healthInput: {
        calibId: 'calib-veh12-2026Q4-rev1',
        dynamicExtrinsicDriftDeg: 0.05,
        frameDropRate: 0,
        clockSyncOffsetUs: 95,
        piiRedacted: true,
        geofenceCompliant: true,
      },
    },
    baseTimeMs + 2000,
  )

  const snap2 = createEmptySnapshot('clip-highway-autopass', DEFAULT_ONTOLOGY_V2_1.version)
  snap2.world.dynamicTracks = {
    'trk-hw-lead': {
      trackId: 'trk-hw-lead',
      category: 'vehicle.car',
      isRigid: true,
      reviewState: 'accepted',
      canonicalSize: [4.75, 1.9, 1.52],
      keyframes: [
        {
          timestampMs: 0,
          poseWorld: { position: [28, 0, 0.76], yaw: 0 },
          size: [4.75, 1.9, 1.52],
          attributes: { brakeLight: false },
          source: 'ai_auto',
          confidence: 0.96,
          observedPoints: 320,
        },
        {
          timestampMs: 2000,
          poseWorld: { position: [72, 0, 0.76], yaw: 0 },
          size: [4.75, 1.9, 1.52],
          attributes: { brakeLight: false },
          source: 'ai_auto',
          confidence: 0.95,
          observedPoints: 305,
        },
      ],
      visibilitySpans: [{ startMs: 0, endMs: 2000, state: 'visible' }],
    },
  }
  orch.runPrelabelAndGate({
    clipId: 'clip-highway-autopass',
    initialSnapshot: snap2,
    nowMs: baseTimeMs + 2500,
  })

  // --------------------------------------------------------------------------
  // Clip 3: Synthetic 3DGS Counterfactual Cut-in -> Forced Gate Check
  // --------------------------------------------------------------------------
  orch.ingestClip(
    {
      clipId: 'clip-synth-3dgs-cutin',
      schemaVersion: '2.0.0',
      title: '3DGS 反事实合成 · 极端近距卡车强行切入 (origin=synthetic)',
      origin: 'synthetic',
      syntheticParentClipId: 'clip-urban-000970',
      tripId: 'trip-synth-gen-01',
      geoCellId: 'sh-minhang-h3-6612a',
      neighborGeoCells: ['sh-minhang-h3-6612b'],
      durationMs: 2000,
      calibId: 'calib-veh07-2026Q4-rev2',
      vehicleId: 'sim-3dgs-engine',
      vehicleModelVersion: 'world-gen-3dgs-v1.2',
      triggerRuleVersion: 'counterfactual-cutin-v1',
      triggerTypes: ['aeb'],
      sceneTags: ['synthetic', 'close_cutin', 'truck', 'aeb_boundary'],
      sceneDescription: '基于 3DGS 场景合成的左侧卡车 6m 极限切入安全边界样本',
      vlmEmbedding: [0.64, 0.41, 0.55, 0.62, 0.78, 0.19, 0.31, 0.44],
      uncertaintyScore: 0.79,
      shadowDivergenceScore: 0.88,
      sensors: {
        lidar_top: {
          sensorId: 'lidar_top',
          modality: 'lidar',
          calibId: 'calib-veh07-2026Q4-rev2',
          extrinsic: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
          streamUri: 'cas://lidar/clip-synth-3dgs-cutin',
        },
      },
      timeline: buildTimeline(5, 500, 10.0),
      healthInput: {
        calibId: 'calib-veh07-2026Q4-rev2',
        dynamicExtrinsicDriftDeg: 0.0,
        frameDropRate: 0,
        clockSyncOffsetUs: 0,
        piiRedacted: true,
        geofenceCompliant: true,
      },
    },
    baseTimeMs + 3000,
  )

  const snap3 = createEmptySnapshot('clip-synth-3dgs-cutin', DEFAULT_ONTOLOGY_V2_1.version)
  snap3.world.staticEnv.reconstructionLevel = '3dgs_scene'
  snap3.world.dynamicTracks = {
    'trk-synth-truck': {
      trackId: 'trk-synth-truck',
      category: 'vehicle.truck',
      isRigid: true,
      reviewState: 'pending',
      // Deliberate spec violation: width 3.45m > max 3.1m to showcase 1-click Ontology clamp fix!
      canonicalSize: [8.2, 3.45, 3.1],
      keyframes: [
        {
          timestampMs: 0,
          poseWorld: { position: [14.0, 3.4, 1.55], yaw: -0.18 },
          size: [8.2, 3.45, 3.1],
          attributes: { turnSignal: 'right' },
          source: 'ai_auto',
          confidence: 0.91,
          observedPoints: 520,
        },
        {
          timestampMs: 2000,
          poseWorld: { position: [28.0, 0.3, 1.55], yaw: -0.05 },
          size: [8.2, 3.45, 3.1],
          attributes: { turnSignal: 'right', brakeLight: true },
          source: 'ai_auto',
          confidence: 0.92,
          observedPoints: 610,
        },
      ],
      visibilitySpans: [{ startMs: 0, endMs: 2000, state: 'visible' }],
    },
  }
  orch.runPrelabelAndGate({
    clipId: 'clip-synth-3dgs-cutin',
    initialSnapshot: snap3,
    nowMs: baseTimeMs + 3500,
  })

  // --------------------------------------------------------------------------
  // Clip 4: Self-Supervised Stream (Rain Night E-Bike waiting in lake for L4 Fast-Loop!)
  // --------------------------------------------------------------------------
  orch.ingestClip(
    {
      clipId: 'clip-lake-rain-ebike',
      schemaVersion: '2.0.0',
      title: '雨夜逆光路口 · 两轮电动车斜向横穿（存量湖待挖掘样本）',
      origin: 'road_collect',
      tripId: 'trip-hz-20261225-night',
      geoCellId: 'hz-binjiang-h3-5521a',
      neighborGeoCells: ['hz-binjiang-h3-5521b'],
      durationMs: 2000,
      calibId: 'calib-veh19-2026Q4-rev1',
      vehicleId: 'ego-veh-19',
      vehicleModelVersion: 'student-e2e-vla-v1.7',
      triggerRuleVersion: 'ota-trigger-v1.0',
      triggerTypes: ['routine'],
      sceneTags: ['rain_night', 'backlight', 'two_wheeler', 'crossing'],
      sceneDescription: '雨夜对向远光灯逆光下两轮电动车从斑马线旁斜向横穿',
      vlmEmbedding: [0.48, 0.15, 0.72, 0.85, 0.33, 0.61, 0.49, 0.77],
      // Below default 0.52 threshold initially -> sits in zero-cost self_supervised_stream until L4 Eval Feedback boosts it!
      uncertaintyScore: 0.56,
      shadowDivergenceScore: 0.48,
      sensors: {
        lidar_top: {
          sensorId: 'lidar_top',
          modality: 'lidar',
          calibId: 'calib-veh19-2026Q4-rev1',
          extrinsic: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
          streamUri: 'cas://lidar/clip-lake-rain-ebike',
        },
      },
      timeline: buildTimeline(5, 500, 7.5),
      healthInput: {
        calibId: 'calib-veh19-2026Q4-rev1',
        dynamicExtrinsicDriftDeg: 0.11,
        frameDropRate: 0.01,
        clockSyncOffsetUs: 310,
        piiRedacted: true,
        geofenceCompliant: true,
      },
    },
    baseTimeMs + 4000,
  )

  // --------------------------------------------------------------------------
  // Clip 5: Routine Smooth Driving -> Stays in World Model Self-Supervised Stream
  // --------------------------------------------------------------------------
  orch.ingestClip(
    {
      clipId: 'clip-routine-worldmodel',
      schemaVersion: '2.0.0',
      title: '高架平顺巡航 · 自监督世界模型预训练流样本',
      origin: 'road_collect',
      tripId: 'trip-sh-20261225-cruise',
      geoCellId: 'sh-xuhui-h3-4401a',
      neighborGeoCells: ['sh-xuhui-h3-4401b'],
      durationMs: 2500,
      calibId: 'calib-veh12-2026Q4-rev1',
      vehicleId: 'ego-veh-12',
      vehicleModelVersion: 'student-e2e-vla-v1.7',
      triggerRuleVersion: 'ota-trigger-v1.0',
      triggerTypes: ['routine'],
      sceneTags: ['elevated_road', 'smooth_cruise', 'daytime'],
      sceneDescription: '日间高架畅通路段连续匀速驾驶序列，供世界模型下一帧预测训练',
      vlmEmbedding: [0.15, 0.88, 0.79, 0.14, 0.11, 0.71, 0.19, 0.25],
      uncertaintyScore: 0.18,
      shadowDivergenceScore: 0.12,
      sensors: {
        lidar_top: {
          sensorId: 'lidar_top',
          modality: 'lidar',
          calibId: 'calib-veh12-2026Q4-rev1',
          extrinsic: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
          streamUri: 'cas://lidar/clip-routine-worldmodel',
        },
      },
      timeline: buildTimeline(6, 500, 18.0),
      healthInput: {
        calibId: 'calib-veh12-2026Q4-rev1',
        dynamicExtrinsicDriftDeg: 0.06,
        frameDropRate: 0,
        clockSyncOffsetUs: 120,
        piiRedacted: true,
        geofenceCompliant: true,
      },
    },
    baseTimeMs + 5000,
  )

  // --------------------------------------------------------------------------
  // Clip 6: Sensor Extrinsic Drift Fault -> Quarantined at L1!
  // --------------------------------------------------------------------------
  orch.ingestClip(
    {
      clipId: 'clip-drift-fault-09',
      schemaVersion: '2.0.0',
      title: '异常熔断样本 · 过减速带后前视相机俯仰外参漂移 0.68°',
      origin: 'road_collect',
      tripId: 'trip-bj-20261225-fault',
      geoCellId: 'bj-haidian-h3-3109a',
      neighborGeoCells: [],
      durationMs: 2000,
      calibId: 'calib-veh03-2026Q3-stale',
      vehicleId: 'ego-veh-03',
      vehicleModelVersion: 'student-e2e-vla-v1.7',
      triggerRuleVersion: 'ota-trigger-v1.0',
      triggerTypes: ['takeover'],
      sceneTags: ['urban', 'calib_drift_fault'],
      sceneDescription: '前视相机支架松动导致点云重投影偏移超标，L1 健康门禁自动熔断',
      vlmEmbedding: [0.33, 0.31, 0.29, 0.41, 0.52, 0.21, 0.18, 0.37],
      uncertaintyScore: 0.92,
      shadowDivergenceScore: 0.89,
      sensors: {
        lidar_top: {
          sensorId: 'lidar_top',
          modality: 'lidar',
          calibId: 'calib-veh03-2026Q3-stale',
          extrinsic: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
          streamUri: 'cas://lidar/clip-drift-fault-09',
        },
      },
      timeline: buildTimeline(4, 500, 8.0),
      healthInput: {
        calibId: 'calib-veh03-2026Q3-stale',
        dynamicExtrinsicDriftDeg: 0.68, // > 0.35° threshold -> drift_isolated!
        frameDropRate: 0.01,
        clockSyncOffsetUs: 240,
        piiRedacted: true,
        geofenceCompliant: true,
      },
    },
    baseTimeMs + 6000,
  )

  // --------------------------------------------------------------------------
  // Clip 7: Frozen Golden Benchmark Clip -> Enforces GeoCell×Trip Anti-Leakage
  // --------------------------------------------------------------------------
  orch.ingestClip(
    {
      clipId: 'clip-golden-benchmark-01',
      schemaVersion: '2.0.0',
      title: '黄金评测集 (Append-Only 冻结) · 陆家嘴环岛多车博弈',
      origin: 'golden_seed',
      lockedSplit: 'golden_test',
      tripId: 'trip-golden-lujiazui-frozen',
      geoCellId: 'sh-lujiazui-h3-9901a',
      neighborGeoCells: ['sh-lujiazui-h3-9901b', 'sh-lujiazui-h3-9901c'],
      durationMs: 2000,
      calibId: 'calib-golden-ref-v1',
      vehicleId: 'ego-golden-ref',
      vehicleModelVersion: 'golden-gt',
      triggerRuleVersion: 'golden-benchmark',
      triggerTypes: ['takeover'],
      sceneTags: ['roundabout', 'multi_agent_game', 'golden_benchmark'],
      sceneDescription: '人工精标双审冻结的黄金回归评测场景，专属地理围栏禁止混入训练集',
      vlmEmbedding: [0.71, 0.52, 0.43, 0.68, 0.59, 0.31, 0.72, 0.41],
      uncertaintyScore: 0.95,
      shadowDivergenceScore: 0.91,
      sensors: {
        lidar_top: {
          sensorId: 'lidar_top',
          modality: 'lidar',
          calibId: 'calib-golden-ref-v1',
          extrinsic: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
          streamUri: 'cas://lidar/clip-golden-benchmark-01',
        },
      },
      timeline: buildTimeline(5, 500, 9.0),
      healthInput: {
        calibId: 'calib-golden-ref-v1',
        dynamicExtrinsicDriftDeg: 0.02,
        frameDropRate: 0,
        clockSyncOffsetUs: 40,
        piiRedacted: true,
        geofenceCompliant: true,
      },
    },
    baseTimeMs + 7000,
  )

  const snapGolden = createEmptySnapshot(
    'clip-golden-benchmark-01',
    DEFAULT_ONTOLOGY_V2_1.version,
  )
  snapGolden.world.dynamicTracks = {
    'trk-golden-1': {
      trackId: 'trk-golden-1',
      category: 'vehicle.car',
      isRigid: true,
      canonicalSize: [4.6, 1.88, 1.54],
      keyframes: [
        {
          timestampMs: 0,
          poseWorld: { position: [16, -2.5, 0.77], yaw: 0.18 },
          size: [4.6, 1.88, 1.54],
          attributes: { turnSignal: 'left' },
          source: 'golden_truth',
          confidence: 1.0,
          observedPoints: 490,
        },
        {
          timestampMs: 2000,
          poseWorld: { position: [30, 0.4, 0.77], yaw: 0.05 },
          size: [4.6, 1.88, 1.54],
          attributes: { turnSignal: 'none' },
          source: 'golden_truth',
          confidence: 1.0,
          observedPoints: 460,
        },
      ],
      visibilitySpans: [{ startMs: 0, endMs: 2000, state: 'visible' }],
    },
  }
  orch.runPrelabelAndGate({
    clipId: 'clip-golden-benchmark-01',
    initialSnapshot: snapGolden,
    isGoldenSeed: true,
    nowMs: baseTimeMs + 7500,
  })

  // --------------------------------------------------------------------------
  // Clip 8: Real SUSTechPOINTS 000970 (66,899 pts + 2048x1536 real calib + 24 real boxes)
  // --------------------------------------------------------------------------
  const real000970 = buildReal000970ClipAndSnapshot()
  orch.ingestClip(real000970.rawClip, baseTimeMs + 7800)
  orch.runPrelabelAndGate({
    clipId: real000970.rawClip.clipId,
    initialSnapshot: real000970.snapshot,
    nowMs: baseTimeMs + 7900,
  })

  // Create initial baseline DatasetRelease v2026.12-rc1
  orch.createDatasetRelease({
    versionTag: 'ad-4d-vla-2026.12-rc1',
    includeSynthetic: false,
    nowMs: baseTimeMs + 8000,
  })

  return orch
}
