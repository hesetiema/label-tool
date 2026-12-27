import { DEFAULT_ONTOLOGY_V2_1 } from './ontology.ts'
import type {
  AnnotationSnapshot,
  ClipManifest,
  DynamicTrack4D,
  SensorStreamSpec,
  TimelineFrameRef,
  Vec3,
} from './schema.ts'
import { createEmptySnapshot } from './world4d.ts'

export interface Av2CameraSpecInput {
  cameraName: string
  widthPx: number
  heightPx: number
  intrinsic: number[]
  extrinsic: number[]
  firstFrameUri: string
}

export interface Av2CuboidAnnotationInput {
  trackUuid: string
  category: string
  timestampNs: number
  center: Vec3
  size: Vec3
  yaw: number
  numInteriorPts?: number
}

export interface Av2ClipIngestInput {
  logId: string
  cityName: string
  lidarTimestampsNs: number[]
  lidarUris: string[]
  egoPoses?: Array<{ position: Vec3; yaw: number }>
  cameras: Av2CameraSpecInput[]
  annotations?: Av2CuboidAnnotationInput[]
}

const AV2_CATEGORY_MAP: Record<string, { category: string; isRigid: boolean }> = {
  REGULAR_VEHICLE: { category: 'vehicle.car', isRigid: true },
  LARGE_VEHICLE: { category: 'vehicle.truck', isRigid: true },
  BOX_TRUCK: { category: 'vehicle.truck', isRigid: true },
  TRUCK: { category: 'vehicle.truck', isRigid: true },
  BUS: { category: 'vehicle.bus', isRigid: true },
  SCHOOL_BUS: { category: 'vehicle.bus', isRigid: true },
  PEDESTRIAN: { category: 'vru.pedestrian', isRigid: false },
  BICYCLIST: { category: 'vru.cyclist', isRigid: false },
  MOTORCYCLIST: { category: 'vru.cyclist', isRigid: false },
  BICYCLE: { category: 'vru.cyclist', isRigid: false },
  CONSTRUCTION_CONE: { category: 'static.cone', isRigid: true },
}

/**
 * Standard Argoverse 2 9-camera layout (7 ring + 2 stereo) with exact native resolutions:
 * `ring_front_center` is portrait 1550x2048; the other 8 cameras are landscape 2048x1550.
 */
export const AV2_DEFAULT_9_CAMERAS: ReadonlyArray<{
  cameraName: string
  widthPx: number
  heightPx: number
}> = [
  { cameraName: 'ring_front_center', widthPx: 1550, heightPx: 2048 },
  { cameraName: 'ring_front_left', widthPx: 2048, heightPx: 1550 },
  { cameraName: 'ring_front_right', widthPx: 2048, heightPx: 1550 },
  { cameraName: 'ring_side_left', widthPx: 2048, heightPx: 1550 },
  { cameraName: 'ring_side_right', widthPx: 2048, heightPx: 1550 },
  { cameraName: 'ring_rear_left', widthPx: 2048, heightPx: 1550 },
  { cameraName: 'ring_rear_right', widthPx: 2048, heightPx: 1550 },
  { cameraName: 'stereo_front_left', widthPx: 2048, heightPx: 1550 },
  { cameraName: 'stereo_front_right', widthPx: 2048, heightPx: 1550 },
]

/**
 * Convert an Argoverse 2 multi-camera (up to 9 cameras) + 10Hz LiDAR log slice
 * into a canonical Five-Layer `ClipManifest` + `AnnotationSnapshot`.
 */
export function buildAv2ClipManifestAndSnapshot(input: Av2ClipIngestInput): {
  rawClip: Omit<ClipManifest, 'healthGate'> & {
    healthInput: Omit<ClipManifest['healthGate'], 'status' | 'reasons'>
  }
  snapshot: AnnotationSnapshot
} {
  const clipId = `clip-av2-${input.logId.slice(0, 8)}`
  const calibId = `calib-av2-${input.logId.slice(0, 8)}`
  const t0Ns = input.lidarTimestampsNs[0] ?? 0
  const tLastNs = input.lidarTimestampsNs[input.lidarTimestampsNs.length - 1] ?? t0Ns
  const durationMs = Math.max(100, Math.round((tLastNs - t0Ns) / 1e6))

  const sensors: Record<string, SensorStreamSpec> = {
    lidar_top: {
      sensorId: 'lidar_top',
      modality: 'lidar',
      calibId,
      extrinsic: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
      streamUri: input.lidarUris[0] ?? `av2://${input.logId}/sensors/lidar/`,
    },
  }
  for (const cam of input.cameras) {
    sensors[cam.cameraName] = {
      sensorId: cam.cameraName,
      modality: 'camera',
      calibId,
      extrinsic: [...cam.extrinsic],
      intrinsic: [...cam.intrinsic],
      imageWidth: cam.widthPx,
      imageHeight: cam.heightPx,
      streamUri: cam.firstFrameUri,
    }
  }

  const frontCam =
    input.cameras.find((c) => c.cameraName === 'ring_front_center') ?? input.cameras[0]

  const timeline: TimelineFrameRef[] = input.lidarTimestampsNs.map((tsNs, idx) => ({
    frameIdx: idx,
    timestampMs: Math.round((tsNs - t0Ns) / 1e6),
    egoPoseWorld: input.egoPoses?.[idx] ?? { position: [idx * 1.2, 0, 0], yaw: 0 },
    egoVelocityMps: 12.0,
    egoYawRateRadS: 0,
    lidarUri: input.lidarUris[idx],
    cameraUri: idx === 0 ? frontCam?.firstFrameUri : undefined,
  }))

  const rawClip: Omit<ClipManifest, 'healthGate'> & {
    healthInput: Omit<ClipManifest['healthGate'], 'status' | 'reasons'>
  } = {
    clipId,
    schemaVersion: '2.0.0',
    title: `Argoverse 2 多路环视 (${input.cameras.length} 相机 + 10Hz LiDAR · ${input.cityName})`,
    origin: 'road_collect',
    tripId: `trip-av2-${input.logId}`,
    geoCellId: `av2-${input.cityName.toLowerCase()}-${input.logId.slice(0, 6)}`,
    neighborGeoCells: [],
    durationMs,
    calibId,
    vehicleId: `av2-ego-${input.logId.slice(0, 6)}`,
    vehicleModelVersion: 'av2-sensor-v2',
    triggerRuleVersion: 'open-dataset-av2',
    triggerTypes: ['fleet_query'],
    sceneTags: ['argoverse2', 'multi_camera', `${input.cameras.length}cam`, input.cityName.toLowerCase()],
    sceneDescription: `Argoverse 2 真实 ${input.cameras.length} 路相机与 ${timeline.length} 帧 10Hz LiDAR 同步切片`,
    vlmEmbedding: [0.42, 0.71, 0.33, 0.58, 0.24, 0.67, 0.49, 0.38],
    uncertaintyScore: 0.74,
    shadowDivergenceScore: 0.68,
    sensors,
    timeline,
    healthInput: {
      calibId,
      dynamicExtrinsicDriftDeg: 0.05,
      frameDropRate: 0,
      clockSyncOffsetUs: 120,
      piiRedacted: true,
      geofenceCompliant: true,
    },
  }

  const snapshot = createEmptySnapshot(clipId, DEFAULT_ONTOLOGY_V2_1.version)
  const tracks: Record<string, DynamicTrack4D> = {}

  for (const ann of input.annotations ?? []) {
    const mapped = AV2_CATEGORY_MAP[ann.category.toUpperCase()] ?? {
      category: 'vehicle.car',
      isRigid: true,
    }
    const tsMs = Math.round((ann.timestampNs - t0Ns) / 1e6)
    const tid = `av2-${ann.trackUuid.slice(0, 8)}`
    let trk = tracks[tid]
    if (!trk) {
      trk = {
        trackId: tid,
        category: mapped.category,
        isRigid: mapped.isRigid,
        reviewState: 'pending',
        canonicalSize: [...ann.size],
        keyframes: [],
        visibilitySpans: [],
      }
      tracks[tid] = trk
    }
    trk.keyframes.push({
      timestampMs: tsMs,
      poseWorld: { position: [...ann.center], yaw: ann.yaw },
      size: [...ann.size],
      attributes: {},
      source: 'ai_auto',
      confidence: 0.9,
      observedPoints: ann.numInteriorPts,
      reviewState: 'pending',
    })
  }

  for (const trk of Object.values(tracks)) {
    trk.keyframes.sort((a, b) => a.timestampMs - b.timestampMs)
    if (trk.keyframes.length > 0) {
      trk.visibilitySpans = [
        {
          startMs: trk.keyframes[0].timestampMs,
          endMs: trk.keyframes[trk.keyframes.length - 1].timestampMs,
          state: 'visible',
        },
      ]
    }
  }
  snapshot.world.dynamicTracks = tracks

  return { rawClip, snapshot }
}
